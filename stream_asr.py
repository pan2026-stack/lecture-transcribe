#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""本地流式识别（选项②）：sherpa-onnx StreamingRecognizer + 双语 zipformer。

为什么单独一条链路：
    SenseVoice 是「离线整段识别」，必须等 15 秒切片切完才有字；流式模型
    边收边解，录音时能立刻出实时字幕。正式稿仍然走 15 秒切片（local_asr.py），
    两条链路互不依赖：流式断了/没装，稿子照存。

模型不进安装包（约 340MB），首次使用时从 hf-mirror 下载到：
    <程序目录>/models/streaming-zipformer/
        encoder-epoch-99-avg-1.onnx   330,083,505 B
        decoder-epoch-99-avg-1.onnx    13,876,452 B
        joiner-epoch-99-avg-1.onnx     12,833,618 B
        tokens.txt                         56,317 B
来源（常量见下方 HF_MIRROR / REPO / MODEL_URL_BASE）：
    https://hf-mirror.com/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/<file>

下载支持断点续传：先写 <file>.part，下次带 Range 接着下；只有大小核对通过
才改名成正式文件。测试钩子（只在启动进程的环境变量里生效）：
    LT_STREAM_MODEL_URL    覆盖下载地址前缀（形如 http://127.0.0.1:8896/model）
    LT_STREAM_MODEL_TOTAL  覆盖状态里的 total 字节数（小文件模拟用）
    LT_STREAM_MODEL_SIZES  覆盖四个文件的期望字节数（逗号分隔，小文件模拟用）
