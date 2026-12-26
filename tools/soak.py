"""20 分钟浸泡测试（副本专用）：模拟录音上传 + 周期请求，量 ping / CPU / 线程。

用法：
    python tools/soak.py http://127.0.0.1:8899 [--minutes 20] [--session S-soak-test]

每 5~10 秒 POST 一段 1 秒静音 WAV 到 /api/segment，每 3 秒 GET /api/ping，
每 15 秒 GET /api/diarize、/api/config、/api/stats。结束时输出：
  ping p50/p90/max、进程 CPU 占单核百分比、线程数 start/max/end、内存峰值。
判定：p90 < 50ms、CPU < 20%、线程数不增长（end <= start + 2）。
"""
import argparse
import json
import random
import statistics
import struct
import time
import urllib.request

import psutil


def wav_silence(seconds: float = 1.0, rate: int = 16000) -> bytes:
    n = int(seconds * rate)
    data = b"\x00\x00" * n
    header = b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
    fmt = b"fmt " + struct.pack("<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16)
    return header + fmt + b"data" + struct.pack("<I", len(data)) + data


def get(base: str, path: str, timeout: float = 10.0) -> tuple[int, bytes, float]:
    t0 = time.perf_counter()
    with urllib.request.urlopen(base + path, timeout=timeout) as r:
        body = r.read()
        return r.status, body, (time.perf_counter() - t0) * 1000.0


def post(base: str, path: str, body: bytes, timeout: float = 15.0) -> int:
    req = urllib.request.Request(base + path, data=body, method="POST",
                                 headers={"Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        r.read()
        return r.status


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("base", nargs="?", default="http://127.0.0.1:8899")
    ap.add_argument("--minutes", type=float, default=20.0)
    ap.add_argument("--session", default="S-soak-test")
    args = ap.parse_args()
    base = args.base.rstrip("/")

    with urllib.request.urlopen(base + "/api/ping", timeout=5) as r:
        pid = int(json.loads(r.read().decode())["pid"])
    proc = psutil.Process(pid)
    proc.cpu_percent(None)  # 初始化采样
    cpu0 = sum(proc.cpu_times()[:2])
    threads0 = proc.num_threads()
    mem_max = 0.0
    threads_max = threads0

    wav = wav_silence(1.0)
    ping = []
    start = time.time()
    end = start + args.minutes * 60
    seq = 0
    next_audio = start
    next_ping = start
    next_periodic = start
    last_sample = start

    while time.time() < end:
        now = time.time()
        if now >= next_audio:
            seq += 1
            try:
                post(base, f"/api/segment?session={args.session}&seq={seq}", wav)
            except Exception as exc:
                print("segment 失败:", exc, flush=True)
            next_audio = now + random.uniform(5.0, 10.0)
        if now >= next_ping:
            try:
                _, _, ms = get(base, "/api/ping", timeout=5)
                ping.append(ms)
            except Exception as exc:
                print("ping 失败:", exc, flush=True)
            next_ping = now + 3.0
        if now >= next_periodic:
            for path in (f"/api/diarize?session={args.session}", "/api/config", "/api/stats"):
                try:
                    get(base, path, timeout=10)
                except Exception as exc:
                    print(path, "失败:", exc, flush=True)
            next_periodic = now + 15.0
        if now - last_sample >= 5.0:
            last_sample = now
            try:
                mem_max = max(mem_max, proc.memory_info().rss / 1048576)
                threads_max = max(threads_max, proc.num_threads())
            except Exception:
                pass
        time.sleep(0.2)

    wall = time.time() - start
    cpu_seconds = sum(proc.cpu_times()[:2]) - cpu0
    cpu_pct = (cpu_seconds / wall) * 100.0
    threads_end = proc.num_threads()
    mem_max = max(mem_max, proc.memory_info().rss / 1048576)

    ping.sort()
    def pct(p):
        return ping[min(len(ping) - 1, int(len(ping) * p))] if ping else 0.0
    result = {
        "wall_s": round(wall, 1),
        "audio_posts": seq,
        "ping_count": len(ping),
        "ping_p50_ms": round(pct(0.50), 1),
        "ping_p90_ms": round(pct(0.90), 1),
        "ping_max_ms": round(max(ping) if ping else 0, 1),
        "cpu_pct_of_one_core": round(cpu_pct, 1),
        "cpu_seconds": round(cpu_seconds, 1),
        "threads_start": threads0,
        "threads_max": threads_max,
        "threads_end": threads_end,
        "mem_max_mb": round(mem_max, 1),
        "pid": pid,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    ok = (len(ping) > 60 and result["ping_p90_ms"] < 50.0
          and cpu_pct < 20.0 and threads_end <= threads0 + 2)
    print("PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
