#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""进程内本地语音识别：sherpa-onnx + SenseVoice-Small，离线、不联网。

为什么要它：
    以前识别走 HTTP（外网或 127.0.0.1:8790 的独立服务）。装进安装包以后，
    模型和引擎都在安装目录里，直接在 server.py 进程内调用，既不用另起服务、
    也不用握手、更不会把课堂录音发到任何地方。

设计：
- **懒加载 + 单例**：第一次 transcribe() 才建识别器（228MB 模型约 1.5s），
  之后再不用加载；服务启动不背这个开销。
- **两把锁**：sherpa-onnx 的 OfflineRecognizer 不是线程安全的，解码用
  _REC_LOCK 串行；加载用 _INIT_LOCK，避免并发首请求各建一份模型（多占 228MB）。
  音频解码/重采样在锁外做，只在 decode_stream 前后持锁。
- **只读文件状态**：status() 只查文件在不在，不加载模型，给 /api/health 用。
- **失败要分得清**：模型缺失/加载失败 → LocalASRError（server 可据此回落云端）；
  音频本身不合法 → BadAudio（回云端也没用，别把脏音频发出去）。

模型目录：<程序目录>/models/sensevoice/{model.onnx,tokens.txt}
引擎目录：<程序目录>/vendor/sherpa/sherpa_onnx（只加这一个到 sys.path）
"""
from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

BASE = Path(__file__).resolve().parent
MODEL_DIR = BASE / "models" / "sensevoice"
MODEL_PATH = MODEL_DIR / "model.onnx"
TOKENS_PATH = MODEL_DIR / "tokens.txt"
VENDOR_SHERPA = BASE / "vendor" / "sherpa"

TARGET_SR = 16000            # SenseVoice 只吃 16k
SILENCE_RMS = 1e-4           # 约 -80dBFS：纯数字静音直接返回空串，不推理
LANGS = ("auto", "zh", "en", "ja", "ko", "yue")
MODEL_NAME = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17"


class LocalASRError(RuntimeError):
    """本地识别不可用（模型缺失 / 引擎加载失败 / 推理异常）——可以回落云端"""


class BadAudio(LocalASRError):
    """音频本身不合法（不是 WAV / 编码不支持）——回落云端同样会失败，不要回落"""


# ------------------------------------------------------------------ 状态
_INIT_LOCK = threading.Lock()      # 只让一个线程去加载模型
_REC_LOCK = threading.Lock()       # 识别器非线程安全：解码串行
_STATE_LOCK = threading.Lock()
_STATE = {"state": "idle", "msg": "未加载", "loaded_ms": 0.0}
_RECOGNIZER = None


def available() -> bool:
    """模型文件在不在（不看是否已加载）"""
    return MODEL_PATH.is_file() and TOKENS_PATH.is_file()


def status() -> dict:
    """给 /api/health、/api/config 用：{'ok','state','msg'}，不加载模型"""
    with _STATE_LOCK:
        state = _STATE["state"]
        loaded_ms = _STATE["loaded_ms"]
    if state == "ready":
        return {"ok": True, "state": "ready",
                "msg": f"本地模型就绪（加载 {loaded_ms:.1f}s）"}
    if not available():
        return {"ok": False, "state": "missing",
                "msg": f"本地模型缺失：{MODEL_PATH}"}
    if state == "error":
        with _STATE_LOCK:
            msg = _STATE["msg"]
        return {"ok": False, "state": "error", "msg": f"本地模型加载失败：{msg}"}
    if state == "loading":
        return {"ok": True, "state": "loading", "msg": "本地模型加载中…"}
    return {"ok": True, "state": "idle",
            "msg": "本地模型未加载（首次识别时自动加载，约 1~2 秒）"}


def _set_state(state: str, msg: str = "", loaded_ms: float | None = None) -> None:
    with _STATE_LOCK:
        _STATE["state"] = state
        if msg:
            _STATE["msg"] = msg
        if loaded_ms is not None:
            _STATE["loaded_ms"] = loaded_ms


# ------------------------------------------------------------------ 引擎
def _import_sherpa():
    """把 vendor/sherpa 放进 sys.path 后导入 sherpa_onnx"""
    if not available():
        raise LocalASRError(
            f"本地模型缺失：{MODEL_PATH}。把 {MODEL_NAME} 放回 models/sensevoice/，"
            "或在「设置 → 识别方式」里切到云端接口。"
        )
    path = str(VENDOR_SHERPA)
    if path not in sys.path:
        sys.path.insert(0, path)
    try:
        import sherpa_onnx  # noqa: WPS433
    except Exception as exc:  # ImportError / DLL 缺失 / 架构不匹配
        raise LocalASRError(f"语音引擎加载失败（vendor/sherpa）：{exc}") from exc
    return sherpa_onnx


def recognizer():
    """懒加载单例。失败会把错误缓存进状态，下次请求再试一次（用户可能刚补上文件）"""
    global _RECOGNIZER
    if _RECOGNIZER is not None:
        return _RECOGNIZER
    with _INIT_LOCK:
        if _RECOGNIZER is not None:          # 双检：等锁期间别人已经建好
            return _RECOGNIZER
        _set_state("loading")
        t0 = time.time()
        try:
            sherpa_onnx = _import_sherpa()
            rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(MODEL_PATH),
                tokens=str(TOKENS_PATH),
                num_threads=4,               # 课堂 15 秒片段实测 0.22~0.27s
                use_itn=True,                # 数字/标点归一化
                language="auto",             # SenseVoice 自动判定中/英/日/韩/粤
                debug=False,
                provider="cpu",
            )
        except LocalASRError:
            _set_state("error", "引擎导入失败")
            raise
        except Exception as exc:
            _set_state("error", str(exc))
            raise LocalASRError(f"模型加载失败：{exc}") from exc
        cost = time.time() - t0
        _RECOGNIZER = rec
        _set_state("ready", "", cost)
        return rec


# ------------------------------------------------------------------ 音频
def _parse_wav(data: bytes):
    """解析 RIFF/WAVE，返回 (float32 单声道样本, 采样率)。

    手写解析而不是只用 wave 模块：要认 IEEE float / WAVE_FORMAT_EXTENSIBLE，
    这类文件 wave 模块会报 unknown format。
    """
    import numpy as np

    if len(data) < 12 or data[0:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise BadAudio("不是合法的 WAV 文件")
    pos, fmt, raw = 12, None, None
    while pos + 8 <= len(data):
        cid = data[pos:pos + 4]
        csize = int.from_bytes(data[pos + 4:pos + 8], "little")
        body = data[pos + 8:pos + 8 + csize]
        if cid == b"fmt " and len(body) >= 16:
            audio_format = int.from_bytes(body[0:2], "little")
            channels = int.from_bytes(body[2:4], "little")
            sample_rate = int.from_bytes(body[4:8], "little")
            bits = int.from_bytes(body[14:16], "little")
            if audio_format == 0xFFFE and len(body) >= 26:      # EXTENSIBLE
                audio_format = int.from_bytes(body[24:26], "little")
            fmt = (audio_format, channels, sample_rate, bits)
        elif cid == b"data":
            raw = body
            if fmt is not None:
                break
        pos += 8 + csize + (csize & 1)                          # 块按偶数字节对齐

    if fmt is None or raw is None:
        raise BadAudio("WAV 缺少 fmt 或 data 块")
    audio_format, channels, sample_rate, bits = fmt
    if channels < 1 or sample_rate < 1:
        raise BadAudio(f"WAV 参数异常: channels={channels} rate={sample_rate}")

    if audio_format == 1 and bits == 16:
        x = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    elif audio_format == 1 and bits == 8:
        x = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    elif audio_format == 1 and bits == 24:
        b = np.frombuffer(raw, dtype=np.uint8)
        b = b[: (len(b) // 3) * 3].reshape(-1, 3).astype(np.int32)
        v = b[:, 0] | (b[:, 1] << 8) | (b[:, 2] << 16)
        v = np.where(v >= 0x800000, v - 0x1000000, v)
        x = v.astype(np.float32) / 8388608.0
    elif audio_format == 1 and bits == 32:
        x = np.frombuffer(raw, dtype="<i4").astype(np.float32) / 2147483648.0
    elif audio_format == 3 and bits == 32:
        x = np.frombuffer(raw, dtype="<f4").astype(np.float32)
    elif audio_format == 3 and bits == 64:
        x = np.frombuffer(raw, dtype="<f8").astype(np.float32)
    else:
        raise BadAudio(f"暂不支持的 WAV 编码: format={audio_format} bits={bits}")

    if channels > 1:
        usable = (len(x) // channels) * channels
        x = x[:usable].reshape(-1, channels).mean(axis=1)
    return x, sample_rate


def _resample(x, sr: int, target: int = TARGET_SR):
    """线性插值重采样到 16k（课堂音频 16k/44.1k/48k 都能吃）"""
    import numpy as np

    if sr == target or x.size == 0:
        return x
    n_out = int(round(len(x) * target / sr))
    if n_out <= 0:
        return np.zeros(0, dtype=np.float32)
    xp = np.arange(len(x), dtype=np.float64) / float(sr)
    fp = x.astype(np.float64)
    return np.interp(np.arange(n_out, dtype=np.float64) / float(target), xp, fp).astype(np.float32)


# ------------------------------------------------------------------ 对外
def transcribe(wav_bytes: bytes, lang: str | None = None) -> str:
    """WAV 字节 → 文本。懒加载单例 + 串行解码。

    lang 只用于记录：SenseVoice 建实例时定语种，强制语种要多占 228MB 内存，
    实测输出与「自动」完全一致，所以默认一律用 auto（和独立 ASR 服务一致）。
    """
    if not wav_bytes:
        raise BadAudio("空音频")
    samples, sr = _parse_wav(wav_bytes)
    samples = _resample(samples, sr)
    if samples.size == 0:
        return ""

    import numpy as np

    rms = float(np.sqrt(np.mean(np.square(samples))))
    if rms < SILENCE_RMS:                 # 纯静音：不推理，直接空串
        return ""

    rec = recognizer()                    # 加载在锁外等，锁内只解码
    try:
        with _REC_LOCK:
            stream = rec.create_stream()
            stream.accept_waveform(TARGET_SR, samples)
            rec.decode_stream(stream)
            res = stream.result
    except Exception as exc:
        raise LocalASRError(f"本地推理失败：{exc}") from exc
    return (getattr(res, "text", "") or "").strip()