"""
from __future__ import annotations

import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parent
MODEL_DIR = BASE / "models" / "streaming-zipformer"
VENDOR_SHERPA = BASE / "vendor" / "sherpa"

# 文件名 → 期望字节数（fp32；int8 准确率不够，产品固定用 fp32）
FILES = (
    ("encoder-epoch-99-avg-1.onnx", 330083505),
    ("decoder-epoch-99-avg-1.onnx", 13876452),
    ("joiner-epoch-99-avg-1.onnx", 12833618),
    ("tokens.txt", 56317),
)
# 测试钩子：小文件模拟下载时替换期望大小（逗号分隔，顺序同上）
if os.environ.get("LT_STREAM_MODEL_SIZES"):
    _vals = [int(x) for x in os.environ["LT_STREAM_MODEL_SIZES"].split(",")]
    if len(_vals) == len(FILES):
        FILES = tuple((name, _vals[i]) for i, (name, _) in enumerate(FILES))
MODEL_BYTES = sum(size for _, size in FILES)          # 356,849,892 B ≈ 340 MiB
TOTAL = int(os.environ.get("LT_STREAM_MODEL_TOTAL") or MODEL_BYTES)

HF_MIRROR = "https://hf-mirror.com"
REPO = "csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20"
MODEL_URL_BASE = (
    os.environ.get("LT_STREAM_MODEL_URL")
    or f"{HF_MIRROR}/{REPO}/resolve/main"
).rstrip("/")

UA = "lecture-transcribe/stream-asr (+local)"
READ_CHUNK = 64 * 1024

# 识别器是懒加载单例：加载约 2~3 秒、内存约 430MB，服务启动不背这个开销。
INIT_LOCK = threading.Lock()
REC_LOCK = threading.Lock()          # sherpa OnlineRecognizer 非线程安全：解码串行
_REC = None
_LOAD_MS = 0.0

# 下载状态：进度实时从磁盘算（4 个文件），这里只存「在不在下 / 错误」。
# 用 RLock：start_download() 持锁时可能直接返回 model_status()，普通 Lock 会自锁死。
_DL_LOCK = threading.RLock()
_DL = {"downloading": False, "error": "", "started_at": 0.0}
_DL_THREAD = None


class StreamASRError(RuntimeError):
    """本地流式识别不可用（模型缺失 / 加载失败 / 推理异常）"""


class StreamModelMissing(StreamASRError):
    """模型文件还没下载"""


# ------------------------------------------------------------------ 状态
def _file_done(name: str) -> int:
    """单个文件已下载的字节：正式文件优先，否则算 .part 的进度。"""
    final = MODEL_DIR / name
    if final.is_file():
        return final.stat().st_size
    part = MODEL_DIR / (name + ".part")
    if part.is_file():
        return part.stat().st_size
    return 0


def _downloaded() -> int:
    return sum(_file_done(name) for name, _ in FILES)


def available() -> bool:
    """四个文件都在且非空（不看是否已加载）"""
    try:
        return all((MODEL_DIR / name).is_file() and (MODEL_DIR / name).stat().st_size > 0
                   for name, _ in FILES)
    except OSError:
        return False


def model_status() -> dict:
    """GET /api/asr-model/status 的返回体（字段固定五个，前端直接读）。"""
    with _DL_LOCK:
        downloading = bool(_DL["downloading"])
        error = str(_DL["error"] or "")
    return {
        "installed": available(),
        "downloading": downloading,
        "downloaded": _downloaded(),
        "total": TOTAL,
        "error": error,
    }


# ------------------------------------------------------------------ 下载
def _human_error(exc: BaseException) -> str:
    name = type(exc).__name__
    if isinstance(exc, urllib.error.HTTPError):
        if exc.code == 404:
            return "模型源返回 404（文件不存在），检查下载地址或换网络再试"
        if exc.code == 416:
            return "服务器不接受断点续传，已下载部分会重新开始"
        return f"模型源返回 HTTP {exc.code}"
    if isinstance(exc, urllib.error.URLError):
        reason = exc.reason
        text = str(reason)
        low = text.lower()
        if "getaddrinfo" in low or "name or service" in low:
            return "hf-mirror 域名解析失败：检查 DNS / 代理后重试"
        if "timed out" in low or "timeout" in low:
            return "连接 hf-mirror 超时：检查网络 / 代理后重试"
        if "certificate" in low or "ssl" in low:
            return f"TLS 握手失败：{text[:100]}"
        return f"连不上模型源：{text[:120]}"
    if isinstance(exc, TimeoutError) or name == "timeout":
        return "下载超时：网络不稳，重试会从断点继续"
    text = str(exc)
    if any("\u4e00" <= ch <= "\u9fff" for ch in text):
        return text                     # 自己抛的中文错误直接给用户看，别加类名前缀
    return f"{name}: {text[:160]}"


def _download_one(name: str, expected: int) -> None:
    final = MODEL_DIR / name
    if final.is_file() and final.stat().st_size > 0:
        return
    part = MODEL_DIR / (name + ".part")
    pos = part.stat().st_size if part.is_file() else 0
    if expected and pos >= expected:
        # .part 已经够了但没改名：核对大小后直接收尾
        if pos == expected:
            os.replace(part, final)
            return
        part.unlink(missing_ok=True)
        pos = 0

    url = f"{MODEL_URL_BASE}/{name}"
    headers = {"User-Agent": UA}
    if pos:
        headers["Range"] = f"bytes={pos}-"
    req = urllib.request.Request(url, headers=headers)
    try:
        resp = urllib.request.urlopen(req, timeout=30)
    except urllib.error.HTTPError as exc:
        if exc.code == 416 and pos == expected:      # 已经下完，只是还没改名
            os.replace(part, final)
            return
        raise
    with resp:
        status = getattr(resp, "status", None) or resp.getcode()
        if pos and status != 206:
            # 服务端没按 Range 回 206：只能从头来，不能把整文件追加到旧 part 后面
            pos = 0
            mode = "wb"
        elif pos:
            mode = "ab"
        else:
            mode = "wb"
        with open(part, mode) as fh:
            # read1：有多少拿多少，进度条才会平滑涨；read(n) 会一直等到凑够 n 字节
            reader = getattr(resp, "read1", resp.read)
            while True:
                chunk = reader(READ_CHUNK)
                if not chunk:
                    break
                fh.write(chunk)

    size = part.stat().st_size
    if expected:
        if size > expected:
            part.unlink(missing_ok=True)
            raise RuntimeError(f"{name} 下载字节数异常（{size} > {expected}），已清理，请重试")
        if size != expected:
            raise RuntimeError(
                f"{name} 下载不完整（{size}/{expected} 字节），重试会从断点继续")
    os.replace(part, final)


def _worker() -> None:
    try:
        MODEL_DIR.mkdir(parents=True, exist_ok=True)
        for name, expected in FILES:
            _download_one(name, expected)
        if not available():
            raise RuntimeError("下载流程结束，但模型文件仍不完整")
    except Exception as exc:                 # noqa: BLE001
        msg = _human_error(exc)
        with _DL_LOCK:
            _DL["downloading"] = False
            _DL["error"] = msg
        return
    with _DL_LOCK:
        _DL["downloading"] = False
        _DL["error"] = ""


def start_download() -> dict:
    """启动后台下载（幂等）：已在下载/已安装就直接回当前状态。"""
    global _DL_THREAD
    with _DL_LOCK:
        if _DL["downloading"] or available():
            return model_status()
        _DL["downloading"] = True
        _DL["error"] = ""
        _DL["started_at"] = time.time()
        _DL_THREAD = threading.Thread(target=_worker, name="stream-model-dl", daemon=True)
        _DL_THREAD.start()
    return model_status()


# ------------------------------------------------------------------ 识别器
def recognizer():
    """懒加载单例；失败不缓存坏实例，下次请求会再试一次。"""
    global _REC, _LOAD_MS
    if _REC is not None:
        return _REC
    with INIT_LOCK:
        if _REC is not None:
            return _REC
        if not available():
            raise StreamModelMissing(
                f"本地流式模型还没下载（{MODEL_DIR}）。"
                "请在「设置 → 识别方式 → 本地·流式」点「下载模型（约 340MB）」。"
            )
        vendor = str(VENDOR_SHERPA)
        if vendor not in sys.path:
            sys.path.insert(0, vendor)
        try:
            import sherpa_onnx             # noqa: WPS433
        except Exception as exc:           # noqa: BLE001
            raise StreamASRError(f"语音引擎加载失败（vendor/sherpa）：{exc}") from exc

        t0 = time.time()
        try:
            rec = sherpa_onnx.OnlineRecognizer.from_transducer(
                tokens=str(MODEL_DIR / "tokens.txt"),
                encoder=str(MODEL_DIR / "encoder-epoch-99-avg-1.onnx"),
                decoder=str(MODEL_DIR / "decoder-epoch-99-avg-1.onnx"),
                joiner=str(MODEL_DIR / "joiner-epoch-99-avg-1.onnx"),
                # 实测 2 线程最快、约 2.5 核；4 线程反而更慢还吃满 CPU
                num_threads=2,
                sample_rate=16000,
                feature_dim=80,
                decoding_method="greedy_search",
                enable_endpoint_detection=True,
                rule1_min_trailing_silence=2.4,   # 开头一直没字：2.4s 静音就翻篇
                rule2_min_trailing_silence=1.0,   # 说了字之后：1s 停顿算一句
                rule3_min_utterance_length=20.0,  # 连续不停超过 20s 强制断句
                provider="cpu",
            )
        except Exception as exc:           # noqa: BLE001
            raise StreamASRError(str(exc)) from exc     # 外层会加「本地流式模型加载失败」前缀
        _LOAD_MS = (time.time() - t0) * 1000
        _REC = rec
        return rec


def load_ms() -> float:
    return _LOAD_MS
