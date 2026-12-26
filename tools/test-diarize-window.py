"""10 分钟节流验证：每 7 秒来一段，统计后台重算次数。

用法：
    python tools/test-diarize-window.py <副本目录> [--port 8896] [--minutes 10]

说明：本测试把 server.diarize 换成「睡 0.3 秒的假聚类」，只验证
「缓存窗口 + 单飞 + 后台线程」的调度行为，不重复烧真实聚类 CPU；
真实聚类的请求延迟由 test-diarize-perf.py 覆盖。
结果会写 JSON，并把每次重算的时间点打出来，便于核对间隔 >= 30s。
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
    spec = importlib.util.spec_from_file_location("lt_server_window", lab / "server.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["lt_server_window"] = mod
    spec.loader.exec_module(mod)
    return mod


def unit_vec(rng: random.Random) -> list[float]:
    v = [rng.uniform(-1.0, 1.0) for _ in range(192)]
    norm = sum(x * x for x in v) ** 0.5 or 1.0
    return [x / norm for x in v]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("lab")
    ap.add_argument("--port", type=int, default=8896)
    ap.add_argument("--minutes", type=float, default=10.0)
    args = ap.parse_args()

    lab = Path(args.lab).resolve()
    server = load_server(lab)
    server.ALLOW_REMOTE = False

    sid = "S-window-700"
    rng = random.Random(12613)
    server.SPK_STORE[sid] = {i: unit_vec(rng) for i in range(1, 681)}

    computes = []
    lock = threading.Lock()

    def fake_diarize(session_id):
        with lock:
            computes.append(round(time.time(), 2))
        time.sleep(0.3)
        return {"labels": {"1": 1}, "count": 1}

    server.diarize = fake_diarize

    httpd = ThreadingHTTPServer(("127.0.0.1", args.port), server.Handler)
    threading.Thread(target=httpd.serve_forever, name="window-http", daemon=True).start()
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

    stop = threading.Event()
    start = time.time()

    def add_segment():
        i = 681
        while not stop.is_set():
            time.sleep(7.0)
            if stop.is_set():
                break
            with server.SPK_LOCK:
                server.SPK_STORE[sid][i] = unit_vec(rng)
            i += 1

    threading.Thread(target=add_segment, name="window-add", daemon=True).start()

    lat = []
    end = start + args.minutes * 60
    while time.time() < end:
        t0 = time.perf_counter()
        try:
            with urllib.request.urlopen(f"{base}/api/diarize?session={sid}", timeout=20) as r:
                r.read()
            lat.append((time.perf_counter() - t0) * 1000.0)
        except Exception as exc:
            print("请求失败：", exc, file=sys.stderr)
        time.sleep(2.0)
    stop.set()

    # 等最后一次假聚类收尾
    time.sleep(1.0)
    httpd.shutdown()

    gaps = [round(b - a, 1) for a, b in zip(computes, computes[1:])]
    result = {
        "minutes": args.minutes,
        "vectors_start": 680,
        "vectors_end": 680 + len(range(681, 681 + int(args.minutes * 60 / 7))) ,
        "requests": len(lat),
        "max_ms": round(max(lat), 2) if lat else None,
        "p95_ms": round(statistics.quantiles(lat, n=20)[-1], 2) if len(lat) >= 20 else None,
        "recompute_count": len(computes),
        "recompute_at_relative": [round(c - start, 1) for c in computes],
        "gaps_s": gaps,
        "min_gap_s": min(gaps) if gaps else None,
        "port": args.port,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    allowed = max(1, int(args.minutes * 60 / 30) + 1)
    ok = len(computes) <= allowed and (min(gaps) >= 30 if gaps else True) and result["max_ms"] < 200
    print(f"允许最多 {allowed} 次重算；实际 {len(computes)} 次 → " + ("PASS" if ok else "FAIL"))
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
