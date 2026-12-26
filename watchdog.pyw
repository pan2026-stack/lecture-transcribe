# -*- coding: utf-8 -*-
"""LectureTranscribe 安全版守护（watchdog.pyw）

这个文件默认**不启用**：不写开机启动、不改任何 .bat、不会被 server.py 自动拉起。
只有手动运行，或未来由「课堂转写.bat」按需启动时才会生效。

参数
    --port   服务端口，默认 8787
    --dir    程序目录（server.py 所在），默认本文件所在目录
    --shadow 影子模式：只写日志，绝不拉起任何进程

每一条规则对应一次真实事故（旧版守护见 %TEMP%\\lt-12613-backup，未照抄）：

  A. 旧版单次 ping 超时就判定"死了"，一分钟内拉起了 7 个实例
     → 本版：探活超时 5 秒、间隔 1 秒，**连续 3 次**失败才算疑似死；成功一次立即清零。
  B. 多个 server.py 同时绑 8787，端口重复绑定、请求被分到不同实例
     → 本版：疑似死后先用 Get-CimInstance 查命令行里同时有 server.py 和 --port 的
        python/pythonw；找到就只写"已有进程，等待恢复"，绝不拉起。
        查重失败（PowerShell 扫不出来）也**不拉起**，安全优先。
  C. 用户点了"停止服务"，守护又把服务拉回来
     → 本版：每一轮循环第一步检查 logs/stop.flag，存在就立刻退出，不再拉起；
        守护启动时也先检查一次。
  D. 双守护：旧版用 pid 文件，死 pid 残留会误判；互斥体建失败还"放行"
     → 本版：只认命名互斥体 Global\\LectureTranscribeWatchdog，第二个立即退出并写日志；
        互斥体建不出来就退出（fail-closed），不放行。
  E. 拉起失败后每秒重试，把机器拖垮
     → 本版：10s → 30s → 60s 退避；退避期间不重复拉起。
  F. 拉起后不等应答就继续，短时间连拉
     → 本版：每次拉起后最多等 15 秒应答；失败计一次退避；任何时刻只允许一个在途拉起。
  G. 关窗口/强杀后没有痕迹
     → 本版：Ctrl+C / Ctrl+Break / 正常退出都写"守护退出"；硬杀（TerminateProcess）
        在进程内无法执行任何代码，下次启动会补一行"[恢复] 上次守护未留下退出日志"。
        注意：真正避免"关窗口后被拉回"要靠服务端/停止脚本先写 stop.flag（见交付说明）。

设计约束：不碰 8787、不改 app.js/server.py、不打包、不写 VERSION。
"""

import argparse
import atexit
import ctypes
import json
import os
import re
import signal
import subprocess
import sys
import time
import urllib.request
from ctypes import wintypes
from pathlib import Path

# ---------------- 可调参数（全部对应上面的规则） ----------------
PROBE_INTERVAL = 1.0          # 规则 A：两次探活间隔 1 秒
PROBE_TIMEOUT = 5             # 规则 A：单次探活超时 5 秒
FAIL_THRESHOLD = 3            # 规则 A：连续 3 次失败才算疑似死
START_WAIT = 15.0             # 规则 F：拉起后最多等 15 秒应答
BACKOFF_SECONDS = (10, 30, 60)  # 规则 E：拉起失败后的退避
HEARTBEAT_SECONDS = 60.0      # 健康时每 60 秒一行心跳，证明"还活着但没动手"
DEDUPE_LOG_SECONDS = 30.0     # "已有进程/退避中"最多 30 秒提示一次，防止刷日志

MUTEX_NAME = r"Global\LectureTranscribeWatchdog"
MUTEX_FALLBACK = r"Local\LectureTranscribeWatchdog"
ERROR_ALREADY_EXISTS = 183
CREATE_NO_WINDOW = 0x08000000

