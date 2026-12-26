#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""安全版守护（watchdog.pyw）一键演练脚本。

只做 7 项演练 + 2 项附加检查，全部在 %TEMP%\\wd2 与端口 8898 上进行：
  1. 健康 120 秒：守护 + 服务都在 → 0 次拉起
  2. 影子模式：服务不存在 → 只有 [shadow] 本会拉起，无进程/无监听
  3. 正常模式杀进程：≤10s 内被拉起，且只拉起 1 个
  4. 停止标记：2s 内守护退出，之后 60s 不再拉起
  5. 查重：服务活着但 ping 故意慢 → 连续 3 次失败后因"已有进程"不拉起
  6. 双守护：同时启动两个 → 第二个立即退出（互斥体）
  7. 退避：拉起注定失败 → 间隔 ≥10s，日志有 10/30 秒退避
  附加：Ctrl+Break → 写"守护退出"日志（环境不支持则 SKIP）
  附加：硬杀 → 进程内无法写日志，下次启动补 [恢复] 行

红线：不监听/不连接 8787；不修改 app.js、server.py、课堂转写.bat、停止服务.bat；
      只杀本脚本自己启动的 PID（或 8898 上的测试 server.py），绝不按镜像名批量杀。

用法：
    python tools/test-watchdog-shadow.py                # 完整验收（约 4~5 分钟）
    python tools/test-watchdog-shadow.py --quick        # 仅调试，缩短健康/静默时长
    python tools/test-watchdog-shadow.py --only 1,2,3   # 只跑指定项
    python tools/test-watchdog-shadow.py --keep         # 保留 %TEMP%\\wd2 供排查
