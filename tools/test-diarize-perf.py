"""Diarize 缓存性能断言（副本专用，默认不碰 8787）。

用法：
    python tools/test-diarize-perf.py <副本目录> [--port 8897] [--n 700] [--requests 30]

做三件事：
  1. 在进程内把 N 条假声纹塞进 SPK_STORE（不写盘、不碰真实会话）；
  2. 起一个只监听 127.0.0.1 的 HTTP 服务，用真实 HTTP 打 /api/diarize；
  3. 断言每次请求 < 200ms，并打印重算次数 / 最慢一次。
"""
import argparse
import importlib.util
import json
import random
import statistics
import sys
import threading
import time
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path


def load_server(lab: Path):
    sys.path.insert(0, str(lab))
    spec = importlib.util.spec_from_file_location("lt_server_perf", lab / "server.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["lt_server_perf"] = mod
    spec.loader.exec_module(mod)
    return mod


def unit_vec(rng: random.Random) -> list[float]:
    v = [rng.uniform(-1.0, 1.0) for _ in range(192)]
    norm = sum(x * x for x in v) ** 0.5 or 1.0
    return [x / norm for x in v]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("lab")
    ap.add_argument("--port", type=int, default=8897)
    ap.add_argument("--n", type=int, default=700)
    ap.add_argument("--requests", type=int, default=30)
    args = ap.parse_args()

    lab = Path(args.lab).resolve()
    server = load_server(lab)
    server.ALLOW_REMOTE = False

    sid = f"S-perf-{args.n}"
    rng = random.Random(12613)
    server.SPK_STORE[sid] = {i: unit_vec(rng) for i in range(1, args.n + 1)}

    calls = {"n": 0, "first": None, "last": None}
    orig = server.diarize

    def counting(session_id):
        calls["n"] += 1
        calls["first"] = calls["first"] or time.time()
        calls["last"] = time.time()
        return orig(session_id)

    # 保留原函数，用计数包装（只在本测试进程里生效）
    server.diarize = counting

    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), server.Handler)
    t = threading.Thread(target=httpd.serve_forever, name="perf-http", daemon=True)
    t.start()
    base = f"http://127.0.0.1:{args.port}"

    for _ in range(40):
        try:
            with urllib.request.urlopen(base + "/api/ping", timeout=2) as r:
                if r.status == 200:
                    break
        except Exception:
            time.sleep(0.1)
    else:
        print("HTTP 服务没起来", file=sys.stderr)
        return 2

    lat = []
    first = None
    for i in range(args.requests):
        t0 = time.perf_counter()
        with urllib.request.urlopen(f"{base}/api/diarize?session={sid}", timeout=10) as r:
            body = json.loads(r.read().decode("utf-8"))
        ms = (time.perf_counter() - t0) * 1000.0
        lat.append(ms)
        if i == 0:
            first = body
        time.sleep(0.05)

    # 等后台聚类跑完，确认只重算一次
    deadline = time.time() + 120
    while time.time() < deadline:
        with server._DIARIZE_LOCK:
            busy = bool(server._DIARIZE_RUNNING)
        if calls["n"] and not busy:
            break
        time.sleep(0.1)

    httpd.shutdown()
    max_ms = max(lat)
    p95 = statistics.quantiles(lat, n=20)[-1] if len(lat) >= 5 else max_ms
    result = {
        "n": args.n,
        "requests": len(lat),
        "max_ms": round(max_ms, 2),
        "p95_ms": round(p95, 2),
        "median_ms": round(statistics.median(lat), 2),
        "first_response": first,
        "latencies_ms": [round(x, 2) for x in lat],
        "recompute_count": calls["n"],
        "http_port": args.port,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    ok = max_ms < 200 and calls["n"] == 1 and isinstance(first, dict) and first.get("pending") is True
    print("PASS" if ok else "FAIL")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