# ---------------- 运行时全局（main 里按参数赋值） ----------------
PORT = 8787
SERVICE_DIR = Path(__file__).resolve().parent
BASE = f"http://127.0.0.1:{PORT}"
SERVER = SERVICE_DIR / "server.py"
LOGS = SERVICE_DIR / "logs"
LOG = LOGS / "watchdog.log"
STOP_FLAG = LOGS / "stop.flag"
SHADOW = False
_MUTEX = None                 # 句柄必须活到进程结束，回收掉互斥体就没了
_EXIT_LOGGED = False
# 本机探活绝不走系统代理：代理会把 127.0.0.1 的失败拖慢/改写成别的错误。
_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _stamp() -> str:
    now = time.time()
    return time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now)) + f".{int(now * 1000) % 1000:03d}"


def log(msg: str) -> None:
    """写一行日志（带时间与原因）。日志失败不能影响守护本身。"""
    try:
        LOG.parent.mkdir(parents=True, exist_ok=True)
        with open(LOG, "a", encoding="utf-8", errors="replace") as fh:
            fh.write(f"[{_stamp()}] {msg}\n")
    except OSError:
        pass


def log_exit(reason: str) -> None:
    """退出日志只写一次；信号处理、finally、atexit 谁先到谁写。"""
    global _EXIT_LOGGED
    if _EXIT_LOGGED:
        return
    _EXIT_LOGGED = True
    log(f"守护退出 pid={os.getpid()}（{reason}）")


def _signal_name(signum: int) -> str:
    if signum == signal.SIGINT:
        return "Ctrl+C"
    if signum == getattr(signal, "SIGBREAK", None):
        return "Ctrl+Break"
    if signum == signal.SIGTERM:
        return "SIGTERM"
    return f"信号 {signum}"


def _handle_signal(signum, frame) -> None:
    # 规则 G：Ctrl+C / Ctrl+Break 先留一行再退出。
    log_exit(f"收到 {_signal_name(signum)} 信号")
    raise SystemExit(0)


def install_exit_handlers() -> None:
    for sig in (signal.SIGINT, signal.SIGTERM, getattr(signal, "SIGBREAK", None)):
        if sig is None:
            continue
        try:
            signal.signal(sig, _handle_signal)
        except (ValueError, OSError):
            pass
    atexit.register(lambda: log_exit("进程结束（atexit）"))


def note_previous_crash() -> None:
    """规则 G：硬杀无法在进程内写日志；下次启动补一行，便于事后归因。

    只在上次"守护启动"之后没有"守护退出"时补；日志被截断/轮转时不会误报。
    """
    try:
        lines = LOG.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return
    last_start = ""
    clean = False
    for line in lines:
        if "守护启动 pid=" in line:
            last_start = line
            clean = False
        elif "守护退出 pid=" in line:
            clean = True
    if last_start and not clean:
        m = re.search(r"守护启动 pid=(\d+)", last_start)
        old_pid = m.group(1) if m else "?"
        log(f"[恢复] 上次守护 pid={old_pid} 没有留下退出日志（可能被强制结束），本次重新接管")


def acquire_mutex():
    """规则 D：命名互斥体单实例。返回 (是否拿到, 名字)。

    旧版在互斥体创建失败时"放行"，本次改成 fail-closed：建不出来就退出，
    宁可没有守护，也不要两个守护同时拉起服务。
    """
    global _MUTEX
    if os.name != "nt":
        return True, "非 Windows，未使用互斥体"
    try:
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    except (OSError, AttributeError) as exc:
        log(f"互斥体不可用（{exc}），为避免双守护，本次退出")
        return False, ""

    for name in (MUTEX_NAME, MUTEX_FALLBACK):
        handle = kernel32.CreateMutexW(None, True, name)
        err = ctypes.get_last_error()
        if not handle:
            log(f"创建互斥体 {name} 失败（错误码 {err}）")
            continue
        if err == ERROR_ALREADY_EXISTS:
            kernel32.CloseHandle(handle)
            log(f"已有守护在运行（互斥体 {name} 已存在），本次退出 pid={os.getpid()}")
            return False, name
        _MUTEX = handle
        if name != MUTEX_NAME:
            log(f"[注意] 无法使用 {MUTEX_NAME}，退回 {name}；只保证同一登录会话内单实例")
        return True, name

    log("无法创建任何守护互斥体，为避免双实例，本次退出")
    return False, ""