"""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import urllib.request
from ctypes import wintypes
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WATCHDOG = ROOT / "watchdog.pyw"
PORT = 8898
TEMP_ROOT = Path(tempfile.gettempdir()).resolve()
WD2 = TEMP_ROOT / "wd2"
LOG = WD2 / "logs" / "watchdog.log"
STOP_FLAG = WD2 / "logs" / "stop.flag"
REPORT = ROOT / "shots" / "watchdog-drill.log"
PYTHON = Path(sys.executable)
PYTHONW = PYTHON.with_name("pythonw.exe")
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200
STILL_ACTIVE = 259

TRACKED: list[tuple[subprocess.Popen, str]] = []
BLOCKER = None
RESULTS: list[dict] = []


def setup_console() -> None:
    """让中文在 Windows 终端里可读；日志/报告本身始终是 UTF-8。"""
    if os.name == "nt":
        try:
            ctypes.windll.kernel32.SetConsoleOutputCP(65001)
            ctypes.windll.kernel32.SetConsoleCP(65001)
        except Exception:
            pass
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

FAKE_SERVER = r'''# -*- coding: utf-8 -*-
"""测试用假服务：只实现 /api/ping；FAKE_PING_SLEEP 可模拟"活着但不应答"。"""
import argparse
import json
import os
import socket
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path.split("?")[0] != "/api/ping":
            self.send_error(404)
            return
        delay = float(os.environ.get("FAKE_PING_SLEEP", "0") or 0)
        if delay:
            time.sleep(delay)
        body = json.dumps({"ok": True, "pid": os.getpid()}).encode()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError):
            pass


class FakeServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True
    request_queue_size = 64

    def server_bind(self):
        # 与真实 server.py 一致：Windows 上独占端口，第二个实例绑不上
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, default=8898)
    args = ap.parse_args()
    httpd = FakeServer(("127.0.0.1", args.port), Handler)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
'''


class SkipTest(Exception):
    pass


def now_tag() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S.%f")[:-3]


def sha256(path: Path) -> str:
    try:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError as exc:
        return f"<读取失败: {exc}>"


def process_alive(pid: int) -> bool:
    if os.name != "nt":
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = kernel32.OpenProcess(0x1000, False, pid)  # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return False
    try:
        code = wintypes.DWORD()
        if not kernel32.GetExitCodeProcess(handle, ctypes.byref(code)):
            return False
        return code.value == STILL_ACTIVE
    finally:
        kernel32.CloseHandle(handle)


_NO_PROXY = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def http_ping(timeout: float = 1.0) -> int:
    try:
        req = urllib.request.Request(
            f"http://127.0.0.1:{PORT}/api/ping", headers={"Connection": "close"})
        with _NO_PROXY.open(req, timeout=timeout) as resp:
            data = json.loads(resp.read().decode("utf-8", "replace"))
            return int(data.get("pid") or 0)
    except Exception:
        return 0


def port_open(timeout: float = 0.25) -> bool:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.settimeout(timeout)
    try:
        return sock.connect_ex(("127.0.0.1", PORT)) == 0
    finally:
        sock.close()


def wait_port(should_open: bool, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if port_open() == should_open:
            return True
        time.sleep(0.1)
    return port_open() == should_open


def wait_proc_exit(proc: subprocess.Popen, timeout: float) -> bool:
    deadline = time.time() + timeout
    while time.time() < deadline:
        if proc.poll() is not None:
            return True
        time.sleep(0.05)
    return proc.poll() is not None


def kill_pid(pid: int, label: str = "") -> None:
    """只按精确 PID 结束测试自己启动的进程。"""
    if not pid or not process_alive(pid):
        return
    subprocess.run(["taskkill", "/PID", str(pid), "/F"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                   creationflags=CREATE_NO_WINDOW, timeout=15)
    deadline = time.time() + 5
    while time.time() < deadline and process_alive(pid):
        time.sleep(0.05)
    if process_alive(pid):
        raise AssertionError(f"无法结束子进程 pid={pid}（{label}）")


def kill_proc(proc: subprocess.Popen, label: str = "") -> None:
    if proc is None or proc.poll() is not None:
        return
    kill_pid(proc.pid, label)
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass


def find_server_pids():
    """独立实现同样的查重规则；扫描失败返回 None。"""
    if os.name != "nt":
        return []
    script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$port=$env:LT_PORT;"
        "$out=@();"
        "foreach($p in @(Get-CimInstance Win32_Process)){"
        "  if(($p.Name -eq 'python.exe' -or $p.Name -eq 'pythonw.exe') -and $p.CommandLine -and "
        "     $p.CommandLine.Contains('server.py') -and "
        "     ($p.CommandLine.Contains('--port ' + $port) -or $p.CommandLine.Contains('--port=' + $port))){"
        "    $out += [string]$p.ProcessId"
        "  }"
        "}"
        "$out -join ','"
    )
    env = dict(os.environ)
    env["LT_PORT"] = str(PORT)
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True, text=True, timeout=20, env=env,
            creationflags=CREATE_NO_WINDOW, encoding="utf-8", errors="replace")
    except Exception as exc:
        print(f"  [warn] 查重扫描失败：{exc}")
        return None
    if result.returncode != 0:
        print(f"  [warn] 查重扫描失败：PowerShell rc={result.returncode} {(result.stderr or '')[:200]}")
        return None
    return [int(x) for x in re.findall(r"\d+", result.stdout or "")]


def watchdog_mutex_held() -> bool:
    if os.name != "nt":
        return False
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenMutexW.restype = wintypes.HANDLE
        kernel32.OpenMutexW.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenMutexW(0x00100000, False, r"Global\LectureTranscribeWatchdog")
        if handle:
            kernel32.CloseHandle(handle)
            return True
    except Exception:
        pass
    return False


def read_log() -> list[str]:
    try:
        return LOG.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []


def clear_log() -> None:
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        LOG.write_text("", encoding="utf-8")
    except OSError:
        pass


def wait_log(pattern: str, timeout: float, start: int = 0) -> str:
    rx = re.compile(pattern)
    deadline = time.time() + timeout
    while time.time() < deadline:
        for line in read_log()[start:]:
            if rx.search(line):
                return line
        time.sleep(0.1)
    return ""


def wait_log_count(pattern: str, count: int, timeout: float) -> str:
    rx = re.compile(pattern)
    deadline = time.time() + timeout
    while time.time() < deadline:
        hits = [line for line in read_log() if rx.search(line)]
        if len(hits) >= count:
            return hits[count - 1]
        time.sleep(0.1)
    return ""


def parse_log_ts(line: str) -> datetime | None:
    m = re.match(r"\[(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3})\]", line)
    if not m:
        return None
    return datetime.strptime(m.group(1), "%Y-%m-%d %H:%M:%S.%f")


def spawn_watchdog(shadow: bool = False, console: bool = False) -> subprocess.Popen:
    cmd = [str(PYTHON if console else PYTHONW), str(WATCHDOG), "--port", str(PORT), "--dir", str(WD2)]
    if shadow:
        cmd.append("--shadow")
    flags = CREATE_NO_WINDOW
    if console:
        flags = CREATE_NEW_PROCESS_GROUP
    proc = subprocess.Popen(
        cmd, cwd=str(ROOT), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, creationflags=flags, close_fds=True)
    TRACKED.append((proc, "watchdog"))
    return proc


def start_watchdog(shadow: bool = False) -> subprocess.Popen:
    n0 = len(read_log())
    proc = spawn_watchdog(shadow=shadow)
    line = wait_log(r"守护启动 pid=", 15, start=n0)
    if not line:
        tail = "\n".join(read_log()[-8:])
        raise AssertionError(f"守护 15s 内没有写启动日志（是否已有守护？）\n{tail}")
    return proc


def start_fake(env_extra: dict | None = None) -> subprocess.Popen:
    env = dict(os.environ)
    if env_extra:
        env.update(env_extra)
    proc = subprocess.Popen(
        [str(PYTHONW), str(WD2 / "server.py"), "--port", str(PORT)],
        cwd=str(WD2), env=env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL, creationflags=CREATE_NO_WINDOW, close_fds=True)
    TRACKED.append((proc, "fake"))
    if not wait_port(True, 8):
        kill_proc(proc, "假服务启动失败")
        raise AssertionError("假服务 8s 内没有监听 8898")
    return proc


def stop_watchdog_gracefully(proc: subprocess.Popen, timeout: float = 6.0) -> bool:
    if proc is None or proc.poll() is not None:
        return True
    STOP_FLAG.parent.mkdir(parents=True, exist_ok=True)
    STOP_FLAG.write_text("test cleanup", encoding="utf-8")
    ok = wait_proc_exit(proc, timeout)
    try:
        STOP_FLAG.unlink(missing_ok=True)
    except OSError:
        pass
    if not ok:
        kill_proc(proc, "守护未响应 stop.flag")
    return ok


def cleanup_after_case() -> None:
    """只清理本脚本登记过的进程，以及 8898 上的测试 server.py。"""
    global BLOCKER
    for proc, kind in TRACKED:
        if proc.poll() is None:
            if kind == "watchdog":
                stop_watchdog_gracefully(proc, timeout=8.0)
            else:
                kill_proc(proc, kind)
    for proc, _ in TRACKED:
        try:
            proc.wait(timeout=2)
        except Exception:
            pass
    TRACKED.clear()

    pids = find_server_pids()
    if pids:
        for pid in pids:
            try:
                kill_pid(pid, "8898 残留 server")
            except AssertionError as exc:
                print(f"  [warn] {exc}")
    if BLOCKER is not None:
        try:
            BLOCKER.close()
        except Exception:
            pass
        BLOCKER = None
    try:
        STOP_FLAG.unlink(missing_ok=True)
    except OSError:
        pass
    wait_port(False, 5)


class PortBlocker:
    """用 SO_EXCLUSIVEADDRUSE 占住 8898，并立刻关闭进来的连接（让 ping 快速失败）。"""

    def __init__(self, port: int):
        exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
        if exclusive is None:
            raise SkipTest("本机 socket 没有 SO_EXCLUSIVEADDRUSE，无法做退避演练")
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, exclusive, 1)
        self.sock.bind(("127.0.0.1", port))
        self.sock.listen(64)
        self.sock.settimeout(0.2)
        self._stop = False
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()
        self._verify_exclusive(port, exclusive)

    @staticmethod
    def _verify_exclusive(port: int, exclusive: int) -> None:
        probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind(("127.0.0.1", port))
            probe.close()
            raise AssertionError("端口占用器没有生效（第二个 socket 仍能绑定）")
        except OSError:
            pass
        finally:
            try:
                probe.close()
            except OSError:
                pass

    def _run(self) -> None:
        while not self._stop:
            try:
                conn, _ = self.sock.accept()
                conn.close()
            except socket.timeout:
                continue
            except OSError:
                break

    def close(self) -> None:
        self._stop = True
        try:
            self.sock.close()
        except OSError:
            pass


# ---------------- 7 项演练 ----------------

def case_health(seconds: float) -> tuple[str, list[str]]:
    fake = start_fake()
    assert http_ping(2) == fake.pid, "假服务 ping 返回的 pid 不对"
    wd = start_watchdog()
    assert http_ping(2) == fake.pid, "启动后假服务不再应答"

    started = time.time()
    while time.time() - started < seconds:
        assert wd.poll() is None, "守护在健康期提前退出"
        assert http_ping(1) == fake.pid, "健康期探活失败"
        time.sleep(min(5.0, max(0.2, seconds - (time.time() - started))))

    lines = read_log()
    starts = [line for line in lines if re.search(r"已执行拉起命令|已拉起服务|拉起失败", line)]
    assert not starts, f"健康期出现拉起：{starts[:3]}"
    heartbeats = [line for line in lines if "心跳" in line]
    assert heartbeats, "健康期没有心跳行"
    allowed = re.compile(r"守护启动|单实例|启动探活|心跳")
    bad = [line for line in lines if not allowed.search(line)]
    assert not bad, f"健康期出现非健康日志：{bad[:5]}"

    detail = (f"{seconds:.0f}s 内 0 次拉起，心跳 {len(heartbeats)} 行，"
              f"假服务 pid={fake.pid} 全程未变")
    return detail, [
        f"{seconds:.0f} 秒内 0 条拉起日志",
        f"心跳行 {len(heartbeats)} 条",
        "日志只有启动/健康/心跳行",
    ]


def case_shadow() -> tuple[str, list[str]]:
    assert not port_open(), "演练前 8898 已被占用"
    assert find_server_pids() == [], "演练前 8898 已有 server.py 进程"
    wd = start_watchdog(shadow=True)
    line = wait_log(r"\[shadow\] 本会拉起", 20)
    assert line, "20s 内没有出现 [shadow] 本会拉起"
    time.sleep(3)

    lines = read_log()
    joined = "\n".join(lines)
    assert "已执行拉起命令" not in joined, "影子模式执行了拉起命令"
    assert "已拉起服务" not in joined, "影子模式拉起了服务"
    assert not port_open(), "影子模式居然监听了 8898"
    pids = find_server_pids()
    assert pids == [], f"影子模式出现 server.py 进程：{pids}"

    return f"只出现影子日志，未拉起；无监听、无进程；关键行：{line}", [
        "出现 [shadow] 本会拉起",
        "日志中没有已执行拉起命令/已拉起服务",
        "8898 无监听",
        "8898 无 server.py 进程",
    ]


def case_kill() -> tuple[str, list[str]]:
    fake = start_fake()
    old = fake.pid
    wd = start_watchdog()
    assert http_ping(2) == old, "启动后假服务 pid 不对"

    t_kill = time.time()
    kill_proc(fake, "假服务")
    wait_port(False, 5)

    new = 0
    deadline = t_kill + 10
    while time.time() < deadline:
        new = http_ping(0.8)
        if new and new != old:
            break
        time.sleep(0.2)
    elapsed = time.time() - t_kill
    assert new and new != old, f"杀进程后 10s 内没有被拉起（最后 ping={new}）"

    # ping 先通、日志后写；等日志落盘再断言条数（避免竞态）
    started_line = wait_log(r"已拉起服务", 5)
    assert started_line, "服务已经应答，但 5s 内没有'已拉起服务'日志"
    lines = read_log()
    started = [line for line in lines if "已拉起服务" in line]
    assert len(started) == 1, f"拉起日志不是 1 条，而是 {len(started)} 条"
    pids = find_server_pids()
    assert pids == [new], f"进程列表 {pids} 与 ping pid {new} 不一致"
    assert wd.poll() is None, "拉起后守护自己退出了"
    assert elapsed <= 10.0, f"杀进程后 {elapsed:.2f}s 才被拉起（要求 ≤10s）"

    detail = (f"杀 pid={old} 后 {elapsed:.2f}s 被拉起为 pid={new}；"
              f"拉起日志仅 1 条：{started_line}")
    return detail, [
        f"10 秒内被拉起（实测 {elapsed:.2f}s）",
        "只拉起 1 个（日志 1 条 + 进程 1 个）",
        f"新服务 pid={new}",
    ]


def case_stop(quiet: float) -> tuple[str, list[str]]:
    fake = start_fake()
    wd = start_watchdog()
    assert http_ping(2) == fake.pid, "启动后假服务 pid 不对"
    n0 = len(read_log())

    t_flag = time.time()
    STOP_FLAG.write_text("test stop", encoding="utf-8")
    exited = wait_proc_exit(wd, 2.0)
    elapsed = time.time() - t_flag
    assert exited, f"写 stop.flag 后 {elapsed:.2f}s 守护仍在"
    assert elapsed <= 2.0, f"守护 {elapsed:.2f}s 才退出（要求 ≤2s）"

    kill_proc(fake, "假服务")
    wait_port(False, 5)

    deadline = t_flag + quiet
    while time.time() < deadline:
        assert not port_open(), "停止后又出现 8898 监听"
        pids = find_server_pids()
        assert pids == [], f"停止后又出现 server.py 进程：{pids}"
        time.sleep(5)

    new_lines = read_log()[n0:]
    assert any("stop.flag" in line for line in new_lines), "日志没有 stop.flag 退出原因"
    assert any("守护退出" in line for line in new_lines), "日志没有守护退出行"
    assert not any("已拉起服务" in line for line in new_lines), "stop 之后仍然拉起"

    detail = (f"写 stop.flag 后 {elapsed:.2f}s 守护退出；之后 {quiet:.0f}s "
              f"无监听/无进程/无拉起")
    return detail, [
        f"2 秒内退出（实测 {elapsed:.2f}s）",
        f"之后 {quiet:.0f} 秒无 8898 监听、无 server.py 进程",
        "日志有 stop.flag 与守护退出原因",
    ]


def case_dedupe() -> tuple[str, list[str]]:
    fake = start_fake({"FAKE_PING_SLEEP": "30"})
    wd = start_watchdog()
    line = wait_log(r"已有进程", 30)
    assert line, "30s 内没有出现'已有进程'日志"
    assert "等待恢复" in line, f"日志没有等待恢复：{line}"

    joined = "\n".join(read_log())
    assert "已执行拉起命令" not in joined, "查重后仍然执行了拉起"
    assert "已拉起服务" not in joined, "查重后仍然拉起了服务"

    pids = find_server_pids()
    assert pids == [fake.pid], f"进程列表 {pids}，预期只有假服务 {fake.pid}"
    time.sleep(6)
    pids2 = find_server_pids()
    assert pids2 == [fake.pid], f"6s 后进程列表变了：{pids2}"
    assert wd.poll() is None, "守护自己退出了"

    detail = f"ping 连续 3 次失败后识别已有进程 pid={fake.pid}，未拉起；关键行：{line}"
    return detail, [
        "出现'已有进程…等待恢复'",
        "没有执行拉起命令",
        "进程数仍为 1",
    ]


def case_double() -> tuple[str, list[str]]:
    fake = start_fake()
    p1 = spawn_watchdog()
    p2 = spawn_watchdog()

    deadline = time.time() + 10
    while time.time() < deadline:
        alive = [p for p in (p1, p2) if p.poll() is None]
        exited = [p for p in (p1, p2) if p.poll() is not None]
        if len(alive) == 1 and len(exited) == 1:
            break
        time.sleep(0.1)

    alive = [p for p in (p1, p2) if p.poll() is None]
    exited = [p for p in (p1, p2) if p.poll() is not None]
    assert len(alive) == 1 and len(exited) == 1, \
        f"同时启动两个守护后：存活 {len(alive)} 个、退出 {len(exited)} 个"
    line = wait_log(r"已有守护在运行", 5)
    assert line, "第二个守护没有写互斥体拒绝日志"
    assert any("守护启动 pid=" in item for item in read_log()), "获胜的守护没有启动日志"
    assert exited[0].returncode == 0, f"第二个守护退出码 {exited[0].returncode}，预期 0"

    detail = f"同时启动两个，一个继续、一个立即退出（互斥体）；关键行：{line}"
    return detail, [
        "两个同时启动后只存活 1 个",
        "第二个写'已有守护在运行'并退出 0",
        "获胜者继续运行",
    ]


def case_backoff() -> tuple[str, list[str]]:
    global BLOCKER
    BLOCKER = PortBlocker(PORT)
    wd = start_watchdog()

    line1 = wait_log(r"已执行拉起命令", 30)
    assert line1, "30s 内没有第一次拉起命令"
    fail1 = wait_log(r"拉起失败", 15)
    assert fail1, "15s 内没有拉起失败日志"

    line2 = wait_log_count(r"已执行拉起命令", 2, 45)
    assert line2, "45s 内没有第二次拉起命令"
    ts1 = parse_log_ts(line1)
    ts2 = parse_log_ts(line2)
    assert ts1 and ts2, "拉起草日志没有时间戳"
    interval = (ts2 - ts1).total_seconds()
    assert interval >= 10.0, f"两次拉起间隔 {interval:.2f}s，小于 10s"

    # 第二次拉起同样会失败；等它落盘再断言 30 秒退避（避免日志写入竞态）
    line3 = wait_log(r"30 秒后重试", 15)
    assert line3, "第二次拉起失败后没有写 30 秒退避"

    lines = read_log()
    assert any("退避中" in line for line in lines), "日志没有'退避中'"
    assert any("10 秒后重试" in line for line in lines), "日志没有 10 秒退避"
    assert any("30 秒后重试" in line for line in lines), "日志没有 30 秒退避"
    assert not any("已拉起服务" in line for line in lines), "端口被占却拉起成功"
    assert wd.poll() is None, "守护自己退出了"

    detail = (f"两次拉起间隔 {interval:.2f}s（≥10s）；日志含 10/30 秒退避；"
              f"首次失败：{fail1}")
    return detail, [
        f"两次拉起间隔 ≥10s（实测 {interval:.2f}s）",
        "日志含'退避中'",
        "日志含 10 秒与 30 秒退避",
        "被占端口未被拉起成功",
    ]


# ---------------- 附加：Ctrl+Break 退出日志 ----------------

def case_exit_signal() -> tuple[str, list[str]]:
    fake = start_fake()
    proc = spawn_watchdog(console=True)
    line = wait_log(r"守护启动 pid=", 10)
    assert line, "console 守护没有启动"
    assert http_ping(2) == fake.pid, "假服务未应答"

    ctrl_break = getattr(signal, "CTRL_BREAK_EVENT", None)
    if ctrl_break is None:
        raise SkipTest("本平台没有 CTRL_BREAK_EVENT")
    try:
        proc.send_signal(ctrl_break)
    except Exception as exc:
        raise SkipTest(f"当前会话没有控制台，无法投递 Ctrl+Break：{exc}")

    exited = wait_proc_exit(proc, 5)
    assert exited, "Ctrl+Break 后 5s 内没有退出"
    line = wait_log(r"守护退出.*Ctrl\+Break", 5)
    assert line, "Ctrl+Break 后没有写'守护退出'日志"

    detail = f"Ctrl+Break 后退出并写日志：{line}"
    return detail, ["退出码正常", "日志含 Ctrl+Break 退出原因"]


def case_hard_kill_recovery() -> tuple[str, list[str]]:
    """硬杀无法在进程内写日志；验证下次启动补 [恢复] 行。"""
    fake = start_fake()
    wd1 = start_watchdog()
    old_pid = wd1.pid
    kill_proc(wd1, "硬杀测试")
    lines = read_log()
    assert not any(f"守护退出 pid={old_pid}" in line for line in lines), \
        "硬杀后竟然出现了退出日志（测试前提不成立）"

    wd2 = start_watchdog(shadow=True)
    line = wait_log(r"\[恢复\] 上次守护 pid=", 5)
    assert line, "硬杀后下次启动没有补 [恢复] 行"
    assert f"pid={old_pid}" in line, f"[恢复] 行的 pid 不对：{line}"
    assert wd2.poll() is None, "新守护启动后自己退出了"

    detail = f"硬杀 pid={old_pid} 无退出日志；下次启动补：{line}"
    return detail, [
        "硬杀后无退出日志（TerminateProcess 无法执行代码）",
        "下次启动出现 [恢复] 行",
        "[恢复] 行指向被硬杀的 pid",
    ]


CASES = [
    ("1. 健康 120 秒（0 次拉起）", "health"),
    ("2. 影子模式（只记日志，不拉起）", "shadow"),
    ("3. 正常模式杀进程（≤10s 拉起，且只 1 个）", "kill"),
    ("4. 停止标记（2s 内退出，之后 60s 不拉起）", "stop"),
    ("5. 查重（ping 慢，已有进程不拉起）", "dedupe"),
    ("6. 双守护（互斥体，第二个立即退出）", "double"),
    ("7. 退避（10s → 30s）", "backoff"),
]


def run_case(name: str, fn) -> None:
    clear_log()
    print(f"\n=== {name} ===")
    started = time.time()
    try:
        detail, checks = fn()
        snap = read_log()
        RESULTS.append(dict(name=name, status="PASS", detail=detail, checks=checks,
                            seconds=time.time() - started, lines=snap))
        print(f"[PASS] {name}: {detail}")
    except SkipTest as exc:
        snap = read_log()
        RESULTS.append(dict(name=name, status="SKIP", detail=str(exc), checks=[],
                            seconds=time.time() - started, lines=snap))
        print(f"[SKIP] {name}: {exc}")
    except Exception as exc:
        snap = read_log()
        tb = traceback.format_exc(limit=3)
        RESULTS.append(dict(name=name, status="FAIL", detail=f"{type(exc).__name__}: {exc}",
                            checks=[], seconds=time.time() - started, lines=snap, trace=tb))
        print(f"[FAIL] {name}: {type(exc).__name__}: {exc}")
        print(tb)
    finally:
        cleanup_after_case()


def protect_snapshot() -> dict:
    names = ["watchdog.pyw", "tools/test-watchdog-shadow.py", "app.js", "server.py",
             "课堂转写.bat", "停止服务.bat", "VERSION"]
    return {name: sha256(ROOT / name) for name in names}


def observe_8787() -> str:
    """只读观察 8787：监听者 + 本目录 server.py --port 8787 的进程。不连接、不操作。"""
    if os.name != "nt":
        return "非 Windows"
    script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "$conns=@(Get-NetTCPConnection -LocalPort 8787);"
        "$owners=(($conns | Where-Object { $_.OwningProcess -ne 0 -and $_.State -ne 'TimeWait' } | "
        "ForEach-Object { [string]$_.OwningProcess } | Sort-Object -Unique) -join ',');"
        "$procs=@();"
        "foreach($p in @(Get-CimInstance Win32_Process)){"
        "  if(($p.Name -eq 'python.exe' -or $p.Name -eq 'pythonw.exe') -and $p.CommandLine -and "
        "     $p.CommandLine.Contains('server.py') -and "
        "     ($p.CommandLine.Contains('--port 8787') -or $p.CommandLine.Contains('--port=8787'))){"
        "    $procs += [string]$p.ProcessId"
        "  }"
        "}"
        "'LISTEN_OWNERS=' + $owners + ';SERVER_PIDS=' + ($procs -join ',')"
    )
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True, text=True, timeout=15, encoding="utf-8", errors="replace",
            creationflags=CREATE_NO_WINDOW)
        return (result.stdout or "").strip().replace("\r", "").replace("\n", " ") or "未读到"
    except Exception as exc:
        return f"未读到（{exc}）"


def pick_key_lines(lines: list[str], limit: int = 20) -> list[str]:
    key = re.compile(
        r"守护启动|单实例|启动探活|心跳|探活失败|疑似死|已有进程|shadow|"
        r"已执行拉起命令|已拉起服务|拉起失败|退避中|stop\.flag|守护退出|\[恢复\]|"
        r"已有守护")
    picked = [line for line in lines if key.search(line)]
    if not picked:
        picked = lines[-8:]
    if len(picked) > limit:
        picked = picked[:10] + ["…（中间省略）…"] + picked[-10:]
    return picked


def write_report(args, before: dict, after: dict, obs_before: str, obs_after: str,
                 elapsed: float) -> Path:
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    required = [r for r in RESULTS if "附加" not in r["name"]]
    extra = [r for r in RESULTS if "附加" in r["name"]]
    passed = sum(1 for r in required if r["status"] == "PASS")
    skipped = sum(1 for r in RESULTS if r["status"] == "SKIP")
    failed = sum(1 for r in RESULTS if r["status"] == "FAIL")
    extra_status = "、".join(f"{r['status']}" for r in extra) or "无"

    out = []
    out.append("# 安全版守护演练日志（watchdog.pyw）\n")
    out.append(f"- 生成时间：`{now_tag()}`")
    out.append(f"- 环境：`{sys.version.split()[0]}`；pythonw=`{PYTHONW}`；端口 `{PORT}`；目录 `{WD2}`")
    out.append(f"- 用时：{elapsed:.1f}s")
    out.append(f"- 结果：**{passed}/{len(required)} 项通过**；"
               f"附加 {len(extra)} 项（{extra_status}）；失败 {failed}；跳过 {skipped}")
    if args.quick or args.only:
        out.append("- **注意：本次使用了 --quick / --only，不是完整验收结果。**")
    out.append(f"- 红线：本脚本只使用 `{WD2}` 与端口 8898；"
               f"未监听/未连接 8787；未修改 `app.js`、`server.py`、`课堂转写.bat`、`停止服务.bat`、`VERSION`。\n")

    out.append("## 保护文件哈希（演练前后对照）\n")
    out.append("| 文件 | 演练前 | 演练后 | 结论 |")
    out.append("|---|---|---|---|")
    for name, digest in before.items():
        same = digest == after.get(name)
        out.append(f"| `{name}` | `{digest[:16]}…` | `{after.get(name, '')[:16]}…` | "
                   f"{'未改' if same else '**有变化（外部修改）**'} |")
    out.append("")
    out.append(f"- 8787 观察（只读）：演练前 `{obs_before}`；演练后 `{obs_after}`")
    out.append("")

    for item in RESULTS:
        out.append(f"## {item['name']} — {item['status']}（{item['seconds']:.1f}s）\n")
        out.append(f"{item['detail']}\n")
        if item["checks"]:
            out.append("断言：")
            for check in item["checks"]:
                out.append(f"- {check}")
            out.append("")
        if item.get("trace"):
            out.append("异常：\n```text")
            out.append(item["trace"].rstrip())
            out.append("```\n")
        out.append("关键日志：\n```text")
        excerpt = pick_key_lines(item["lines"], 24 if item["status"] == "PASS" else 40)
        out.extend(excerpt or ["（无日志）"])
        out.append("```\n")

    out.append("## 说明\n")
    out.append("- 本报告由 `tools/test-watchdog-shadow.py` 自动生成；重跑命令："
               "`python tools/test-watchdog-shadow.py`。")
    out.append("- 演练脚本只按精确 PID 结束自己启动的进程；不会 `taskkill /IM python.exe`。")
    out.append("- 硬杀（TerminateProcess / `taskkill /F`）无法在被杀进程内写日志；"
               "`watchdog.pyw` 用下次启动的 `[恢复]` 行补偿（见第 9 项）。"
               "停止标记与 Ctrl+Break 的退出日志见第 4、8 项。")
    out.append("- 8787 只有只读观察，演练脚本不连接、不监听、不杀它的进程；"
               "真实服务若在演练期间被外部重启，不是本脚本所为。")
    out.append("")
    out.append("## 启用方式与前置条件（默认不启用）\n")
    out.append("### 1) 默认不启用\n")
    out.append("- `watchdog.pyw` 没有写开机启动、没有被 `server.py` 调用、没有改任何 `.bat`。")
    out.append("- 本轮交付后，8787 上不会自动出现守护；必须手动启动或未来由 bat 按需启动。\n")
    out.append("### 2) 手动启动（推荐先影子跑 1~2 天）\n")
    out.append("```powershell")
    out.append("& \"C:\\Users\\92182\\AppData\\Roaming\\uv\\python\\cpython-3.12-windows-x86_64-none\\pythonw.exe\" `")
    out.append("  \"D:\\DSH-Data\\workspace\\lecture-transcribe\\watchdog.pyw\" `")
    out.append("  --port 8787 --dir \"D:\\DSH-Data\\workspace\\lecture-transcribe\" --shadow")
    out.append("```")
    out.append("确认日志只出现 `[shadow] 本会拉起`、没有服务被拉起后，去掉 `--shadow` 再启动。\n")
    out.append("### 3) bat 加一行（未来，本轮不改）\n")
    out.append("```bat")
    out.append("start \"\" \"%~dp0python\\pythonw.exe\" \"%~dp0watchdog.pyw\" --port %PORT% --dir \"%~dp0\"")
    out.append("```")
    out.append("注意：当前 `课堂转写.bat` 是**前台**运行 `server.py`。守护应等**服务已经起来之后**再启动，"
               "或单独放一个「启动守护.bat」；不要和前台服务同时抢启动（虽然会查重，但没必要冒这个窗口）。\n")
    out.append("### 4) 启用前还必须补齐（否则会重演事故）\n")
    out.append("1. **关窗口必须写 stop.flag**：当前 `server.py` 只在 `/api/shutdown`（页面停止 / 停止服务.bat）"
               "时写 `logs/stop.flag`；直接关控制台会杀掉服务但不写标记，守护会把它拉回来。"
               "启用前必须让关窗口/退出路径也写 stop.flag（改 server.py 的信号处理或由 bat 在退出时调用停止脚本）。")
    out.append("2. **停止服务.bat 必须在找不到服务进程时也写 stop.flag**：现在它只在找到本目录 "
               "`server.py` 进程时才写标记；如果服务已经挂了、只剩守护，它会走「没有找到」分支，"
               "守护随后仍会把服务拉回来。")
    out.append("3. **确认端口独占**：`server.py` 已用 `SO_EXCLUSIVEADDRUSE`（本轮未改），保持；"
               "不要回退到 `SO_REUSEADDR`。")
    out.append("4. **先影子**：至少 1~2 天，检查日志里没有误判、没有频繁 `[shadow]`。")
    out.append("5. **上线后做一次停止验收**：启动守护 → 页面点停止 / 停止服务.bat → "
               "确认守护退出、60 秒内服务没有回来。")
    out.append("6. **不要加开机启动 / 计划任务**：本版设计就是按需启动，避免无人看守时误判。")
    out.append("7. **日志**：`logs/watchdog.log` 每行带时间与原因；长期运行可定期归档。")
    out.append("")

    REPORT.write_text("\n".join(out), encoding="utf-8")
    return REPORT


def preflight() -> None:
    assert WATCHDOG.exists(), f"找不到 {WATCHDOG}"
    assert PORT == 8898, "本脚本只允许 8898"
    if watchdog_mutex_held():
        raise SystemExit("已有守护持有 Global\\LectureTranscribeWatchdog，拒绝演练（请先停掉它）")
    if port_open():
        raise SystemExit("8898 已被监听，拒绝演练（不杀未知进程）")
    pids = find_server_pids()
    if pids is None:
        raise SystemExit("查重扫描（PowerShell/Get-CimInstance）不可用，无法安全演练")
    if pids:
        raise SystemExit(f"8898 已有 server.py 进程 {pids}，拒绝演练（不杀未知进程）")


def reset_wd2() -> None:
    resolved = WD2.resolve()
    assert resolved.parent == TEMP_ROOT and resolved.name == "wd2", f"拒绝清理 {resolved}"
    if WD2.exists():
        shutil.rmtree(WD2)
    (WD2 / "logs").mkdir(parents=True, exist_ok=True)
    (WD2 / "server.py").write_text(FAKE_SERVER, encoding="utf-8")


def main() -> int:
    setup_console()
    parser = argparse.ArgumentParser(description="安全版守护一键演练（只碰 8898 / %TEMP%\\wd2）")
    parser.add_argument("--quick", action="store_true", help="缩短健康/静默时长，仅调试")
    parser.add_argument("--only", default="", help="只跑指定项，例如 1,2,3")
    parser.add_argument("--keep", action="store_true", help="保留 %TEMP%\\wd2")
    args = parser.parse_args()

    print(f"watchdog={WATCHDOG}")
    print(f"python={PYTHON}")
    print(f"pythonw={PYTHONW}")
    print(f"temp={WD2} port={PORT}")

    preflight()
    reset_wd2()

    before = protect_snapshot()
    obs_before = observe_8787()
    started = time.time()

    health_seconds = 10.0 if args.quick else 120.0
    stop_quiet = 8.0 if args.quick else 60.0

    selected = set()
    if args.only:
        selected = {int(x) for x in re.split(r"[,\s]+", args.only.strip()) if x}

    runners = {
        1: lambda: run_case(CASES[0][0], lambda: case_health(health_seconds)),
        2: lambda: run_case(CASES[1][0], case_shadow),
        3: lambda: run_case(CASES[2][0], case_kill),
        4: lambda: run_case(CASES[3][0], lambda: case_stop(stop_quiet)),
        5: lambda: run_case(CASES[4][0], case_dedupe),
        6: lambda: run_case(CASES[5][0], case_double),
        7: lambda: run_case(CASES[6][0], case_backoff),
    }
    for index in range(1, 8):
        if selected and index not in selected:
            continue
        runners[index]()
    if not selected or 8 in selected:
        run_case("8. 附加：Ctrl+Break 退出日志", case_exit_signal)
    if not selected or 9 in selected:
        run_case("9. 附加：硬杀后下次启动补 [恢复]", case_hard_kill_recovery)

    after = protect_snapshot()
    obs_after = observe_8787()
    report = write_report(args, before, after, obs_before, obs_after, time.time() - started)

    print("\n" + "=" * 60)
    for item in RESULTS:
        print(f"[{item['status']}] {item['name']}：{item['detail']}")
    print("=" * 60)
    print(f"报告：{report}")
    if not args.keep:
        shutil.rmtree(WD2, ignore_errors=True)
        print(f"已清理：{WD2}")
    else:
        print(f"已保留：{WD2}")

    required = [r for r in RESULTS if "附加" not in r["name"]]
    ok = all(r["status"] == "PASS" for r in required)
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