def ping() -> int:
    """探活：成功返回服务 pid，失败返回 0。单次超时 PROBE_TIMEOUT 秒。"""
    try:
        req = urllib.request.Request(BASE + "/api/ping", headers={"Connection": "close"})
        with _OPENER.open(req, timeout=PROBE_TIMEOUT) as resp:
            if resp.status != 200:
                return 0
            data = json.loads(resp.read().decode("utf-8", "replace"))
            return int(data.get("pid") or 0)
    except Exception:
        return 0


def find_server_pids():
    """规则 B：查命令行里同时有 server.py 和 --port <PORT> 的 python/pythonw。

    返回 (pids, 扫描是否可信)。扫描失败时调用方必须按"不拉起"处理。
    走 PowerShell + Get-CimInstance；输出只有 pid 数字，不依赖中文编码。
    """
    if os.name != "nt":
        return [], True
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
    flags = CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script],
            capture_output=True, text=True, timeout=20, env=env,
            creationflags=flags, encoding="utf-8", errors="replace")
    except Exception as exc:
        log(f"查重扫描失败：{type(exc).__name__}: {exc}")
        return [], False
    if result.returncode != 0:
        detail = ((result.stderr or "").strip().splitlines() or [""])[-1][:200]
        log(f"查重扫描失败：PowerShell 退出码 {result.returncode} {detail}")
        return [], False
    pids = [int(x) for x in re.findall(r"\d+", result.stdout or "")]
    pids = [p for p in pids if p != os.getpid()]
    return pids, True


def pythonw_for_server():
    """规则 F：只接受 pythonw.exe，绝不退回 python.exe（会弹控制台）。"""
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe" and exe.exists():
        return exe
    portable = SERVICE_DIR / "python" / "pythonw.exe"
    if portable.exists():
        return portable
    sibling = exe.with_name("pythonw.exe")
    if sibling.exists():
        return sibling
    return None


def start_server():
    """规则 F：拉起 pythonw.exe server.py --port <PORT>，cwd 必须是 --dir。

    返回 Popen 或 None；只负责发出命令，是否真的活了由 wait_for_ping 判断。
    """
    if not SERVER.exists():
        log(f"拉起失败：找不到 {SERVER}")
        return None
    py = pythonw_for_server()
    if py is None:
        log("拉起失败：找不到 pythonw.exe（不会退回 python.exe）")
        return None
    flags = CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        proc = subprocess.Popen(
            [str(py), str(SERVER), "--port", str(PORT)],
            cwd=str(SERVICE_DIR),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            creationflags=flags,
            close_fds=True,
        )
    except Exception as exc:
        log(f"拉起失败：Popen 异常 {type(exc).__name__}: {exc}")
        return None
    log(f"已执行拉起命令：{py.name} server.py --port {PORT}（pid={proc.pid}），最多等 {START_WAIT:.0f}s 应答")
    return proc


def wait_for_ping(proc, timeout: float) -> int:
    """等端口应答。返回 pid；0=超时/进程已退出；-1=等待期间发现 stop.flag。"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        if STOP_FLAG.exists():
            return -1
        pid = ping()
        if pid:
            return pid
        if proc is not None and proc.poll() is not None:
            return 0
        time.sleep(0.3)
    return 0


def _pace(cycle_start: float) -> None:
    """按“探活起点间隔 1 秒”节拍。

    规则 A 的间隔按“两次开始探活”算，而不是“失败后再睡 1 秒”：
    一次探活如果本身已经花了 2 秒（Windows 对本机已关闭端口的拒绝会延迟），
    再硬睡 1 秒会让 3 次失败拖到 9 秒，误判窗口被无谓拉长。这里只补足到 1 秒。
    """
    remain = PROBE_INTERVAL - (time.time() - cycle_start)
    if remain > 0:
        time.sleep(remain)


def run(args) -> int:
    global PORT, SERVICE_DIR, BASE, SERVER, LOGS, LOG, STOP_FLAG, SHADOW

    PORT = int(args.port)
    SERVICE_DIR = Path(args.dir).resolve()
    BASE = f"http://127.0.0.1:{PORT}"
    SERVER = SERVICE_DIR / "server.py"
    LOGS = SERVICE_DIR / "logs"
    LOG = LOGS / "watchdog.log"
    STOP_FLAG = LOGS / "stop.flag"
    SHADOW = bool(args.shadow)

    ok, mutex_detail = acquire_mutex()
    if not ok:
        return 0
    install_exit_handlers()
    note_previous_crash()
    log(f"守护启动 pid={os.getpid()} 端口={PORT} 目录={SERVICE_DIR} "
        f"模式={'影子（只记录，不拉起）' if SHADOW else '正常'}")
    if mutex_detail:
        log(f"单实例：{mutex_detail}")

    exit_reason = "主循环结束"
    try:
        # 规则 C：启动时先看停止标记，避免"停止后又被拉回"。
        if STOP_FLAG.exists():
            exit_reason = "启动时已存在 stop.flag"
            log("发现 stop.flag（用户已要求停止），守护不启动服务，直接退出")
            return 0

        fails = 0
        attempts = 0
        next_attempt = 0.0
        last_attempt_at = 0.0
        last_wait = 0
        last_dedupe_log = 0.0
        last_heartbeat = time.time()
        first_health = True

        while True:
            cycle_start = time.time()
            # 规则 C：每一轮循环先检查停止标记，再谈探活/拉起。
            if STOP_FLAG.exists():
                exit_reason = "stop.flag"
                log(f"发现 {STOP_FLAG.name}（用户要停止服务），守护退出，不再拉起")
                return 0

            pid = ping()
            now = time.time()

            if pid:
                if fails:
                    log(f"服务恢复（pid={pid}，此前连续失败 {fails} 次）")
                elif first_health:
                    log(f"启动探活：服务健康 pid={pid}（端口 {PORT}）")
                    first_health = False
                fails = 0
                attempts = 0
                next_attempt = 0.0
                last_attempt_at = 0.0
                last_wait = 0
                if now - last_heartbeat >= HEARTBEAT_SECONDS:
                    last_heartbeat = now
                    log(f"心跳：服务健康 pid={pid}（端口 {PORT}，已连续成功）")
                _pace(cycle_start)
                continue

            # 规则 A：只记录第一次失败和达到阈值那一次，避免日志刷屏。
            fails += 1
            if fails == 1:
                log(f"探活失败（连续 1/{FAIL_THRESHOLD}，超时 {PROBE_TIMEOUT}s、间隔 {PROBE_INTERVAL:.0f}s），继续观察")
            if fails < FAIL_THRESHOLD:
                _pace(cycle_start)
                continue

            log(f"疑似死：连续 {FAIL_THRESHOLD} 次探活失败（端口 {PORT} 无应答），开始查重")
            pids, scan_ok = find_server_pids()
            now = time.time()

            # 规则 B：查重不可信就不拉起。
            if not scan_ok:
                if now - last_dedupe_log >= DEDUPE_LOG_SECONDS:
                    if SHADOW:
                        log("[shadow] 本不会拉起（原因：查重扫描失败，按安全优先不拉起）")
                    else:
                        log("查重失败（扫描不到进程列表），本轮不拉起，继续观察")
                    last_dedupe_log = now
                fails = 0
                _pace(cycle_start)
                continue

            # 规则 B：已有同端口 server.py 进程 → 只观察，不拉起。
            if pids:
                if now - last_dedupe_log >= DEDUPE_LOG_SECONDS:
                    preview = ", ".join(str(p) for p in pids[:5]) + ("..." if len(pids) > 5 else "")
                    if SHADOW:
                        log(f"[shadow] 本不会拉起（原因：已有 server.py 进程 [{preview}] 在跑，"
                            f"端口 {PORT}）")
                    else:
                        log(f"已有进程 [{preview}] 在跑（server.py --port {PORT}），等待恢复，不拉起")
                    last_dedupe_log = now
                fails = 0
                _pace(cycle_start)
                continue

            # 影子模式：只写"本会拉起"，绝不执行。
            if SHADOW:
                if now >= next_attempt:
                    log(f"[shadow] 本会拉起（原因：连续 {FAIL_THRESHOLD} 次探活失败且未发现 server.py 进程；"
                        f"影子模式不执行）")
                    attempts += 1
                    wait = BACKOFF_SECONDS[min(attempts - 1, len(BACKOFF_SECONDS) - 1)]
                    next_attempt = now + wait
                fails = 0
                _pace(cycle_start)
                continue

            # 规则 E：退避期内不拉起，只提示。
            if now < next_attempt:
                if now - last_dedupe_log >= DEDUPE_LOG_SECONDS:
                    elapsed = now - last_attempt_at if last_attempt_at else 0.0
                    log(f"退避中：距上次拉起失败 {elapsed:.0f}s，至少还要等 {next_attempt - now:.0f}s"
                        f"（上次退避 {last_wait}s）")
                    last_dedupe_log = now
                fails = 0
                _pace(cycle_start)
                continue

            # 规则 F：一次只发一个拉起命令，等应答，失败立刻进入退避。
            last_attempt_at = time.time()
            proc = start_server()
            if proc is None:
                attempts += 1
                wait = BACKOFF_SECONDS[min(attempts - 1, len(BACKOFF_SECONDS) - 1)]
                last_wait = wait
                next_attempt = time.time() + wait
                log(f"拉起失败（未能启动进程），{wait} 秒后重试（第 {attempts} 次失败）")
                fails = 0
                _pace(cycle_start)
                continue

            pid = wait_for_ping(proc, START_WAIT)
            if pid == -1:
                exit_reason = "等待拉起时发现 stop.flag"
                log("等待拉起应答时发现 stop.flag（用户要停止），放弃本次拉起，守护退出")
                return 0
            if pid:
                log(f"已拉起服务（pid={pid}，耗时 {time.time() - last_attempt_at:.1f}s）")
                attempts = 0
                next_attempt = 0.0
                last_attempt_at = 0.0
                last_wait = 0
                fails = 0
                first_health = False
                last_heartbeat = time.time()
            else:
                code = proc.poll()
                attempts += 1
                wait = BACKOFF_SECONDS[min(attempts - 1, len(BACKOFF_SECONDS) - 1)]
                last_wait = wait
                next_attempt = time.time() + wait
                if code is not None:
                    log(f"拉起失败：进程已退出（退出码 {code}），{wait} 秒后重试（第 {attempts} 次失败）")
                else:
                    log(f"拉起失败：{START_WAIT:.0f}s 内没有应答（进程仍在 pid={proc.pid}），"
                        f"{wait} 秒后重试（第 {attempts} 次失败）")
                fails = 0
            _pace(cycle_start)

    except SystemExit:
        raise
    except BaseException as exc:
        exit_reason = f"异常 {type(exc).__name__}"
        log(f"守护异常：{type(exc).__name__}: {exc}")
        raise
    finally:
        log_exit(exit_reason)


def parse_args(argv):
    parser = argparse.ArgumentParser(
        description="LectureTranscribe 安全版守护（默认不启用；--shadow 只记日志不拉起）")
    parser.add_argument("--port", type=int, default=8787, help="服务端口，默认 8787")
    parser.add_argument("--dir", default=str(Path(__file__).resolve().parent),
                        help="程序目录（server.py 所在），默认本文件目录")
    parser.add_argument("--shadow", action="store_true", help="影子模式：只记日志，绝不拉起")
    args = parser.parse_args(argv)
    if not 1 <= args.port <= 65535:
        parser.error("--port 必须在 1..65535")
    return args


def main(argv=None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    return run(args)


if __name__ == "__main__":
    sys.exit(main())
