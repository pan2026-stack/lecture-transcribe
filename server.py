#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""课堂实时转写 —— 本地服务端（纯标准库，无需 pip 安装任何东西）

职责：
  1. 托管静态页面（麦克风采集 + 实时字幕 UI）
  2. 识别音频片段：默认进程内本地模型（安装包内置 sherpa-onnx + SenseVoice，
     离线、不出网）；「设置 → 识别方式」切到云端时才走 OpenAI 兼容接口，
     API Key 只留在本机
  3. 把转写结果落盘为 markdown，方便随后让 AI 整理成课堂笔记

启动：python server.py [--port 8787]
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import faulthandler
import glob
import hashlib
import json
import os
import queue
import re
import shutil
import ssl
import struct
import subprocess
import sys
import logging
import socket
import atexit
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from export import ANNOTATION_BLOCK_RE, annotation_text

# 打包成 exe 后：静态文件在临时解包目录，配置和会话要留在 exe 旁边
if getattr(sys, "frozen", False):
    BASE = Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))   # 只读资源
    DATA = Path(sys.executable).resolve().parent                          # 可写数据
else:
    BASE = Path(__file__).resolve().parent
    DATA = BASE
LOGS = BASE / "logs"
LOG = logging.getLogger("lecture")

# 本地识别引擎（安装包内置）：模型 + sherpa-onnx 都在 BASE 下面，进程内直接调用，
# 不走 HTTP、不联网。导入失败（老版本目录里没有这些文件）时退回云端，别让服务起不来。
try:
    import local_asr
except Exception as _local_asr_exc:      # noqa: BLE001
    local_asr = None
    print(f"[warn] 本地识别引擎不可用：{_local_asr_exc}", file=sys.stderr)

# 本地流式识别（选项②）：实时字幕用，模型按需下载；缺文件只影响实时字幕，
# 不影响 15 秒切片的正式稿。导入失败时 /api/asr-model/* 会明确报错。
try:
    import stream_asr
except Exception as _stream_asr_exc:     # noqa: BLE001
    stream_asr = None
    print(f"[warn] 本地流式识别模块不可用：{_stream_asr_exc}", file=sys.stderr)

# 进程被强杀时不会有任何 Python 异常；开 faulthandler 至少能留下原生崩溃栈。
# 启动/退出也各记一行，方便判断“服务是死了还是被谁关了”。
try:
    _CRASH_LOG = open(LOGS / "crash.log", "a", encoding="utf-8", buffering=1)
    faulthandler.enable(file=_CRASH_LOG, all_threads=True)
except OSError:
    _CRASH_LOG = None


def _log_life(event: str) -> None:
    if _CRASH_LOG is None:
        return
    try:
        _CRASH_LOG.write(f"[{time.strftime('%Y-%m-%d %H:%M:%S')}] {event} pid={os.getpid()}\n")
        _CRASH_LOG.flush()
    except OSError:
        pass


atexit.register(lambda: _log_life("进程正常退出"))

# 程序所在目录不一定可写：装进 C:\Program Files、放在只读共享盘、或者直接在
# 压缩包里运行，都会让 config.json 写不进去，用户看到的就是「KEY 存不住」。
# 启动时真写一个临时文件探测；不可写就整体落到用户目录，并把实际路径通过
# /api/config 的 data_dir / data_writable / data_fallback 告诉前端。
PROGRAM_DATA = DATA
FALLBACK_DATA = Path(
    os.environ.get("LOCALAPPDATA") or (Path.home() / "AppData" / "Local")
) / "LectureTranscribe" / "data"


def _writable(path: Path) -> bool:
    """真写一个临时文件试一下；os.access 在 Windows 上并不可靠"""
    probe = None
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / f".write-probe-{os.getpid()}-{uuid.uuid4().hex[:8]}"
        probe.write_text("ok", encoding="utf-8")
        return True
    except OSError:
        return False
    finally:
        if probe is not None:
            try:
                probe.unlink()
            except OSError:
                pass


DATA_FALLBACK_ACTIVE = False
DATA_FALLBACK_REASON = ""
if not _writable(DATA):
    if _writable(FALLBACK_DATA):
        DATA_FALLBACK_ACTIVE = True
        DATA_FALLBACK_REASON = f"程序目录没有写权限：{DATA}"
        print(f"[data] 程序目录不可写，数据改存：{FALLBACK_DATA}", file=sys.stderr, flush=True)
        DATA = FALLBACK_DATA
    else:
        DATA_FALLBACK_REASON = f"程序目录和备用目录都写不进去：{DATA} / {FALLBACK_DATA}"

CONFIG_PATH = DATA / "config.json"
SESSIONS = DATA / "sessions"
AUDIO_DIR = SESSIONS / "_audio"

# 构建戳：改完文件重启服务，页脚会显示时间，用来判断页面是不是最新的
def _read_version() -> str:
    """版本号只维护 VERSION 一个文件"""
    head = BASE / "VERSION"
    try:
        if head.is_file():
            # utf-8-sig：VERSION 文件带 BOM 时别把 \ufeff 显示到页脚
            return head.read_text(encoding="utf-8-sig").strip() or "0.0.0"
    except OSError:
        pass
    return "0.0.0"


APP_VERSION = _read_version()

def build_stamp() -> str:
    """页脚显示的构建时间：跟着文件改动实时变，用来判断页面是不是最新的"""
    files = [BASE / "app.js", BASE / "style.css", BASE / "index.html"]
    exists = [f.stat().st_mtime for f in files if f.exists()]
    return time.strftime("%m-%d %H:%M:%S", time.localtime(max(exists) if exists else time.time()))

DEFAULT_CONFIG = {
    # 语音识别：local = 进程内本地模型（安装包内置，离线）；cloud = OpenAI 兼容接口。
    # 留空 = 自动：本地模型在就用本地，没有就用云端（老配置升级后行为不变）
    "asr_mode": "",
    # 语音识别（OpenAI 兼容 /audio/transcriptions，仅 cloud 模式使用）
    "base_url": "https://api.siliconflow.cn/v1",
    "model": "XingChenAGI/XingChenASR-V3.2-Ultra",
    "api_key": "",
    "language": "zh",
    "segment_seconds": 15,
    "keep_audio": False,   # 补识别片段确认写入转写稿后才清理
    # 声纹标注默认关闭：长课聚类会把 CPU 吃满、标签还会停在旧结果；开关留着
    "diarize": False,
    "prompt": "以下是大学课堂的中文讲解，可能中英夹杂，保留专业术语、公式和符号。",
    "request_timeout": 90,
    # 笔记生成（DeepSeek /chat/completions）
    "notes_base_url": "https://api.deepseek.com",
    "notes_model": "deepseek-flash",
    "notes_api_key": "",
    "notes_timeout": 300,
    # 落盘位置：Obsidian 收件箱（留空则存到本目录 sessions/）
    "obsidian_inbox": "",
    # 重新生成时，把知识库里同名旧文件归档到 99-归档（不直接删）
    "archive_old_notes": True,
    # 课堂截图存哪：相对知识库根目录的文件夹名（留空则存 sessions/shots/）
    "shot_dir": "attachments",
    # 截图在笔记里怎么引用：wiki 用 ![[文件名]]，md 用 ![](attachments/文件名)
    "shot_link_style": "wiki",
    # 出网方式：auto = 先直连，DNS/连接失败自动改走系统代理（推荐）
    #           direct = 只直连；system = 只走系统代理；也可直接写代理地址
    "api_proxy": "auto",
    # 延伸阅读最多给几条；4 是「一屏扫完」的经验值，可改
    "reading_list_max": 4,
    # 有道云实时同传（识别方式 = youdao）：只负责录音时的实时字幕草稿，
    # 正式转写稿仍由上面的 15 秒切片管线（本地 SenseVoice）生成，两边互不依赖。
    "yd_appkey": "",
    "yd_secret": "",
    # 只控制实时字幕显示：true = 原文+译文；false = 仅原文。
    # 服务端始终订阅 /stream-si（识别+翻译），切换显示不用重连、不用重录。
    "yd_translate": True,
    "yd_model": "fast",     # fast = multi-lang-stream-fast-v1；accurate = multi-lang-stream-v1
    # 本地·流式实时字幕的 DeepSeek 纠错（只影响实时字幕显示，正式稿/记录不变）
    "live_fix": False,
}


# ---------------------------------------------------------------- 识别方式
# local  = 进程内本地模型（不联网、不读 api_key），15 秒切片后逐段识别
# cloud  = 老路子，POST 到 base_url
# youdao = 有道云实时同传，只出录音时的实时字幕（草稿）；正式稿仍走本地 15 秒管线
# stream = 本地流式实时字幕（选项②）：录音时走 /api/asr-stream?mode=local，
#          正式稿仍然走本地 15 秒切片（和 youdao 同一条正式稿链路）
ASR_MODES = ("local", "cloud", "youdao", "stream")
LOCAL_PIPELINE_MODES = ("local", "youdao", "stream")


def _local_asr_ready() -> bool:
    """本地模型文件在不在（只查文件，不加载模型）"""
    return local_asr is not None and local_asr.available()


def _local_asr_status() -> dict:
    """给 /api/health、/api/config 用的本地模型状态：{'ok','state','msg'}"""
    if local_asr is None:
        return {"ok": False, "state": "missing", "msg": "安装目录里没有 local_asr.py"}
    try:
        return local_asr.status()
    except Exception as exc:            # noqa: BLE001
        return {"ok": False, "state": "error", "msg": f"本地识别状态读取失败：{exc}"}


def _stream_model_status() -> dict:
    """本地·流式模型状态（只查文件，不加载模型）"""
    if stream_asr is None:
        return {"installed": False, "downloading": False, "downloaded": 0,
                "total": 0, "error": "安装目录里没有 stream_asr.py"}
    try:
        return stream_asr.model_status()
    except Exception as exc:            # noqa: BLE001
        return {"installed": False, "downloading": False, "downloaded": 0,
                "total": 0, "error": f"流式模型状态读取失败：{exc}"}


def asr_mode(cfg: dict) -> str:
    """实际生效的识别方式：显式配置优先；留空 = 有本地模型就用本地。"""
    raw = str(cfg.get("asr_mode") or "").strip().lower()
    if raw in ASR_MODES:
        return raw
    return "local" if _local_asr_ready() else "cloud"


def _cloud_asr_ready(cfg: dict) -> bool:
    return bool((cfg.get("base_url") or "").strip()) and bool((cfg.get("api_key") or "").strip())


def _asr_log(msg: str) -> None:
    """识别相关日志：只写 server.log，带 asr 前缀方便 grep。"""
    _log(f"[asr] {msg}")


# ---------------------------------------------------------------- 有道云实时同传
# 用途：录音时的实时字幕（草稿）。服务端在这里和浏览器之间再转一道 WS：
#   浏览器 --PCM 3200B/帧--> /api/asr-stream --原样转发--> 有道 /stream-si（识别+翻译）
#   有道 --JSON--> 解析成统一结构 --text 帧--> 浏览器
# 正式转写稿仍然走本地 15 秒切片（transcribe），这条链路断了对稿子没有影响。
# 测试可用 LT_YD_BASE 指到本地 stub：LT_YD_BASE=ws://127.0.0.1:8899
YD_BASE = (os.environ.get("LT_YD_BASE") or "wss://openapi.youdao.com").rstrip("/")
YD_PATH_SI = "/stream-audio/stream-si"       # 识别 + 翻译（唯一链路）
# 100ms / 帧：16k × 16bit × 单声道 = 3200 字节，这是有道要求的切帧粒度
YD_FRAME_BYTES = 3200
YD_FRAME_SEC = 0.1
# asrModel 两档：fast 用得多且便宜；accurate 是标准版（同传文档里列的就是这两个）
YD_MODELS = {
    "fast": "multi-lang-stream-fast-v1",
    "accurate": "multi-lang-stream-v1",
}
YD_SILENCE = b"\x00" * YD_FRAME_BYTES
# 有道错误码 → 能直接读的中文；页面上「连接失败」的原文就来自这里，别只丢一个数字
YD_ERR_TEXT = {
    "101": "缺少必填参数",
    "108": "应用 ID 无效：appKey 填错了，或者复制时带了空格",
    "110": "未开通服务：有道智云控制台里没有开通「实时语音识别 / 同传」",
    "202": "签名错误：appSecret 不对，或这台电脑的系统时间偏差太大",
    "401": "账户欠费或额度已用完，先到有道智云控制台充值",
    "411": "请求过于频繁，被有道限流了，等一会儿再试",
    "901210": "静音超时：长时间没有声音，实时字幕已暂停",
    "1001": "音频格式不对：必须是 16k / 16bit / 单声道 PCM",
}


def _yd_err_text(code) -> str:
    """错误码 → 中文；认不出来的码也把数字带上，方便对文档。"""
    code = str(code or "").strip()
    if not code:
        return "有道返回了错误，但没有给错误码"
    return YD_ERR_TEXT.get(code) or f"有道返回错误码 {code}"


def _yd_model_name(cfg: dict) -> str:
    return YD_MODELS["accurate" if str(cfg.get("yd_model") or "") == "accurate" else "fast"]


def _yd_ready(cfg: dict) -> bool:
    """appKey + appSecret 都填了才算「配置好了」"""
    return bool((cfg.get("yd_appkey") or "").strip()) and bool((cfg.get("yd_secret") or "").strip())


def _mask_secret(value) -> str:
    """给页面看的掩码：只留后 4 位，短 key 一律显示「已设置」。"""
    v = (value or "").strip()
    if not v:
        return ""
    return f"****{v[-4:]}" if len(v) >= 8 else "已设置"


def yd_ws_url(cfg: dict) -> str:
    """始终走 /stream-si（识别+翻译）。

    yd_translate 只控制前端显不显示译文；录音中途从「仅原文」切「原文+译文」
    也能立刻看到译文，不需要重连或重录。
    """
    return YD_BASE + YD_PATH_SI + "?" + urllib.parse.urlencode(_yd_query(cfg))


def _yd_query(cfg: dict) -> dict:
    """签名：sha256(appKey + salt + curtime + appSecret)，四个参数都放 query 里。

    partialAsrRequired=true 才回半句（partial）；同传还要 resultType=event 才会
    把 asr / trans 拆成两条事件推过来（entity 模式没有 partial，也拿不到逐句增量）。
    """
    appkey = (cfg.get("yd_appkey") or "").strip()
    secret = (cfg.get("yd_secret") or "").strip()
    salt = uuid.uuid4().hex
    curtime = str(int(time.time()))
    sign = hashlib.sha256((appkey + salt + curtime + secret).encode("utf-8")).hexdigest()
    q = {"appKey": appkey, "salt": salt, "curtime": curtime, "sign": sign,
         "asrModel": _yd_model_name(cfg), "partialAsrRequired": "true"}
    # 双向互译：只给语言对，方向由上游按实际说话语言自动判（中文→英文 / 英文→中文）。
    # 不要再用 from=auto&to=zh-CHS：那样英文课会被强行译成中文，中文课拿不到英文译文。
    # 也不再按 yd_translate 切 /stream-asr：译文在整条连接里始终可用，前端只决定显不显示。
    q.update({"langPair": "zh-CHS,en", "resultType": "event"})
    return q


def _yd_parse(raw) -> dict | None:
    """有道回包 → 统一事件 {action,kind,segId,text,translation,partial,streamType,isEnd,...}

    认两种格式（实测）：
      1) 同传 resultType=event：平铺 {type:'asr'|'trans', segId, text, partial, streamType}
      2) 纯识别：{action:'recognition', result:[{segId, st:{sentence, partial, translation}}]}
    """
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8", "replace")
    try:
        obj = json.loads(raw)
    except Exception:                      # 心跳/空包/非 JSON 都当没看见
        return None
    if not isinstance(obj, dict):
        return None
    action = str(obj.get("action") or "").strip().lower()
    code = str(obj.get("errorCode") or "").strip()
    if action == "error" or (code and code not in ("0", "None")):
        # 上游的 error 字段是英文（invalid appKey），页面要能直接看懂：中文打头，原文附后
        raw_msg = str(obj.get("error") or obj.get("message") or obj.get("msg") or "").strip()
        msg = _yd_err_text(code)
        if raw_msg and raw_msg != msg:
            msg = f"{msg}（{raw_msg[:80]}）"
        return {"action": "error", "errorCode": code or "error", "msg": msg,
                "kind": "", "text": "", "translation": "", "partial": False, "isEnd": True}
    if action == "started":
        return {"action": "started", "errorCode": "0", "msg": "",
                "kind": "", "text": "", "translation": "", "partial": False, "isEnd": False}
    is_end = obj.get("isEnd") in (1, True, "1", "true", "True")

    # ---- 格式 1：resultType=event 的平铺事件（同传）----
    etype = str(obj.get("type") or "").strip().lower()
    if etype in ("asr", "trans") and not obj.get("result"):
        seg = obj.get("segId", obj.get("seg_id"))
        try:
            seg = int(seg)
        except (TypeError, ValueError):
            seg = None
        return {"action": "recognition", "errorCode": "0", "msg": "", "kind": etype,
                "segId": seg,
                "text": str(obj.get("text") or "").strip() if etype == "asr" else "",
                "translation": str(obj.get("text") or "").strip() if etype == "trans" else "",
                "partial": bool(obj.get("partial", True)),
                "streamType": str(obj.get("streamType") or "full").strip().lower(),
                "isEnd": is_end}

    # ---- 格式 2：action=recognition + result[].st（纯识别 / 老同传）----
    text, translation, partial = "", "", False
    seg = None
    items = obj.get("result")
    st = None
    if isinstance(items, list) and items and isinstance(items[0], dict):
        st = items[0].get("st")
        seg = items[0].get("segId", items[0].get("seg_id"))
    elif isinstance(items, dict):
        st = items.get("st")
        seg = items.get("segId", items.get("seg_id"))
    if isinstance(st, list):
        st = st[-1] if st else None
    if isinstance(st, dict):
        text = str(st.get("sentence") or st.get("text") or "").strip()
        tr = st.get("translation")
        if isinstance(tr, (list, tuple)):
            tr = " ".join(str(x) for x in tr if x)
        translation = str(tr or "").strip()
        if "partial" in st:
            partial = bool(st.get("partial"))
        else:                              # 老字段：st.type 1=中间结果 0=定稿
            partial = str(st.get("type", "1")) in ("1", "true", "True")
    try:
        seg = int(seg)
    except (TypeError, ValueError):
        seg = None
    return {"action": "recognition", "errorCode": "0", "msg": "", "kind": "asr",
            "segId": seg, "text": text, "translation": translation,
            "partial": partial, "streamType": "full", "isEnd": is_end}


def _yd_connect(url: str, timeout: float = 10.0):
    """连有道。websockets 是延迟导入：没装也不影响别的功能，只在用时给明确提示。"""
    try:
        from websockets.sync.client import connect as _ws_connect
    except Exception as exc:               # noqa: BLE001
        raise RuntimeError(f"缺少 websockets 库（{exc}），实时同传不可用") from None
    return _ws_connect(
        url, open_timeout=timeout, close_timeout=2,
        ping_interval=20, ping_timeout=20, max_size=None,
        # 本机直连，别让系统代理把 WS 握手搅乱（有道走的是自己的域名）
        proxy=None,
        # websockets 17 用 user_agent_header；这里显式给一个，方便上游排查
        user_agent_header="lecture-transcribe/1.0",
    )


def _yd_exc_text(exc: BaseException) -> str:
    """连接失败的原因翻成人话（超时 / 拒绝 / DNS / TLS / 握手 401）。"""
    name = type(exc).__name__
    text = str(exc) or name
    low = text.lower()
    status = getattr(getattr(exc, "response", None), "status_code", None)
    if status:
        if status in (401, 403):
            return f"有道拒绝了握手（HTTP {status}）：appKey/appSecret 或签名不对"
        return f"有道拒绝了 WebSocket 握手（HTTP {status}）"
    if name in ("TimeoutError", "Timeout") or "timed out" in low or "timeout" in low:
        return "连接有道超时：检查网络/代理（也可关掉代理再试）"
    if name == "InvalidStatus":
        return f"有道拒绝了 WebSocket 握手：{text[:90]}"
    if "nodename nor servname" in low or "getaddrinfo" in low or "name or service" in low:
        return "有道域名解析失败：检查 DNS 或代理设置"
    if "certificate" in low or "ssl" in low:
        return f"有道 TLS 握手失败：{text[:90]}"
    return f"连不上有道（{name}）：{text[:120]}"


def youdao_test(cfg: dict, timeout: float = 8.0) -> dict:
    """「测试连接」：发 0.5 秒静音，等到 started 就算通。

    「测试连接」和录音时走同一条 /stream-si（识别+翻译）链路；
    yd_translate 只影响前端显示，不再影响这里测哪条路径。
    """
    mode = "si"
    res = {"ok": False, "errorCode": "", "msg": "", "mode": mode,
           "model": _yd_model_name(cfg), "translate": True}
    if not _yd_ready(cfg):
        res["errorCode"] = "not-configured"
        res["msg"] = "还没有填有道 appKey / appSecret：先在上面填好，再点「测试连接」。"
        return res
    url = yd_ws_url(cfg)
    t0 = time.time()
    try:
        with _yd_connect(url, timeout=min(timeout, 10.0)) as ws:
            # 0.5 秒静音（5 帧）：只为把 started 顶出来，不会产生识别内容。
            # 上游可能在握手后立刻回错误并关连接（108/202），这时候发不出去很正常，别当失败。
            for _ in range(5):
                try:
                    ws.send(YD_SILENCE)
                except Exception:         # noqa: BLE001
                    break
            deadline = time.time() + timeout
            while time.time() < deadline:
                try:
                    raw = ws.recv(timeout=max(0.5, deadline - time.time()))
                except Exception as exc:  # noqa: BLE001  关连接：还没 started 就算失败
                    res.update(errorCode="closed",
                               msg=f"有道在 started 之前就关了连接（{type(exc).__name__}）")
                    return res
                obj = _yd_parse(raw)
                if not obj:
                    continue
                if obj["action"] == "started":
                    res.update(ok=True, errorCode="0", msg="连接成功",
                               ms=int((time.time() - t0) * 1000))
                    return res
                if obj["action"] == "error":
                    res.update(errorCode=obj["errorCode"], msg=obj["msg"])
                    return res
            res.update(errorCode="timeout",
                       msg="连上了，但 8 秒内没等到 started（有道没回包，换网络/关代理再试）")
    except Exception as exc:               # noqa: BLE001
        if not res.get("msg"):
            res.update(errorCode="connect", msg=_yd_exc_text(exc))
    return res


_YD_WORD_CH = re.compile(r"[A-Za-z0-9]")


def _yd_join(base: str, piece: str) -> str:
    """拼接增量：英文/数字之间补一个空格，中文直接接，标点前不补。

    上游 streamType=increment 时给的是半截单词（"hello" + "world"），
    直接加会变成 "helloworld"；中文两个片段之间反而不能插空格。
    """
    if not base:
        return piece
    if not piece:
        return base
    if piece[0].isspace() or base[-1].isspace():
        return base + piece
    if _YD_WORD_CH.match(base[-1]) and _YD_WORD_CH.match(piece[0]):
        return base + " " + piece
    return base + piece


async def _yd_pump(url: str, frame_q: "queue.Queue", end_evt: threading.Event,
                   out_q: "queue.Queue", stop_evt: threading.Event) -> None:
    """一条连接的生命周期：发音频 → 收结果 → 统一成 {type,text,translation,segId,...}。

    有道 event 模式把一句话拆成 asr / trans 两条事件、segId 由上游给：
      - streamType=full  → 这句到目前为止的完整文本（替换）
      - streamType=increment → 增量（追加，英文补空格）
    这里按 segId 聚合，等 asr 的 partial=false 就是定稿（final）；trans 只补译文，
    不会把已经定稿的行再打回 partial。合并型（result[].st 同时带 sentence 和
    translation）也走这里，译文同样并入。

    收尾：发了 {"end": "true"} 之后硬上限 4.0 秒（从结束帧真正发出去算），
    到点就关；只要这期间拿到过文字就静默关闭，从头到尾一个字都没有才报 timeout。
    关闭前补一条 isEnd=true 的 final，前端/测试都靠它判断「这轮结束了」。
    """
    import websockets

    seg_text: dict = {}          # segId → 累计原文
    seg_trans: dict = {}         # segId → 累计译文
    seg_final: dict = {}         # segId → 是否已定稿
    seg_order: list = []         # 老格式没有 segId 时按出现顺序补号
    last_seg = 0
    got_text = False
    end_sent = {"at": 0.0}       # 结束帧真正发出去的时刻，收尾 4 秒从这里算

    def push(msg_type: str, seg: int = 0, text: str = "", translation: str = "",
             error_code: str = "0", msg: str = "", is_end: bool = False) -> None:
        out_q.put({"type": msg_type, "text": text, "translation": translation,
                   "segId": seg, "errorCode": error_code, "msg": msg,
                   "isEnd": bool(is_end)})

    def emit(seg: int) -> None:
        nonlocal got_text
        text, trans = seg_text.get(seg, ""), seg_trans.get(seg, "")
        if not text and not trans:
            return
        got_text = True
        push("final" if seg_final.get(seg) else "partial", seg=seg, text=text, translation=trans)

    def apply_event(ev: dict):
        """把一条 asr/trans 事件并进对应 segId；迟到的半句被丢弃时返回 None。"""
        nonlocal last_seg
        seg = ev.get("segId")
        if seg is None:
            # 老格式没给 segId：上一句定稿了就开新号，否则沿用
            if not seg_order or seg_final.get(last_seg):
                last_seg = (max(seg_order) if seg_order else 0) + 1
                seg_order.append(last_seg)
            seg = last_seg
        else:
            if seg not in seg_order:
                seg_order.append(seg)
            last_seg = seg
        # 定稿之后迟到的 asr 半句是上游补发，绝不能把整句覆盖成半句
        if ev["kind"] == "asr" and ev["partial"] and seg_final.get(seg):
            return None
        inc = ev["streamType"] == "increment"
        text_piece = (ev.get("text") or "").strip()
        trans_piece = (ev.get("translation") or "").strip()
        if text_piece:
            seg_text[seg] = _yd_join(seg_text.get(seg, ""), text_piece) if inc else text_piece
        # 合并型（result[].st.translation）在同一包里就带译文；事件型 trans 走这里
        if trans_piece:
            seg_trans[seg] = _yd_join(seg_trans.get(seg, ""), trans_piece) if inc else trans_piece
        # 只有 asr 的 partial=false 才能定稿；定稿后不再回退（trans 可能晚一点到）
        if ev["kind"] == "asr" and not ev["partial"]:
            seg_final[seg] = True
        return seg

    async def sender(ws) -> None:
        while True:
            try:
                item = frame_q.get_nowait()
            except queue.Empty:
                if end_evt.is_set() and frame_q.empty():
                    # 收尾帧：有道看到 {"end": "true"} 才会吐最后一段
                    await ws.send('{"end": "true"}')
                    end_sent["at"] = time.time()
                    return
                await asyncio.sleep(0.02)
                continue
            await ws.send(item)

    try:
        async with websockets.connect(
            url, open_timeout=10, close_timeout=2,
            ping_interval=20, ping_timeout=20, max_size=None, proxy=None,
        ) as ws:
            task = asyncio.create_task(sender(ws))
            try:
                while True:
                    if stop_evt.is_set():      # 浏览器那头已经走了
                        return
                    # 收尾硬上限：从结束帧真正发出去那一刻算，满 4 秒一定关；
                    # 连续来事件也挡不住这个判断（每轮循环都查，recv 最多阻塞 0.2s）
                    sent_at = end_sent["at"]
                    if sent_at and time.time() - sent_at >= 4.0:
                        if not got_text:
                            push("error", error_code="timeout",
                                 msg="发完结束帧后 4 秒没有任何识别结果（静音或网络问题）")
                        return
                    try:
                        raw = await asyncio.wait_for(
                            ws.recv(), timeout=0.2 if sent_at else 0.5)
                    except asyncio.TimeoutError:
                        continue
                    obj = _yd_parse(raw)
                    if not obj:
                        continue
                    if obj["action"] == "started":
                        push("started", msg="已连接")
                        continue
                    if obj["action"] == "error":
                        push("error", error_code=obj["errorCode"], msg=obj["msg"],
                             is_end=True)
                        return
                    seg = apply_event(obj)
                    if seg is not None:
                        emit(seg)
                    if obj["isEnd"]:
                        return
            finally:
                # 收尾补一条 isEnd 的 final：event 模式上游根本不会给 isEnd，
                # 前端和测试都靠这条判断「这轮结束了」。
                if got_text and end_sent["at"] and not stop_evt.is_set():
                    push("final", seg=last_seg, text=seg_text.get(last_seg, ""),
                         translation=seg_trans.get(last_seg, ""), is_end=True)
                task.cancel()
    except websockets.exceptions.ConnectionClosed:
        # 正常收尾时上游先关连接，不算错误；还没收尾就断才是问题
        if not end_evt.is_set():
            push("error", error_code="closed", msg="有道那边把连接关了（实时字幕停，正式稿不受影响）",
                 is_end=True)
    except Exception as exc:               # noqa: BLE001
        push("error", error_code="connect", msg=_yd_exc_text(exc), is_end=True)
    finally:
        stop_evt.set()

NOTE_PROMPT = """你是课堂记录整理助手。下面是老师讲课的语音转写稿，来自实时识别，可能存在：口头语、重复、断句错误、同音错字、语序混乱。

请输出两部分，用下面两个分隔行隔开，顺序不能变，分隔行必须原样保留：

<<<ARTICLE>>>
（第一部分：整理后的完整讲稿）
<<<NOTES>>>
（第二部分：结构化笔记）

【第一部分 · 完整讲稿】
- 去掉「嗯、啊、那个、就是说、然后呢、对吧、这个这个」之类的语气词、口吃和无效重复。
- 老师讲到一半回头补充、前后重复说明的同一件事，要合并到一起，按逻辑顺序重排，不要保留现场的来回跳跃。
- 改成通顺的书面语，但**保留老师自己的讲法、举的例子和强调方式**，不要改写成教科书腔。
- 不添加转写稿里没有的内容；听不清或明显残缺处标注 `[不清楚]`。
- 合理分段，可用 `## 一、xxx [08:12]` 这样的小标题；方括号里的时间必须是该小节开头在转写稿里真实出现的时间（不要编造），标题文字照常写。

【第二部分 · 结构化笔记】
1. 最开头写 4 行元信息，格式固定：
   `- 主题：xxx`
   `- 主讲：xxx（听不出就写 老师）`
   `- 时长：xxx`
   `- 章节：N 段`

2. `## 摘要`：4–6 句话。必须回答四件事：
   ① 这一节在解决什么问题；② 用的是什么方法或框架；③ 得出什么结论；
   ④ 它和上一节/整门课的关系。不要写「本节介绍了……」这种空话。

3. `## 章节速览`：每行 `- [03:12] 小节标题`，时间必须是转写稿里真实出现的；
   超过一小时的用 `- [1:05:52] 标题` 这种写法。**6–12 条**，标题要具体到能被搜索
   （「论文标题的三条原则」而不是「第一部分」）。

4. 然后按知识逻辑分章节（`## 一、xxx [08:12]`），**不要按时间流水账**。
   每章 4–8 条知识点，每条写成这种卡片：
   `- **概念名**（类型）：是什么 —— 为什么重要或怎么用。`
   - 类型从「理论 / 方法 / 案例 / 对比 / 步骤 / 易错」里选一个，没有就不写括号。
   - **概念名后面要用破折号写清「是什么」，再写「怎么用」**，不要只给一句定义。
   - 老师讲了推导、公式、数字、步骤的，必须原样保留并写完成（不能只写「推导了公式」）。
   - 老师举的例子，单独写成一条 `- **例子**（案例）：xxx`。
   - 有前后因果或流程的，用 `→` 串起来：`先 A → 再 B → 得到 C`。
   - 同一概念有对比（比如 DFS vs BFS），写成一条 `- **A 与 B**（对比）：…`，把差异列清楚。

5. 定义、公式、结论、关键数字用 **加粗**。

6. `## 重点提示`：「会考 / 重点 / 注意 / 记住 / 容易错」的内容汇总在这里，每条一句话。

7. `## 待办`：作业、deadline、要读的材料，每条 `- [ ] xxx`；没有就整节省略。

8. `## 术语`：本节出现的专业词，**8–15 条**，每条 `- **词**：一句话解释`；没有就省略。

9. 结尾 `## 自测题`：6 道题，前 4 道覆盖核心概念，后 2 道是应用题
   （「给定 xxx，你会怎么选/怎么算」）。只出题，不给答案。

10. 不编造；残缺处标 `[不清楚]`。

11. 讲到关键概念时，**就在正文里那个概念后面挂一个链接**，不要另起「延伸阅读」小节：
   - 写法：`**红黑树**（[维基百科](https://zh.wikipedia.org/wiki/红黑树)）`，或紧跟在词后 `[CLRS 第 13 章](https://…)`
   - 同一个概念只在**第一次出现**处挂，后文再提不重复挂
   - 全篇最多 __MAX_READS__ 个内联链接，宁少勿多，只挂真正值得深入的概念
   - 只挂确定存在的来源：官方文档、标准/规范、维基、出版社作者页、RFC、项目主页
   - 拿不准网址的，只写《书名》· 作者，不加链接；**绝不编造 URL**
   - 链接文字要短（2–6 个字），不要出现裸网址

只输出这两部分内容，不要开场白和总结语。"""


def split_parts(text: str) -> tuple[str, str]:
    """拆出（完整讲稿, 结构化笔记）；模型没按格式输出时兜底"""
    raw = text.strip()
    # 去掉模型可能加的代码块围栏
    raw = re.sub(r"\A```[a-zA-Z]*\s*", "", raw)
    raw = re.sub(r"\s*```\Z", "", raw).strip()

    article, notes = "", raw
    if "<<<ARTICLE>>>" in raw:
        rest = raw.split("<<<ARTICLE>>>", 1)[1]
        if "<<<NOTES>>>" in rest:
            article, notes = rest.split("<<<NOTES>>>", 1)
        else:
            article, notes = rest, ""
    elif "<<<NOTES>>>" in raw:
        article, notes = raw.split("<<<NOTES>>>", 1)

    def tidy(s: str) -> str:
        s = s.strip()
        s = re.sub(r"\A```[a-zA-Z]*\s*", "", s)
        s = re.sub(r"\s*```\Z", "", s)
        # 模型偶尔会把分隔符再抄一遍，清掉残留
        s = s.replace("<<<ARTICLE>>>", "").replace("<<<NOTES>>>", "")
        return s.strip()

    return tidy(article), tidy(notes)


# ---------------------------------------------------------------- 配置

class ConfigWriteError(RuntimeError):
    """config.json 写不进去：带上可操作的提示和真实路径，别只抛一个 500"""

    def __init__(self, reason: str, hint: str):
        super().__init__(reason)
        self.reason = reason
        self.hint = hint

    def payload(self) -> dict:
        return {
            "ok": False,
            "error": f"配置没保存成功：{self.reason}",
            "hint": self.hint,
            "config_path": str(CONFIG_PATH),
            "data_dir": str(DATA),
            "data_writable": _writable(DATA),
        }


def _atomic_write_text(path: Path, text: str) -> None:
    """写入并同步独立的临时文件，再原子替换目标。"""
    tmp = path.with_name(f"{path.name}.tmp-{uuid.uuid4().hex}")
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except OSError:
            pass


def _migrate_config() -> None:
    """数据目录在「程序目录」和「用户目录」之间切换时，把旧 config.json 带过来。

    只在新位置还没有配置时做一次，免得用户重新填 KEY。
    """
    if CONFIG_PATH.exists():
        return
    candidates = [PROGRAM_DATA / "config.json", FALLBACK_DATA / "config.json"]
    candidates = [p for p in candidates if p != CONFIG_PATH and p.is_file()]
    if not candidates:
        return
    try:
        newest = max(candidates, key=lambda p: p.stat().st_mtime)
        _atomic_write_text(CONFIG_PATH, newest.read_text(encoding="utf-8-sig"))
        print(f"[data] 已把配置从 {newest.parent} 迁到 {DATA}", flush=True)
    except OSError as exc:
        print(f"[warn] 迁移旧配置失败：{exc}", file=sys.stderr)


def _config_error_reason(exc: OSError) -> str:
    detail = getattr(exc, "strerror", "") or str(exc)
    return f"{detail}（{CONFIG_PATH}）"


def _config_error_hint(exc: OSError) -> str:
    if isinstance(exc, PermissionError) and CONFIG_PATH.exists():
        return (
            "config.json 写不进去：文件可能是只读的、被杀毒软件锁住了，"
            f"或当前用户对 {DATA} 没有写权限。请右键 config.json → 属性 → 取消「只读」；"
            "还不行就把整个程序文件夹移到「桌面 / 文档 / D 盘」这类可写位置再运行。"
        )
    return (
        f"程序所在文件夹没有写权限（{DATA}），config.json 存不下来。"
        "请把整个程序文件夹移到「桌面 / 文档 / D 盘」这类可写位置再运行，"
        "不要放在 C:\\Program Files、只读共享盘，也不要直接在压缩包里运行；"
        "或者右键程序 →「以管理员身份运行」后再保存一次。"
    )


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        try:
            # utf-8-sig：记事本另存为「带 BOM 的 UTF-8」时也能读，不会因此丢 KEY
            cfg.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8-sig")))
        except Exception as exc:  # 配置坏了也要能启动
            print(f"[warn] config.json 解析失败，使用默认值: {exc}", file=sys.stderr)
    return cfg


def save_config(data: dict) -> dict:
    cfg = load_config()
    # 这些字段留空表示「不修改」：前端万一没加载完就保存，也不会把配置清空。
    # 收件箱不在此列：留空 = 清掉收件箱，笔记改回 sessions/（前端要能重置落盘位置）
    MUST_HAVE = {
        "base_url", "model", "notes_base_url", "notes_model",
    }
    for key in (
        "base_url", "model", "api_key", "language", "prompt",
        "notes_base_url", "notes_model", "notes_api_key", "obsidian_inbox",
        "yd_appkey", "yd_secret",
    ):
        if key in data and isinstance(data[key], str):
            # 从聊天窗口粘贴的 KEY 常带零宽空格/全角空格，肉眼看不出来但会让鉴权失败
            val = data[key].replace("\u200b", "").replace("\u200c", "").replace("\ufeff", "")
            val = val.replace("\u00a0", " ").strip()
            if not val and key in MUST_HAVE:
                continue
            cfg[key] = val
    if "segment_seconds" in data:
        try:
            cfg["segment_seconds"] = max(2, min(30, int(data["segment_seconds"])))
        except (TypeError, ValueError):
            pass
    if "asr_mode" in data:
        # 只认 local / cloud / youdao / stream；给 "" 或 auto 表示恢复「自动」
        _m = str(data.get("asr_mode") or "").strip().lower()
        if _m in ASR_MODES:
            cfg["asr_mode"] = _m
        elif _m in ("", "auto"):
            cfg["asr_mode"] = ""
    if "diarize" in data:
        # 显式布尔：前端没传这个字段时保持原值，不会因为保存别的配置被顺手打开
        _dz = data.get("diarize")
        cfg["diarize"] = _dz is True or str(_dz).strip().lower() in ("1", "true", "on", "yes")
    if "yd_translate" in data:
        # 只认显式传过来的值（只影响前端显示；服务端始终走 /stream-si），
        # 别的设置项保存时不会把译文开关改掉。
        _yt = data.get("yd_translate")
        cfg["yd_translate"] = _yt is True or str(_yt).strip().lower() in ("1", "true", "on", "yes")
    if "yd_model" in data:
        # 只认两档；写错的值退回 fast，不要因为拼错把实时字幕整条弄坏
        cfg["yd_model"] = "accurate" if str(data.get("yd_model") or "").strip().lower() == "accurate" else "fast"
    if "live_fix" in data:
        # 显式布尔：保存别的设置时不会把开关顺手拨回去
        _lf = data.get("live_fix")
        cfg["live_fix"] = _lf is True or str(_lf).strip().lower() in ("1", "true", "on", "yes")
    try:
        _atomic_write_text(CONFIG_PATH, json.dumps(cfg, ensure_ascii=False, indent=2))
    except OSError as exc:
        raise ConfigWriteError(_config_error_reason(exc), _config_error_hint(exc)) from exc
    return cfg


def _default_inbox() -> Path:
    """建议的默认落盘目录：文档\\课堂转写（只在用户点「打开/创建」时才建）"""
    return Path.home() / "Documents" / "课堂转写"


def _notes_target(cfg: dict) -> tuple[Path, str]:
    """笔记实际会落到哪：收件箱配了且目录存在就写收件箱，否则退回 sessions/"""
    inbox = (cfg.get("obsidian_inbox") or "").strip()
    if inbox:
        p = Path(inbox).expanduser()
        if p.is_dir():
            return p, "obsidian"
    return SESSIONS, "sessions"


def public_config(cfg: dict) -> dict:
    key = cfg.get("api_key") or ""
    nkey = cfg.get("notes_api_key") or ""
    inbox = (cfg.get("obsidian_inbox") or "").strip()
    notes_dir, notes_source = _notes_target(cfg)
    local_state = _local_asr_status()
    return {
        # ---- 识别方式：local 时下面 base_url/model/has_key 只是「切回云端时用的旧值」 ----
        "asr_mode": asr_mode(cfg),
        "asr_local": local_state,               # {'ok','state'(idle/ready/loading/missing/error),'msg'}
        # ---- 本地·流式（选项②）：实时字幕模型，需首次下载；正式稿不受影响 ----
        "asr_stream": _stream_model_status(),
        # ---- 有道云实时同传（youdao）：只回掩码，appSecret 绝不出服务端 ----
        "has_yd": _yd_ready(cfg),
        "yd_appkey_hint": _mask_secret(cfg.get("yd_appkey")),
        "yd_secret_hint": _mask_secret(cfg.get("yd_secret")),
        "yd_translate": cfg.get("yd_translate", True) is not False,
        "yd_model": "accurate" if str(cfg.get("yd_model") or "") == "accurate" else "fast",
        "live_fix": cfg.get("live_fix") is True,
        "yd_model_name": YD_MODELS["accurate" if str(cfg.get("yd_model") or "") == "accurate" else "fast"],
        "base_url": cfg["base_url"],
        "model": cfg["model"],
        "language": cfg["language"],
        "segment_seconds": cfg["segment_seconds"],
        "prompt": cfg.get("prompt", ""),
        "has_key": bool(key),
        "key_hint": f"****{key[-4:]}" if len(key) >= 8 else ("已设置" if key else ""),
        "notes_base_url": cfg.get("notes_base_url", ""),
        "notes_model": cfg.get("notes_model", ""),
        "has_notes_key": bool(nkey),
        "notes_key_hint": f"****{nkey[-4:]}" if len(nkey) >= 8 else ("已设置" if nkey else ""),
        "obsidian_inbox": inbox,
        "keep_audio": bool(cfg.get("keep_audio")),
        "diarize": bool(cfg.get("diarize")),
        "obsidian_ok": bool(inbox) and Path(inbox).expanduser().is_dir(),
        # ---- 落盘位置：前端可以直接告诉用户「文件到底在哪」 ----
        "data_dir": str(DATA),                 # 实际使用的数据目录
        "config_path": str(CONFIG_PATH),       # 配置文件的完整路径
        "data_writable": _writable(DATA),      # 现在还能不能写（现场探测）
        "data_fallback": DATA_FALLBACK_ACTIVE, # 是否已退回用户目录
        "data_fallback_reason": DATA_FALLBACK_REASON,
        "program_dir": str(PROGRAM_DATA),      # 程序/安装目录
        "sessions_dir": str(SESSIONS),         # 转写稿、讲稿、笔记的兜底目录
        "notes_dir": str(notes_dir),           # 笔记此刻实际会写进哪
        "notes_dir_source": notes_source,      # "obsidian" 或 "sessions"
        "notes_fallback_dir": str(SESSIONS),   # 收件箱没配/不存在时的落点
        "default_inbox": str(_default_inbox()),# 建议给用户填的默认收件箱
        # ---- 首次配置：识别这侧能用（有 KEY 或本地模型就绪）就不该只为了它弹向导 ----
        "setup_required": not nkey and not (key or (asr_mode(cfg) in LOCAL_PIPELINE_MODES and _local_asr_ready())),
        "version": _read_version(),   # 每次现读，改了 VERSION 不用重启
        "build": build_stamp(),
    }


def open_folder(raw_path: str = "", create: bool = False) -> dict:
    """在资源管理器里打开一个目录（前端「打开这个文件夹」按钮用）。

    raw_path 为空时打开「笔记实际落盘目录」；目录不存在且 create=True 时创建。
    """
    if raw_path:
        cleaned = raw_path.strip().strip('"').strip("'")
        path = Path(os.path.expandvars(os.path.expanduser(cleaned)))
        if not path.is_absolute():
            raise ValueError("请给绝对路径，例如 D:\\知识库\\00-收件箱")
    else:
        # 不传 path：打开「笔记此刻实际落盘」的目录（没有收件箱就是 sessions/）
        path = _notes_target(load_config())[0]
        create = True
    created = False
    if not path.is_dir():
        if not create:
            raise FileNotFoundError(str(path))
        path.mkdir(parents=True, exist_ok=True)
        created = True
    if os.name == "nt":
        os.startfile(str(path))          # noqa: S606 - 本地工具，打开资源管理器
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(path)])
    else:
        subprocess.Popen(["xdg-open", str(path)])
    return {"ok": True, "path": str(path), "created": created}


# ---------------------------------------------------------------- 转写

def _multipart(fields: dict, files: dict) -> tuple[bytes, str]:
    boundary = "----lecture" + uuid.uuid4().hex
    out = bytearray()
    for name, value in fields.items():
        if value in (None, ""):
            continue
        out += f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode()
        out += str(value).encode("utf-8") + b"\r\n"
    for name, (filename, ctype, blob) in files.items():
        out += (
            f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"; '
            f'filename="{filename}"\r\nContent-Type: {ctype}\r\n\r\n'
        ).encode()
        out += blob + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out), f"multipart/form-data; boundary={boundary}"


def _pick_text(payload) -> str:
    """兼容各家返回结构：{"text"} / {"result":{"text"}} / {"output":{"text"}} / 纯文本"""
    if isinstance(payload, str):
        return payload.strip()
    if not isinstance(payload, dict):
        return ""
    for key in ("text", "transcription", "transcript"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
    for key in ("result", "output", "data", "response"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            return val.strip()
        if isinstance(val, dict):
            got = _pick_text(val)
            if got:
                return got
        if isinstance(val, list):
            parts = [_pick_text(x) for x in val]
            merged = "".join(p for p in parts if p)
            if merged:
                return merged
    return ""


# ---------------------------------------------------------------- 声纹
# 每段音频在识别时顺带算一个说话人向量，存内存；课后统一聚类
# 默认关闭（config.diarize=false）：关闭时不算向量、不聚类、不起后台线程
SPK_STORE: dict[str, dict[int, list[float]]] = {}
SPK_LOCK = threading.Lock()


def diarize_enabled() -> bool:
    """声纹开关：每次现读 config.json，改了保存后无需重启就生效"""
    try:
        return bool(load_config().get("diarize"))
    except Exception:
        return False


def _diarize_disabled() -> dict:
    """关闭时的统一返回：不排队、不启动重算，前端看到 enabled=false 就停手"""
    return {"enabled": False, "labels": {}, "count": 0,
            "speakers": [], "assignments": {}}


def speaker_vec(wav: bytes) -> list[float]:
    """算声纹向量；环境不支持就返回空，不影响主流程"""
    try:
        import speaker as spk  # noqa: WPS433
        if not spk.MODEL.exists():
            return []
        return spk.embedding(wav)
    except Exception:
        return []


def remember_speaker(session_id: str, seq: int, wav: bytes) -> None:
    # 关闭时连 embedding 都不做：2 小时 soak 里最贵的就是这一步
    if not diarize_enabled():
        return
    if not session_id:
        return
    vec = speaker_vec(wav)
    if not vec:
        return
    with SPK_LOCK:
        SPK_STORE.setdefault(session_id, {})[int(seq)] = vec


def export_doc(md_path: str, fmt: str) -> tuple[bytes, str, str]:
    """把一篇 markdown 导出成 html / docx，返回 (内容, 文件名, MIME)"""
    if fmt.lower() == "pdf":
        raise RuntimeError("PDF 导出已下线，请用 Word 或 HTML")
    import export as ex  # noqa: WPS433

    src = Path(md_path)
    if not src.is_file():
        raise RuntimeError("找不到文件：" + src.name)
    if src.suffix.lower() != ".md":
        raise RuntimeError("只能导出 markdown")
    # 只允许导出会话目录或知识库里的文件，别把整块磁盘当读取器
    roots = [SESSIONS.resolve()]
    vault = _vault_root()
    if vault:
        roots.append(vault.resolve())
    resolved = src.resolve()
    if not any(resolved == r or resolved.is_relative_to(r) for r in roots):
        raise RuntimeError("只能导出会话目录或知识库里的文件")

    md = src.read_bytes().decode("utf-8")
    title = (re.search(r"^#\s+(.+)$", md, re.M) or [None, src.stem])[1]
    title = re.sub(r'[\\/:*?"<>|]', "-", title.strip()) or src.stem

    def _images() -> dict:
        """把 markdown 里引用到的截图读出来，交给导出模块内嵌"""
        found = {}
        for name in ex.shot_names(md):
            path = shot_file(name)
            if not path:
                continue
            ext = path.suffix.lstrip(".").lower()
            mime = {"jpg": "image/jpeg", "jpeg": "image/jpeg",
                    "png": "image/png", "webp": "image/webp", "gif": "image/gif"}.get(ext, "image/jpeg")
            try:
                found[name] = (path.read_bytes(), mime)
            except OSError:
                continue
        return found

    images = _images()

    if fmt == "html":
        html = ex.md_to_html(md, title, images)
        return html.encode("utf-8"), f"{title}.html", "text/html; charset=utf-8"

    if fmt == "docx":
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out.docx"
            ex.md_to_docx(md, title, out, images)
            return out.read_bytes(), f"{title}.docx", (
                "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
            )

    raise RuntimeError("不支持的格式：" + fmt)


def diarize(session_id: str) -> dict:
    """把这一节存下来的向量聚成说话人，返回 {seq: 编号}"""
    if not diarize_enabled():
        return _diarize_disabled()
    with SPK_LOCK:
        vecs = dict(SPK_STORE.get(session_id) or {})
    if len(vecs) < 3:
        return {"enabled": True, "labels": {}, "count": 0}
    import speaker as spk  # noqa: WPS433
    seqs = sorted(vecs)
    vec_list = [vecs[k] for k in seqs]
    # 纯 Python 聚类是几十万次点积的长 CPU 循环，会一直抢 GIL。实测 700 段时
    # /api/ping 会被拖到 300~400ms；每 256 次余弦让出 0.5ms，ping 回到 40ms 内，
    # 聚类本身只多花零点几秒。没有 _cos 的旧版 speaker.py 就原样调用。
    orig_cos = getattr(spk, "_cos", None)
    if orig_cos is None:
        labels = spk.cluster(vec_list)
    else:
        calls = 0

        def _yield_cos(a, b):
            nonlocal calls
            calls += 1
            if calls % 256 == 0:
                time.sleep(0.0005)
            return orig_cos(a, b)

        spk._cos = _yield_cos
        try:
            labels = spk.cluster(vec_list)
        finally:
            spk._cos = orig_cos
    return {"enabled": True, "labels": {str(k): n for k, n in zip(seqs, labels)},
            "count": len(set(labels))}


# ---------------------------------------------------------------- diarize 限流
# 页面原先每来一段就查一次 /api/diarize；会话长了以后每次全量聚类要几十秒，
# 请求叠请求把单核跑满、其它接口全部超时（页面误判“服务断线”）。
# 现在改成：
#   1) 请求永远只读缓存，立刻返回；没有结果时返回 pending，绝不在 handler 里聚类；
#   2) 真正的聚类只在一个后台线程里排队跑，同一会话最多排一个（单飞）；
#   3) 重算有窗口：距上次计算 < 30 秒，或新增向量 < 20 个，都直接返回缓存。
_DIARIZE_CACHE: dict[str, dict] = {}
_DIARIZE_RUNNING: set[str] = set()
_DIARIZE_GEN: dict[str, int] = {}          # 会话清空时 +1，用来丢弃迟到的旧结果
_DIARIZE_LOCK = threading.Lock()
_DIARIZE_QUEUE: "queue.Queue[str]" = queue.Queue()
_DIARIZE_WORKER = None
_DIARIZE_MIN_INTERVAL = 30.0      # 同一会话最快 30 秒重算一次
_DIARIZE_MIN_NEW = 20             # 新增向量不到 20 个也没必要重算


def _diarize_empty() -> dict:
    return {"enabled": True, "labels": {}, "count": 0}


def _diarize_worker() -> None:
    """唯一的聚类线程：排队取会话，算完再放下一个。"""
    while True:
        sid = _DIARIZE_QUEUE.get()
        try:
            # 开关在跑长课期间被关掉：已排队的会话直接丢弃，别再聚类
            if not diarize_enabled():
                continue
            with _DIARIZE_LOCK:
                gen = _DIARIZE_GEN.get(sid, 0)
            with SPK_LOCK:
                n = len(SPK_STORE.get(sid) or {})
            if n < 3:
                continue
            started = time.time()
            _log(f"[diarize] 开始重算 session={sid} n={n}")
            try:
                res = diarize(sid)
            except Exception as exc:                  # 计算失败别拖垮服务
                _log(f"[diarize] 计算失败 session={sid}：{exc}")
                with _DIARIZE_LOCK:
                    if _DIARIZE_GEN.get(sid, 0) != gen:
                        continue
                    prev = (_DIARIZE_CACHE.get(sid) or {}).get("res") or _diarize_empty()
                    _DIARIZE_CACHE[sid] = {"n": n, "at": time.time(), "res": prev}
            else:
                with _DIARIZE_LOCK:
                    if _DIARIZE_GEN.get(sid, 0) != gen:
                        continue                      # 会话已经保存/清空，别把旧结果写回去
                    _DIARIZE_CACHE[sid] = {"n": n, "at": time.time(), "res": res}
                _log(f"[diarize] 重算完成 session={sid} n={n} 用时 {time.time() - started:.1f}s")
        except Exception as exc:
            _log(f"[diarize] 后台线程异常：{exc}")
        finally:
            with _DIARIZE_LOCK:
                _DIARIZE_RUNNING.discard(sid)
            _DIARIZE_QUEUE.task_done()


def _ensure_diarize_worker() -> None:
    global _DIARIZE_WORKER
    # 关闭时不起线程：队列对象留在内存里，不占 CPU
    if not diarize_enabled():
        return
    with _DIARIZE_LOCK:
        if _DIARIZE_WORKER is not None and _DIARIZE_WORKER.is_alive():
            return
        _DIARIZE_WORKER = threading.Thread(
            target=_diarize_worker, name="diarize-worker", daemon=True)
        _DIARIZE_WORKER.start()


def clear_speakers(session_id: str) -> None:
    """会话保存/结束时把声纹和聚类结果一起丢掉，别让旧数据拖住内存。"""
    if not session_id:
        return
    with SPK_LOCK:
        SPK_STORE.pop(session_id, None)
    with _DIARIZE_LOCK:
        _DIARIZE_GEN[session_id] = _DIARIZE_GEN.get(session_id, 0) + 1
        _DIARIZE_CACHE.pop(session_id, None)


def _diarize_cached(session_id: str) -> dict:
    if not diarize_enabled():
        return _diarize_disabled()
    if not session_id:
        return _diarize_empty()
    with SPK_LOCK:
        n = len(SPK_STORE.get(session_id) or {})
    if n < 3:
        return _diarize_empty()
    now = time.time()
    with _DIARIZE_LOCK:
        entry = _DIARIZE_CACHE.get(session_id)
        # 无条件时间窗：最近 30 秒内算过，或只新增了不到 20 条向量，直接用缓存。
        # 注意是 or：只要满足任一条就不再重算，避免“每来一段就重算一次”。
        if entry and (now - entry.get("at", 0) < _DIARIZE_MIN_INTERVAL
                      or n - entry.get("n", 0) < _DIARIZE_MIN_NEW):
            return entry["res"]
        if session_id not in _DIARIZE_RUNNING:
            _DIARIZE_RUNNING.add(session_id)
            _DIARIZE_QUEUE.put(session_id)
    _ensure_diarize_worker()
    if entry:
        return entry["res"]
    return {"enabled": True, "labels": {}, "count": 0, "pending": True}


def _net_error_text(what: str, url: str, exc: Exception) -> str:
    """把网络错误翻译成人能看懂的一句话"""
    reason = getattr(exc, "reason", exc)
    if isinstance(reason, socket.gaierror):
        return (f"{what}的域名解析失败（{reason}）。通常是切换代理/VPN 后系统 DNS 变了，"
                f"重启一下本程序即可；如果一直这样，检查网络或关闭代理再试。")
    text = str(reason)
    if "UNEXPECTED_EOF" in text or "SSL" in text:
        return (f"{what}的 TLS 连接被中断（{text[:60]}）。常见于代理节点不稳定，"
                f"换节点或关掉代理后重试。")
    return f"连不上{what}（{url}）：{text[:80]}"


def transcribe(wav: bytes, language: str) -> str:
    """识别一段 WAV。本地模式在进程内跑，不走 HTTP；本地不可用才回落云端。

    返回纯文本（结构不变）。回落时往 _ASR_LAST 里留一条标记，供 /api/transcribe
    在响应里带上 fallback:cloud。
    """
    cfg = load_config()
    mode = asr_mode(cfg)
    t0 = time.time()
    # youdao 只是录音时的实时字幕；stream 也只是实时字幕；正式稿永远走本地模型
    # （B 方案），所以三种本地方案共用同一条 15 秒切片识别链路
    if mode in LOCAL_PIPELINE_MODES:
        try:
            text = local_asr.transcribe(wav, language)
        except local_asr.BadAudio as exc:
            # 音频本身不合法：发到云端也一样失败，别白传出去
            _asr_log(f"mode=local ok=False bad_audio={exc} {int((time.time()-t0)*1000)}ms")
            raise RuntimeError(f"本地识别无法处理这段音频：{exc}") from None
        except Exception as exc:          # noqa: BLE001  模型缺失 / 加载失败 / 推理异常
            reason = str(exc) or exc.__class__.__name__
            if not _cloud_asr_ready(cfg):
                _asr_log(f"mode=local ok=False fallback=none reason={reason}")
                raise RuntimeError(
                    f"本地识别不可用：{reason}\n"
                    "安装包里的 models/sensevoice 可能缺失；可在「设置 → 识别方式」"
                    "切到云端接口（需要接口地址和 KEY）。"
                ) from None
            _asr_log(f"mode=local ok=False fallback=cloud reason={reason}")
            text = _cloud_transcribe(cfg, wav, language)
            _ASR_LAST.fallback = "cloud"
            _ASR_LAST.reason = reason
            _asr_log(f"mode=cloud(fallback) ok=True chars={len(text)} "
                     f"{int((time.time()-t0)*1000)}ms")
            return text
        _ASR_LAST.fallback = ""
        _asr_log(f"mode=local ok=True chars={len(text)} {int((time.time()-t0)*1000)}ms")
        return text

    text = _cloud_transcribe(cfg, wav, language)
    _asr_log(f"mode=cloud ok=True chars={len(text)} {int((time.time()-t0)*1000)}ms")
    return text


# 最近一次识别的附加信息：按线程存，避免并发请求互相覆盖
_ASR_LAST = threading.local()


def _cloud_transcribe(cfg: dict, wav: bytes, language: str) -> str:
    """老路子：POST 到 OpenAI 兼容的 /audio/transcriptions。"""
    key = cfg.get("api_key") or ""
    if not key:
        raise RuntimeError("尚未配置 API Key：请点右上角「设置」填入后保存。")
    url = cfg["base_url"].rstrip("/") + "/audio/transcriptions"
    body, ctype = _multipart(
        {
            "model": cfg["model"],
            "language": language or cfg.get("language") or "zh",
            "response_format": "json",
            "prompt": cfg.get("prompt") or "",
        },
        {"file": ("segment.wav", "audio/wav", wav)},
    )
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": ctype,
            "Accept": "application/json",
        },
    )
    # DNS 在代理/VPN 切换的瞬间常会失败一两秒，这里给它三次机会再报错
    last_err = None
    for attempt in range(3):
        try:
            with api_request(req, timeout=int(cfg.get("request_timeout", 90))) as resp:
                raw = resp.read().decode("utf-8", errors="replace")
                ctype_resp = resp.headers.get("Content-Type", "")
            last_err = None
            break
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:500]
            raise RuntimeError(f"识别接口返回 HTTP {exc.code}：{detail}") from None
        except urllib.error.URLError as exc:
            last_err = exc
            if isinstance(getattr(exc, "reason", None), socket.gaierror) and attempt < 2:
                time.sleep(1.0)
                continue
            raise RuntimeError(_net_error_text("识别接口", url, exc)) from None
        except TimeoutError:
            raise RuntimeError("识别接口超时，网络不稳或音频片段过长。") from None
    if last_err is not None:
        raise RuntimeError(_net_error_text("识别接口", url, last_err)) from None

    if "json" in ctype_resp.lower() or raw.lstrip().startswith(("{", "[")):
        try:
            return _pick_text(json.loads(raw))
        except json.JSONDecodeError:
            pass
    return raw.strip()


TRANSLATE_PROMPTS = {
    "zh2en": (
        "你是专业的课堂口译。把下面的中文讲解翻译成自然的英文。"
        "保留技术术语、数学符号和公式，专有名词用通行译法；"
        "不要解释、不要加引号或前缀，只输出译文本身。"
    ),
    "en2zh": (
        "你是专业的课堂口译。把下面的英文讲解翻译成通顺的中文。"
        "保留技术术语、数学符号和公式，专有名词用通行译法；"
        "不要解释、不要加引号或前缀，只输出译文本身。"
    ),
}


def chat_completion(system: str, user: str, temperature: float = 0.2) -> str:
    """调 DeepSeek /chat/completions，返回正文"""
    cfg = load_config()
    key = cfg.get("notes_api_key") or ""
    if not key:
        raise RuntimeError("尚未配置 DeepSeek API Key：请在「设置 → 笔记整理」里填入。")

    url = (cfg.get("notes_base_url") or "https://api.deepseek.com").rstrip("/") + "/chat/completions"
    body = json.dumps(
        {
            "model": cfg.get("notes_model") or "deepseek-flash",
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "stream": False,
            "temperature": temperature,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with api_request(req, timeout=int(cfg.get("notes_timeout", 300))) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:300]
        raise RuntimeError(f"翻译接口返回 HTTP {exc.code}：{detail}") from None
    except urllib.error.URLError as exc:
        raise RuntimeError(f"连不上 {url}：{exc.reason}") from None
    except TimeoutError:
        raise RuntimeError("翻译超时。") from None
    except json.JSONDecodeError:
        raise RuntimeError("返回的不是合法 JSON。") from None

    try:
        return data["choices"][0]["message"]["content"].strip()
    except (KeyError, IndexError, TypeError):
        raise RuntimeError("返回结构异常。") from None


def translate_text(text: str, direction: str) -> str:
    text = (text or "").strip()
    if not text:
        return ""
    prompt = TRANSLATE_PROMPTS.get(direction)
    if not prompt:
        raise RuntimeError(f"未知翻译方向：{direction}")
    out = chat_completion(prompt, text, temperature=0.2)
    # 去掉模型偶尔加的引号
    if len(out) >= 2 and out[0] in '"“「' and out[-1] in '"”」':
        out = out[1:-1].strip()
    return out


# ---------------------------------------------------------------- 笔记生成

def _safe_name(s: str) -> str:
    return "".join(c for c in s if c not in '\\/:*?"<>|').strip()


def _unique(path: Path) -> Path:
    """知识库硬性规则：不覆盖已有笔记"""
    if not path.exists():
        return path
    for i in range(2, 100):
        cand = path.with_name(f"{path.stem}-{i}{path.suffix}")
        if not cand.exists():
            return cand
    return path.with_name(f"{path.stem}-{uuid.uuid4().hex[:6]}{path.suffix}")


def _purge_old_sessions(label: str, title: str, keep_name: str) -> None:
    """sessions 里的文件名是「时间戳-标题-label.md」，和知识库的 glob 不一样"""
    safe = _safe_name(title) or "课堂记录"
    for f in SESSIONS.glob(f"*-{glob.escape(safe[:40])}-{label}.md"):
        if f.name == keep_name:
            continue
        try:
            # Different titles can have the same sanitized or truncated filename.
            with f.open(encoding="utf-8") as fh:
                old_title = next((line.rstrip("\n") for line in fh if line.startswith("# ")), "")
            if old_title == f"# {title}":
                f.unlink()
        except (OSError, UnicodeError):
            pass


def _purge_old_notes(target_dir: Path, label: str, title: str, keep: Path | None = None) -> list[str]:
    """同一标题重新生成时，删掉旧的同名文件，只留最新一份"""
    safe = _safe_name(title) or "课堂记录"
    removed = []
    for f in sorted(target_dir.glob(f"{label}-{safe}-*.md")):
        if keep is not None and f.resolve() == keep.resolve():
            continue
        try:
            f.unlink()
            removed.append(f.name)
        except OSError:
            pass
    if removed:
        print(f"[notes] 覆盖旧文件 {len(removed)} 个：{', '.join(removed[:3])}")
    return removed


def _archive_old_notes(cfg: dict, label: str, title: str, keep: Path) -> list[str]:
    """生成新文件后，把知识库里同名旧文件挪到 99-归档/YYYY-MM，不直接删"""
    if not cfg.get("archive_old_notes", True):
        return []
    inbox = (cfg.get("obsidian_inbox") or "").strip()
    if not inbox:
        return []
    vault = Path(inbox).parent
    if not vault.is_dir():
        return []

    safe = _safe_name(title) or "课堂记录"
    pattern = f"{label}-{glob.escape(safe)}-*.md"
    archive_root = vault / "99-归档" / time.strftime("%Y-%m")
    moved = []
    for f in vault.rglob(pattern):
        if not f.is_file():
            continue
        if f.resolve() == keep.resolve():
            continue
        if "99-归档" in f.parts:
            continue
        try:
            archive_root.mkdir(parents=True, exist_ok=True)
            dest = _unique(archive_root / f.name)
            shutil.move(str(f), str(dest))
            moved.append(str(f.relative_to(vault)))
        except OSError as exc:
            print(f"[warn] 归档旧文件失败 {f}: {exc}")
    if moved:
        print(f"[notes] 归档同名旧文件 {len(moved)} 个 -> 99-归档/{time.strftime('%Y-%m')}")
    return moved


def _shot_dir() -> Path:
    """截图目录：优先放知识库，没有知识库就放 sessions/shots"""
    cfg = load_config()
    name = (cfg.get("shot_dir") or "").strip()
    vault = _vault_root()
    if vault and name:
        target = vault / name
    else:
        target = SESSIONS / "shots"
    target.mkdir(parents=True, exist_ok=True)
    return target


def save_shot(data: bytes, sec: float, title: str = "", ext: str = "jpg") -> dict:
    """把浏览器传来的一帧存成图片，文件名带时间戳"""
    if not data:
        raise ValueError("截图内容为空")
    if len(data) > 12 * 1024 * 1024:
        raise ValueError("截图太大（超过 12MB）")
    ext = (ext or "jpg").lower().lstrip(".")
    if ext not in ("jpg", "jpeg", "png", "webp"):
        ext = "jpg"
    if ext in ("jpg", "jpeg") and not data.startswith(b"\xff\xd8"):
        raise ValueError("这不像一张 JPEG 图片")
    if ext == "png" and not data.startswith(b"\x89PNG"):
        raise ValueError("这不像一张 PNG 图片")
    folder = _shot_dir()
    stamp = time.strftime("%Y-%m-%d-%H%M%S")
    total = max(0, int(sec))
    # 同一秒可能连拍两张，加个短随机后缀，别互相覆盖
    suffix = os.urandom(3).hex()
    name = f"课堂截图-{stamp}-{total // 60:02d}m{total % 60:02d}s-{suffix}.{ext}"
    path = _unique(folder / name)
    path.write_bytes(data)

    vault = _vault_root()
    rel = ""
    if vault:
        try:
            rel = str(path.relative_to(vault)).replace("\\", "/")
        except ValueError:
            rel = path.name
    else:
        try:
            rel = str(path.relative_to(SESSIONS)).replace("\\", "/")
        except ValueError:
            rel = path.name
    return {"name": name, "path": str(path), "rel": rel, "sec": round(float(sec), 1)}


_SHOT_EXTS = (".jpg", ".jpeg", ".png", ".webp", ".gif")


def shot_file(name: str) -> Path | None:
    """按文件名或相对路径取截图，禁止目录穿越。

    讲稿/笔记里的引用可能是带目录的相对路径（vault 模式是
    attachments/xxx.jpg，没有 vault 时是 shots/xxx.jpg）；页面预览会把
    整条引用交给 /api/shot，所以这里要能按知识库根目录和 sessions 解析，
    同时仍然拒绝绝对路径和任何 `..`。
    """
    raw = str(name or "").strip().replace("\\", "/")
    if not raw or raw.startswith("/") or re.match(r"^[A-Za-z]:", raw):
        return None
    parts = [p for p in raw.split("/") if p not in ("", ".")]
    if not parts or any(p == ".." for p in parts):
        return None
    rel = Path(*parts)
    if rel.suffix.lower() not in _SHOT_EXTS:
        return None
    roots = [_shot_dir(), SESSIONS / "shots"]
    vault = _vault_root()
    if vault:
        roots.append(vault)
    roots.append(SESSIONS)
    for root in roots:
        try:
            base = root.resolve()
            candidate = (base / rel).resolve()
        except OSError:
            continue
        if candidate.is_relative_to(base) and candidate.is_file():
            return candidate
    return None


def _mmss(sec: float) -> str:
    total = max(0, int(sec))
    if total >= 3600:
        return f"{total // 3600}:{total % 3600 // 60:02d}:{total % 60:02d}"
    return f"{total // 60:02d}:{total % 60:02d}"


def _shot_link(name: str, md_dir: Path | None, style: str) -> str:
    """生成截图引用：vault 内用 vault 相对路径；没有 vault 时用 md 所在目录的相对路径。"""
    path = shot_file(name)
    if not path:
        return ""
    vault = _vault_root()
    if vault:
        try:
            rel = str(path.relative_to(vault)).replace("\\", "/")
        except ValueError:
            rel = ""
        if rel:
            return f"![[{rel}]]" if style == "wiki" else f"![]({rel})"
    if md_dir is not None:
        try:
            rel = os.path.relpath(path, md_dir).replace("\\", "/")
        except ValueError:
            rel = path.name
    else:
        rel = path.name
    return f"![[{rel}]]" if style == "wiki" else f"![]({rel})"


def _clock_sec(text: str) -> int | None:
    try:
        parts = [int(x) for x in str(text).split(":")]
    except (TypeError, ValueError):
        return None
    if len(parts) == 2:
        return parts[0] * 60 + parts[1]
    if len(parts) == 3:
        return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return None


_TIME_MARK_RE = re.compile(r"\[\[\d{1,3}:\d{2}(?::\d{2})?\]\]\s*")


def _shot_terms(text: str) -> set[str]:
    """截图语境与候选段落共用的词集合：优先 jieba，装不上就退回中文 2-gram。"""
    text = _TIME_MARK_RE.sub(" ", str(text or ""))
    text = re.sub(r"\[\d{1,3}:\d{2}(?::\d{2})?\]", " ", text)
    try:
        jieba = _jieba()
    except Exception:                       # noqa: BLE001 没装 jieba 也要能定位
        jieba = None
    if jieba is not None:
        terms = {w.strip() for w in jieba.lcut(text)
                 if len(w.strip()) >= 2 and not _is_noise(w.strip())}
        if terms:
            return terms
    chars = "".join(ch for ch in text if "\u4e00" <= ch <= "\u9fff")
    return {chars[i:i + 2] for i in range(len(chars) - 1)}


def _transcript_window(transcript: str, sec: float,
                       before: int = 60, after: int = 120) -> str:
    """取转写稿里 [sec-60, sec+120] 秒的文本，作为这张图的语境。"""
    hits = []
    for line in str(transcript or "").splitlines():
        m = re.match(r"^\[(\d{1,3}:\d{2}(?::\d{2})?)\]\s*(.*)$", line.strip())
        if not m:
            continue
        at = _clock_sec(m.group(1))
        if at is not None and sec - before <= at <= sec + after:
            hits.append(m.group(2).strip())
    return " ".join(h for h in hits if h)


def _transcript_span(transcript: str) -> float:
    """转写稿最后一个时间戳，用来把秒数换算成全文比例。"""
    last = 0.0
    for line in str(transcript or "").splitlines():
        m = re.match(r"^\[(\d{1,3}:\d{2}(?::\d{2})?)\]", line.strip())
        if m:
            at = _clock_sec(m.group(1))
            if at is not None:
                last = max(last, float(at))
    return last


def _content_paragraphs(lines: list[str]) -> list[tuple[int, str]]:
    """讲稿正文候选段落：(最后一行行号, 文本)，跳过标题、图片、引用和空行。"""
    paras = []
    buf = []
    end = -1
    for idx, line in enumerate(lines):
        s = line.strip()
        if not s or s.startswith("#") or s.startswith("![") or s.startswith(">"):
            if buf:
                text = " ".join(buf)
                if len(text) >= 10:
                    paras.append((end, text))
                buf = []
            continue
        buf.append(s)
        end = idx
    if buf:
        text = " ".join(buf)
        if len(text) >= 10:
            paras.append((end, text))
    return paras


def _content_shot_targets(lines: list[str], items: list,
                          transcript: str) -> dict[int, list]:
    """无时间锚点的截图：按转写稿和段落的词重叠找最相关段落。

    返回 {插入位置行号: [(sec, name)]}；全 0 分时按时间比例均匀落到段落。
    没有可用段落时返回空 dict，调用方回退文末附录。
    """
    paras = _content_paragraphs(lines)
    if not paras:
        return {}
    para_terms = [_shot_terms(text) for _, text in paras]
    span_sec = max([_transcript_span(transcript), 1.0] + [float(sec) for sec, _ in items])
    targets: dict[int, list] = {}
    zero: list[tuple[float, str]] = []

    for sec, name in items:
        context = _transcript_window(transcript, sec)
        terms = _shot_terms(context) if context else set()
        scores = [sum(len(t) for t in terms & pt) for pt in para_terms]
        best = max(scores) if scores else 0
        if best <= 0:
            zero.append((sec, name))
            continue
        # 并列时选离时间比例最近的那段；再并列取靠前的，保证结果稳定
        want = min(1.0, max(0.0, sec / span_sec)) * (len(paras) - 1)
        idx = max(range(len(paras)), key=lambda i: (scores[i], -abs(i - want), -i))
        targets.setdefault(paras[idx][0] + 1, []).append((sec, name))
        _log(f"[shots] 截图 {_mmss(sec)} 按内容插到第 {idx + 1}/{len(paras)} 段"
             f"（得分 {scores[idx]}）")

    # 全 0 分：按时间先后均匀铺到段落，避免又全堆一起
    n = len(zero)
    for order, (sec, name) in enumerate(zero):
        if n > 1:
            ratio = order / (n - 1)
        else:
            ratio = min(1.0, max(0.0, sec / span_sec))
        idx = round(ratio * (len(paras) - 1))
        targets.setdefault(paras[idx][0] + 1, []).append((sec, name))
        _log(f"[shots] 截图 {_mmss(sec)} 无词重叠，按时间比例放到第 {idx + 1}/{len(paras)} 段")
    return targets


def insert_shots(markdown: str, shots: list, md_dir: Path | None = None,
                 kind: str | None = None, transcript: str | None = None) -> str:
    """把截图按时间插到对应章节末尾；没有时间锚点的按内容找段落。

    md_dir 是最终 md 文件所在目录：没有 vault 时用它算相对路径，
    避免 sessions/shots 的图片被写成不存在的 /attachments/...
    transcript 只给讲稿用：没有时间锚点的图按上下文词重叠插到相关段落，
    仍然找不到时退回文末附录。
    """
    if not shots:
        return markdown
    cfg = load_config()
    style = str(cfg.get("shot_link_style") or "wiki").strip().lower()
    items = []
    skipped = []
    for raw in shots:
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name") or "").strip()
        if not name:
            continue
        if not shot_file(name):
            skipped.append(name)      # 文件被删了，别往笔记里塞死链
            continue
        try:
            sec = float(raw.get("sec") or 0)
        except (TypeError, ValueError):
            sec = 0.0
        items.append((sec, name))
    if skipped:
        _log(f"[shots] 跳过 {len(skipped)} 张找不到的截图：{', '.join(skipped[:3])}")
    if not items:
        return markdown
    items.sort()

    def block(sec: float, name: str) -> str:
        link = _shot_link(name, md_dir, style)
        if not link:
            return ""
        return f"{link}\n> 截图 {_mmss(sec)}\n"

    lines = markdown.split("\n")
    heads = []  # (行号, 章节起始秒或 None)
    for idx, line in enumerate(lines):
        if line.startswith("## "):
            # 标题里可能带后缀（[02:00]（重点）），取最后一个时间而不是要求行尾
            hit = list(re.finditer(r"\[(\d{1,3}:\d{2}(?::\d{2})?)\]", line))[-1:] or [None]
            hit = hit[0]
            if hit:
                sec = _clock_sec(hit.group(1))
                heads.append((idx, sec))
            else:
                heads.append((idx, None))

    use_content = kind == "原文" and bool(str(transcript or "").strip())
    has_timed = any(sec is not None for _, sec in heads)

    # 一个时间锚点都没有：有 transcript 就按内容找段落，否则保持文末附录
    if not has_timed and not use_content:
        if kind == "原文":
            _log(f"[shots] 讲稿 {len(items)} 张无锚点，放文末附录")
        tail = "\n\n## 课堂截图\n\n"
        body = "\n".join(block(sec, name) for sec, name in items)
        if not body.strip():
            return markdown
        return markdown.rstrip() + "\n" + tail + body

    if not has_timed:
        _log(f"[shots] 讲稿 {len(items)} 张无时间锚点，按内容找相关段落")
    elif kind == "原文":
        no_anchor = sum(1 for _, sec in heads if sec is None)
        if no_anchor:
            _log(f"[shots] 讲稿有 {no_anchor} 个章节无时间锚点；相关截图可能落到相邻章节或文末")

    # 给每张图找归属章节
    groups = {}
    orphans = []
    for sec, name in items:
        # 章节可能按知识逻辑排序（时间不单调），所以要看全部标题取「≤sec 且时间最大」的那个
        target = None
        best = None
        for idx, head_sec in heads:
            if head_sec is None or head_sec > sec:
                continue
            if best is None or head_sec > best:
                best = head_sec
                target = idx
        if target is None:
            orphans.append((sec, name))    # 没锚点/比第一章早，交给内容定位
            continue
        groups.setdefault(target, []).append((sec, name))

    # 锚点章节的插入位置：章节最后一个非空行之后
    inserts: dict[int, list] = {}
    for target, group in groups.items():
        end = len(lines)
        for idx in range(target + 1, len(lines)):
            if lines[idx].startswith("## "):
                end = idx
                break
        pos = end
        while pos > target + 1 and not lines[pos - 1].strip():
            pos -= 1
        inserts.setdefault(pos, []).extend(group)

    # 没有锚点的图：讲稿按内容找段落，其它文档仍放文末附录
    appendix = []
    if orphans:
        if use_content:
            content_targets = _content_shot_targets(lines, orphans, transcript)
            if content_targets:
                for pos, group in content_targets.items():
                    inserts.setdefault(pos, []).extend(group)
            else:
                appendix = orphans
        else:
            appendix = orphans

    # 从后往前插，避免行号错位
    for pos in sorted(inserts, reverse=True):
        blocks = [b for b in (block(sec, name) for sec, name in sorted(inserts[pos])) if b]
        if not blocks:
            continue
        lines.insert(pos, "\n" + "\n".join(blocks))

    text = "\n".join(lines)
    if appendix:
        body = "\n".join(block(sec, name) for sec, name in sorted(appendix))
        if body.strip():
            text = text.rstrip() + "\n\n## 课堂截图\n\n" + body
    return text


def insert_shots_after_lines(lines: list[str], shots: list,
                             md_dir: Path | None = None) -> list[str]:
    """转写稿专用：把截图插到时间最接近的 `[mm:ss]` 行之后。

    没有 `[mm:ss]` 行时退回文末「## 课堂截图」附录；同一行多张按 sec 排序。
    """
    if not shots:
        return lines
    cfg = load_config()
    style = str(cfg.get("shot_link_style") or "wiki").strip().lower()
    items = []
    for raw in shots:
        if not isinstance(raw, dict):
            continue
        name = str(raw.get("name") or "").strip()
        if not name or not shot_file(name):
            continue
        try:
            sec = float(raw.get("sec") or 0)
        except (TypeError, ValueError):
            sec = 0.0
        items.append((sec, name))
    if not items:
        return lines
    items.sort()
    linked = []
    for sec, name in items:
        link = _shot_link(name, md_dir, style)
        if link:
            linked.append((sec, name, link))
    if not linked:
        return lines

    anchors = []
    for idx, line in enumerate(lines):
        m = re.match(r"^\[(\d{1,3}:\d{2}(?::\d{2})?)\]", line)
        if m:
            sec = _clock_sec(m.group(1))
            if sec is not None:
                anchors.append((idx, sec))
    if not anchors:
        body = "\n".join(f"{link}\n> 截图 {_mmss(sec)}" for sec, _, link in linked)
        if body.strip():
            lines += ["", "## 课堂截图", "", body]
        return lines

    groups = {}
    for sec, name, link in linked:
        # 最接近的一行；同一距离取更靠前的那行，保证结果稳定
        idx, _ = min(anchors, key=lambda a: (abs(a[1] - sec), a[0]))
        groups.setdefault(idx, []).append((sec, name, link))

    for idx in sorted(groups, reverse=True):
        pos = idx + 1
        # 有翻译行的，插在翻译行后面，别把原文和译文隔开
        if pos < len(lines) and lines[pos].lstrip().startswith("↳"):
            pos += 1
        block = "\n".join(f"{link}\n> 截图 {_mmss(sec)}"
                          for sec, _, link in sorted(groups[idx]))
        if block:
            lines.insert(pos, "\n" + block + "\n")
    return lines


def _backfill_target(raw: str) -> Path:
    """校验回填目标：只能是知识库或 sessions 里的 .md。

    绝对路径只有在落进这两个根目录时才允许（前端拿到的是接口返回的绝对路径）；
    带 `..` 的路径、非 .md、根本身以外的绝对路径一律拒绝。
    """
    text = str(raw or "").strip()
    if not text:
        raise ValueError("路径不能为空")
    normalized = text.replace("\\", "/")
    parts = [p for p in normalized.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError("路径里不能有 ..")
    if Path(text).suffix.lower() != ".md":
        raise ValueError("只能写入 .md 文件")

    roots = [SESSIONS.resolve()]
    vault = _vault_root()
    if vault:
        roots.append(vault.resolve())

    candidate = Path(text)
    if candidate.is_absolute():
        resolved = candidate.resolve(strict=False)
    else:
        resolved = None
        for root in (DATA, vault):
            if root is None:
                continue
            probe = (root / candidate).resolve(strict=False)
            if probe.is_file():
                resolved = probe
                break
        if resolved is None:
            resolved = (DATA / candidate).resolve(strict=False)

    if not any(resolved == root or resolved.is_relative_to(root) for root in roots):
        raise PermissionError("只能写会话目录或知识库里的文件")
    return resolved


def _insert_shot_into_section(markdown: str, link: str, sec: float) -> str:
    """按 `[mm:ss]` 章节锚点把一张图插到章节末尾；没锚点就放文末「## 课堂截图」。"""
    block = f"{link}\n> 截图 {_mmss(sec)}"
    lines = markdown.split("\n")
    heads = []
    for idx, line in enumerate(lines):
        if not line.startswith("## "):
            continue
        hits = [_clock_sec(m.group(1))
                for m in re.finditer(r"\[(\d{1,3}:\d{2}(?::\d{2})?)\]", line)]
        hits = [h for h in hits if h is not None]
        heads.append((idx, max(hits) if hits else None))

    target = None
    best = None
    for idx, head_sec in heads:
        if head_sec is None or head_sec > sec:
            continue
        if best is None or head_sec > best:
            best = head_sec
            target = idx

    def section_end(idx: int) -> int:
        end = len(lines)
        for j in range(idx + 1, len(lines)):
            if lines[j].startswith("## "):
                end = j
                break
        at = end
        while at > idx + 1 and not lines[at - 1].strip():
            at -= 1
        return at

    if target is not None:
        insert_at = section_end(target)
    else:
        shots_head = next((i for i, line in enumerate(lines)
                           if line.strip() == "## 课堂截图"), None)
        if shots_head is None:
            body = markdown.rstrip()
            sep = "\n\n" if body else ""
            return f"{body}{sep}## 课堂截图\n\n{block}\n"
        insert_at = section_end(shots_head)

    lines.insert(insert_at, "\n" + block + "\n")
    return "\n".join(lines)


def backfill_shot(payload: dict) -> dict:
    """把已经存进知识库的图片补插进已存在的讲稿 / 笔记 / 转写稿。"""
    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("缺少图片文件名")
    if not shot_file(name):
        raise ValueError("找不到这张图片，先把图片存进知识库")
    try:
        sec = float(payload.get("sec") or 0)
    except (TypeError, ValueError):
        raise ValueError("sec 必须是数字")
    sec = max(0.0, sec)

    raw_paths = payload.get("paths")
    if not isinstance(raw_paths, list) or not raw_paths:
        raise ValueError("paths 必须是非空数组")
    if len(raw_paths) > 50:
        raise ValueError("一次最多回填 50 个文件")

    targets: list[Path] = []
    for raw in raw_paths:
        path = _backfill_target(raw)
        if path not in targets:
            targets.append(path)

    style = str(load_config().get("shot_link_style") or "wiki").strip().lower()
    updated: list[str] = []
    skipped: list[str] = []
    for path in targets:
        if not path.is_file():
            skipped.append(str(path))
            continue
        try:
            text = path.read_bytes().decode("utf-8")
        except OSError:
            skipped.append(str(path))
            continue
        if name in ANNOTATION_BLOCK_RE.sub("", text):
            skipped.append(str(path))      # 幂等：这张图已经在文件里了
            continue
        link = _shot_link(name, path.parent, style)
        if not link:
            skipped.append(str(path))
            continue
        new_text = _insert_shot_into_section(text, link, sec)
        if new_text == text:
            skipped.append(str(path))
            continue

        stamp = time.strftime("%Y%m%d-%H%M%S")
        backup = path.with_name(f"{path.name}.bak-{stamp}")
        n = 1
        while backup.exists():
            backup = path.with_name(f"{path.name}.bak-{stamp}-{n}")
            n += 1
        try:
            shutil.copy2(path, backup)
            _atomic_write_text(path, new_text)
        except OSError as exc:
            try:
                shutil.copy2(backup, path)     # 写失败回滚到备份
            except OSError:
                pass
            raise RuntimeError(f"写入失败：{path.name}（{exc}），已回滚")
        updated.append(str(path))
    return {"updated": updated, "skipped": skipped}


def shots_sidecar(transcript_path: str | Path) -> Path:
    path = Path(transcript_path)
    return path.with_suffix(".shots.json")


def save_shots_sidecar(transcript_path: str | Path, shots: list) -> None:
    """把这一节的截图清单存成旁挂文件，重新整理时还能把图插回去"""
    try:
        path = shots_sidecar(transcript_path)
        clean = [{"sec": float(x.get("sec") or 0), "name": str(x.get("name") or "")}
                 for x in shots if isinstance(x, dict) and x.get("name")]
        if clean:
            path.write_text(json.dumps(clean, ensure_ascii=False), encoding="utf-8")
        elif path.exists():
            path.unlink()          # 这一节没有截图了，别让旧清单在下次重新整理时复活
    except (OSError, TypeError, ValueError):
        pass


def load_shots_sidecar(transcript_path: str | Path) -> list:
    try:
        path = shots_sidecar(transcript_path)
        if not path.is_file():
            return []
        data = json.loads(path.read_text(encoding="utf-8"))
        return data if isinstance(data, list) else []
    except (OSError, ValueError):
        return []


def _normalize_annotations(raw) -> list[dict]:
    if not isinstance(raw, list):
        raise ValueError("annotations 必须是数组")
    by_id = {}
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("批注必须包含 id、offsetMs 和 text")
        ident, offset, text = item.get("id"), item.get("offsetMs"), item.get("text")
        if (not isinstance(ident, str) or not ident.strip()
                or re.search(r"[\ud800-\udfff]", ident)
                or type(offset) is not int or offset < 0
                or not isinstance(text, str) or not text.strip()
                or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", text)):
            raise ValueError("批注需要有效的 id、非负整数毫秒 offsetMs 和可导出的原文 text")
        by_id[ident] = {"id": ident, "offsetMs": offset, "text": text}
    return sorted(by_id.values(), key=lambda item: item["offsetMs"])


def _annotation_markdown(item: dict) -> str:
    offset = item["offsetMs"]
    sec, ms = divmod(offset, 1000)
    ident = base64.urlsafe_b64encode(item["id"].encode("utf-8")).decode("ascii").rstrip("=")
    text = item["text"]
    fence = "~" * max(3, 1 + max(map(len, re.findall(r"~+", text)), default=0))
    # Quote every physical line so legacy history parsers never see a timestamp at its start.
    quoted = "> " + re.sub(r"\r\n|\r|\n", r"\g<0>> ", text)
    return (f"**批注 · {_mmss(sec)}.{ms:03d}**\n\n"
            f"> {fence}text lecture-annotation {offset} {ident}\n"
            f"{quoted}\n> {fence}")


def _annotations_in(markdown: str) -> list[dict]:
    annotations = []
    for block in ANNOTATION_BLOCK_RE.finditer(markdown):
        ident = block["id"]
        ident = base64.urlsafe_b64decode(ident + "=" * (-len(ident) % 4)).decode("utf-8")
        annotations.append({"id": ident, "offsetMs": int(block["offset"]),
                            "text": annotation_text(block)})
    return _normalize_annotations(annotations)


def _with_annotations(markdown: str, annotations: list[dict]) -> str:
    if not annotations:
        return markdown
    blocks = "\n\n".join(map(_annotation_markdown, annotations))
    return f"{markdown.rstrip()}\n\n## 我的批注\n\n{blocks}"


def _notes_source(payload: dict) -> dict:
    prepared = dict(payload, annotations=_normalize_annotations(payload.get("annotations", [])))
    historical = payload.get("source")
    source = _readable_transcript(historical)
    if historical and source is None:
        raise RuntimeError("无法读取历史转写稿")
    explicit = payload.get("transcriptSource")
    if explicit is not None:
        linked = _require_source_transcript(explicit, _transcript_source_roots())
        if source is not None and source != linked:
            raise RuntimeError("历史转写稿与 transcriptSource 指向不同文件")
    else:
        linked = source
    prepared["transcriptSource"] = linked
    if source is None:
        return prepared
    markdown = source.read_bytes().decode("utf-8")
    saved = _annotations_in(markdown)
    if saved or not payload.get("segments"):
        # Rebuild from the file, even if a history client parsed annotation lines into segments.
        clean = ANNOTATION_BLOCK_RE.sub("", markdown)
        head, marker, timeline = clean.partition("\n## 转写原文（带时间戳）")
        timeline = timeline if marker else head
        timeline = timeline.partition("\n## 纯文本（便于复制整理）\n")[0]
        prepared["segments"] = [{"time": m[1], "text": m[2]} for m in re.finditer(
            r"^\[(\d+:\d{2}(?::\d{2})?)\][ \t]+([^\r\n]+)", timeline, re.MULTILINE)]
    if not payload.get("title"):
        title = re.match(r"# ([^\r\n]+)", markdown)
        if title:
            prepared["title"] = title[1]
    if not payload.get("duration"):
        duration = re.search(r"^- 时长：([^\r\n]+)", markdown.split("\n## ", 1)[0], re.MULTILINE)
        if duration:
            prepared["duration"] = duration[1]
    if "annotations" not in payload:
        prepared["annotations"] = saved
    return prepared


def write_note_file(
    title: str,
    markdown: str,
    cfg: dict,
    label: str = "课堂笔记",
    kind: str = "笔记",
    tags: tuple[str, ...] = ("待分类", "课堂笔记"),
    banner: str = "",
    shots: list | None = None,
    transcript: str | None = None,
    annotations: list[dict] | None = None,
    transcript_source: Path | None = None,
) -> tuple[Path, str]:
    """按知识库约定写文件：优先进 Obsidian 收件箱，失败退回本目录 sessions/"""
    stamp_date = time.strftime("%Y-%m-%d")
    stamp_time = time.strftime("%H:%M")
    tag_lines = "".join(f"  - {t}\n" for t in tags)
    source_line = (f"transcript_source: {json.dumps(str(transcript_source), ensure_ascii=False)}\n"
                   if transcript_source is not None else "")
    stem = f"{label}-{_safe_name(title) or '课堂记录'}-{stamp_date}-{stamp_time.replace(':', '')}"

    def render(path: Path) -> None:
        # 截图链接必须按最终落盘目录算：vault 里用 vault 相对路径，
        # 没有 vault 时用 md 所在目录到 sessions/shots 的相对路径。
        md = insert_shots(markdown, shots or [], md_dir=path.parent, kind=kind,
                          transcript=transcript)
        md = _with_annotations(md, annotations or [])
        body = (
            "---\n"
            f"created: {stamp_date} {stamp_time}\n"
            f"updated: {stamp_date} {stamp_time}\n"
            "tags:\n"
            f"{tag_lines}"
            "source: 课堂实时转写\n"
            f"{source_line}"
            f"kind: {kind}\n"
            "status: 待整理\n"
            "---\n\n"
            f"# {title}\n\n"
            f"{banner}"
            f"{md.strip()}\n"
        )
        _atomic_write_text(path, body)

    inbox = (cfg.get("obsidian_inbox") or "").strip()
    if inbox:
        target_dir = Path(inbox)
        try:
            if not target_dir.is_dir():
                raise FileNotFoundError(f"目录不存在：{target_dir}")
            path = target_dir / f"{stem}.md"
            # 先把同标题的旧文件挪进 99-归档，再写新的；
            # 以前这里是直接删，一旦重名就把旧笔记弄丢了。
            try:
                _archive_old_notes(cfg, label, title, path)
            except Exception as exc:              # 归档失败不能挡住写新文件
                print(f"[warn] 归档旧笔记失败：{exc}", file=sys.stderr)
            render(path)
            return path, "obsidian"
        except OSError as exc:
            print(f"[warn] 写入 Obsidian 收件箱失败（{exc}），改存 sessions/", file=sys.stderr)

    SESSIONS.mkdir(parents=True, exist_ok=True)
    name = f"{time.strftime('%Y%m%d-%H%M%S')}-{_safe_name(title)[:40] or '课堂记录'}-{label}.md"
    path = SESSIONS / name
    render(path)
    _purge_old_sessions(label, title, keep_name=name)
    return path, "sessions"


# 生成笔记的实时进度（job id -> 进度），供前端轮询
NOTES_PROGRESS: dict[str, dict] = {}
NOTES_LOCK = threading.RLock()
NOTES_TASKS: dict[str, dict] = {}
ACTIVE_NOTES = 0


def notes_task_status(job: str) -> dict:
    with NOTES_LOCK:
        task = NOTES_TASKS.get(job)
        if task is None:
            return dict(NOTES_PROGRESS.get(job) or {"stage": "unknown"})
        if task["stage"] in ("done", "error"):
            return {k: v for k, v in task.items() if k != "fingerprint"}
        progress = dict(NOTES_PROGRESS.get(job) or {"stage": "start", "text": "正在准备"})
        if progress.get("stage") in ("done", "error"):
            progress["stage"] = "save"  # worker has not published its result yet
        return progress


def submit_notes(payload: dict) -> dict:
    job = str(payload.get("job") or "")
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,100}", job):
        raise ValueError("后台整理需要有效的 job 编号")
    fingerprint = hashlib.sha256(json.dumps(
        {k: v for k, v in payload.items() if k != "background"},
        sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()
    with NOTES_LOCK:
        now = time.time()
        for old in list(NOTES_TASKS):
            task = NOTES_TASKS[old]
            if task["stage"] in ("done", "error") and now - task["at"] > 86400:
                del NOTES_TASKS[old]
        existing = NOTES_TASKS.get(job)
        if existing:
            if existing["fingerprint"] != fingerprint:
                raise ValueError("同一 job 编号不能用于不同的转写内容")
            return {"job": job, "accepted": True}
        if sum(t["stage"] not in ("done", "error") for t in NOTES_TASKS.values()) >= 4:
            raise RuntimeError("正在整理的任务过多，请稍后再试")
        NOTES_TASKS[job] = {"stage": "start", "at": now, "fingerprint": fingerprint}

    def work():
        try:
            result = generate_notes(payload)
            state = {"stage": "done", "result": result}
        except Exception as exc:
            state = {"stage": "error", "error": str(exc), "text": str(exc)}
        with NOTES_LOCK:
            NOTES_TASKS[job].update(state, at=time.time())

    try:
        threading.Thread(target=work, name="notes-" + job, daemon=True).start()
    except Exception:
        with NOTES_LOCK:
            NOTES_TASKS.pop(job, None)
        raise
    return {"job": job, "accepted": True}



def _progress(job: str, **kw) -> None:
    if not job:
        return
    with NOTES_LOCK:
        cur = dict(NOTES_PROGRESS.get(job) or {})
        cur.update(kw)
        cur["at"] = time.time()
        NOTES_PROGRESS[job] = cur
        # Never expire an active long lecture while another task reports progress.
        now = time.time()
        for k in list(NOTES_PROGRESS):
            v = NOTES_PROGRESS[k]
            if v.get("stage") in ("done", "error") and now - v.get("at", now) > 86400:
                NOTES_PROGRESS.pop(k, None)


LOG_PATH = LOGS / "server.log"

# 日志轮转：按天或超过 2MB 切一份，最多保留 7 天。
# 所有写日志操作都必须吞异常——日志坏了不能让请求跟着坏。
LOG_MAX_BYTES = 2 * 1024 * 1024
LOG_KEEP_DAYS = 7


def _rotate_log(path: Path) -> None:
    try:
        if not path.is_file():
            return
        st = path.stat()
        same_day = (time.strftime("%Y-%m-%d", time.localtime(st.st_mtime))
                    == time.strftime("%Y-%m-%d"))
        if st.st_size <= LOG_MAX_BYTES and same_day:
            return
        stamp = time.strftime("%Y%m%d-%H%M%S", time.localtime(st.st_mtime))
        path.replace(path.with_name(f"{path.name}.{stamp}"))
        cutoff = time.time() - LOG_KEEP_DAYS * 86400
        for old in path.parent.glob(path.name + ".*"):
            try:
                if old.is_file() and old.stat().st_mtime < cutoff:
                    old.unlink()
            except OSError:
                pass
    except OSError:
        pass


def _append_log(path: Path, text: str) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        _rotate_log(path)
        with open(path, "a", encoding="utf-8") as fh:
            fh.write(text + "\n")
    except OSError:
        pass


def _log(msg: str) -> None:
    """写文件日志：pythonw 没有控制台，崩溃和看门狗决策只能落盘"""
    line = f"{time.strftime('%Y-%m-%d %H:%M:%S')} {msg}"
    try:
        LOGS.mkdir(parents=True, exist_ok=True)
        if LOG_PATH.exists() and LOG_PATH.stat().st_size > 2 * 1024 * 1024:
            LOG_PATH.replace(LOG_PATH.with_suffix(".log.1"))
        with open(LOG_PATH, "a", encoding="utf-8") as fh:
            fh.write(line + "\n")
    except OSError:
        pass
    try:
        if sys.stdout:
            print(line)
            sys.stdout.flush()
    except Exception:
        pass


CLIENT_LOG = LOGS / "client.log"
PROBLEM_LOG = LOGS / "problem.log"

# 只暴露这三个日志；名字走白名单，别的名字（含 ../config.json）一律拒绝
TAIL_LOGS = {
    "server": LOG_PATH,
    "client": CLIENT_LOG,
    "problem": PROBLEM_LOG,
}


def _clean_log_text(value, limit: int = 200) -> str:
    """日志只留一行：去掉控制字符、折叠空白、截断"""
    text = re.sub(r"[\x00-\x1f\x7f]", " ", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()[:limit]


def _log_problem(method: str, route: str, code: int, elapsed_ms: int, summary: str) -> None:
    """每个非 2xx 响应记一行：时间 路由 状态码 耗时ms 错误摘要"""
    line = " ".join([
        time.strftime("%Y-%m-%d %H:%M:%S"),
        _clean_log_text(method, 8) or "-",
        _clean_log_text(route, 120) or "-",
        str(int(code)),
        f"{int(elapsed_ms)}ms",
        _clean_log_text(summary, 180) or "-",
    ])
    _append_log(PROBLEM_LOG, line)


def _tail_lines(path: Path, n: int) -> list[str]:
    try:
        data = path.read_bytes()
    except FileNotFoundError:
        return []
    return data.decode("utf-8", "replace").splitlines()[-max(1, n):]


# ---------------------------------------------------------------- 系统唤醒
# 只要页面在录音（显式心跳 POST /api/record?on=1），就一直持有
# SetThreadExecutionState(ES_SYSTEM_REQUIRED | ES_CONTINUOUS)。
# 录音中即使长时间静音、一个 /api/segment 请求都没有，也绝不释放；
# 只有页面发 on=0，或心跳断了（页面崩了/被关了）才清掉 ES_CONTINUOUS。
# 阈值可用环境变量注入，方便验证（生产默认：15 秒内有过心跳=保持，30 秒没心跳=释放）。
# 注意：SetThreadExecutionState 的状态是「线程级」的，必须在同一个常驻线程里
# 一直持有，所以这里起一个守护线程专门负责调用。
WAKE_ACTIVE_SEC = float(os.environ.get("LT_RECORD_ACTIVE_SEC") or 15)
WAKE_LOST_SEC = float(os.environ.get("LT_RECORD_LOST_SEC") or 30)
WAKE_POLL_SEC = float(os.environ.get("LT_WAKE_POLL_SEC") or 0.5)
_ES_CONTINUOUS = 0x80000000
_ES_SYSTEM_REQUIRED = 0x00000001
_RECORD = {"on": False, "last": 0.0, "thread": None}
_WAKE_LOCK = threading.Lock()


def _set_thread_execution_state(flags: int) -> bool:
    if os.name != "nt":
        return False
    try:
        import ctypes
        return bool(ctypes.windll.kernel32.SetThreadExecutionState(flags))
    except Exception:
        return False


def _wake_loop() -> None:
    held = False
    while True:
        try:
            if os.name != "nt":
                time.sleep(2.0)
                continue
            with _WAKE_LOCK:
                on = _RECORD["on"]
                last = _RECORD["last"]
            now = time.time()
            fresh = bool(last) and (now - last) <= WAKE_ACTIVE_SEC
            lost = (not on) or (not last) or (now - last) > WAKE_LOST_SEC
            if on and fresh and not held:
                if _set_thread_execution_state(_ES_CONTINUOUS | _ES_SYSTEM_REQUIRED):
                    held = True
                    _log("[awake] 开始保持系统唤醒（录音中）")
                else:
                    time.sleep(5.0)       # 调不动就慢点重试，别把 CPU 打满
                    continue
            elif held and lost:
                _set_thread_execution_state(_ES_CONTINUOUS)   # 清除 ES_CONTINUOUS
                held = False
                _log("[awake] 已释放")
        except Exception:
            pass
        time.sleep(WAKE_POLL_SEC)


def _start_wake_thread() -> None:
    with _WAKE_LOCK:
        if _RECORD["thread"] is not None:
            return
        thread = threading.Thread(target=_wake_loop, name="system-wake", daemon=True)
        _RECORD["thread"] = thread
    thread.start()


def _record_state(on: bool) -> None:
    """页面录音状态心跳：on=True 续期；on=False 立即标记为停止"""
    with _WAKE_LOCK:
        _RECORD["on"] = bool(on)
        _RECORD["last"] = time.time()
    if os.name == "nt" and _RECORD["thread"] is None:
        _start_wake_thread()


_SSL_CTX = ssl.create_default_context()
_OPENERS: dict[bool, urllib.request.OpenerDirector] = {}
_GOOD_MODE = None          # 上次成功的通道：direct / proxy


def _api_opener(use_proxy: bool) -> urllib.request.OpenerDirector:
    """直连 / 走系统代理 各准备一个 opener（都带我们的 SSLContext）"""
    opener = _OPENERS.get(use_proxy)
    if opener is None:
        handler = urllib.request.ProxyHandler() if use_proxy else urllib.request.ProxyHandler({})
        opener = urllib.request.build_opener(
            handler, urllib.request.HTTPSHandler(context=_SSL_CTX))
        _OPENERS[use_proxy] = opener
    return opener


def _proxy_mode() -> str:
    return str(load_config().get("api_proxy") or "auto").strip().lower()


_PROXY_ALIVE = {"at": 0.0, "ok": False}


def _win_proxy_settings() -> tuple[bool, str]:
    """读注册表里的系统代理开关与地址（不依赖 urllib 的缓存）"""
    try:
        import winreg          # 只有 Windows 有；macOS / Linux 直接当作没开代理
        key = winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Internet Settings")
        enable, _ = winreg.QueryValueEx(key, "ProxyEnable")
        server, _ = winreg.QueryValueEx(key, "ProxyServer")
        return bool(enable), str(server or "")
    except (OSError, ImportError):
        return False, ""


def _proxy_alive() -> bool:
    """系统代理是否真的可用：开着 + 端口能连上。结果缓存 5 秒"""
    now = time.time()
    if now - _PROXY_ALIVE["at"] < 5:
        return bool(_PROXY_ALIVE["ok"])
    enable, server = _win_proxy_settings()
    ok = False
    if enable and server:
        host, _, port = server.rpartition(":")
        host = host or "127.0.0.1"
        try:
            sock = socket.create_connection((host, int(port or 0)), timeout=0.6)
            sock.close()
            ok = True
        except (OSError, ValueError):
            ok = False
    _PROXY_ALIVE.update(at=now, ok=ok)
    return ok


def api_request(req: urllib.request.Request, timeout: float = 30):
    """所有出网请求的统一入口。

    auto 模式：先按上次成功的通道试，失败了换另一条。
    典型场景：系统 DNS 被代理切换弄坏时，直连会报 getaddrinfo failed，
    这时自动改走系统代理（代理自己解析域名）就能继续用。
    """
    global _GOOD_MODE
    mode = _proxy_mode()

    if mode in ("", "direct", "none", "off"):
        return _api_opener(False).open(req, timeout=timeout)
    if mode == "system":
        return _api_opener(True).open(req, timeout=timeout)
    if mode != "auto":
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": mode, "https": mode}),
            urllib.request.HTTPSHandler(context=_SSL_CTX))
        return opener.open(req, timeout=timeout)

    if not _proxy_alive():
        # 代理已关或端口已死：别再往它上面撞
        order = (False,)
    elif _GOOD_MODE == "proxy":
        order = (True, False)
    else:
        order = (False, True)
    last_err = None
    for use_proxy in order:
        try:
            resp = _api_opener(use_proxy).open(req, timeout=timeout)
            choice = "proxy" if use_proxy else "direct"
            if _GOOD_MODE != choice:
                _log(f"[net] 改用{'系统代理' if use_proxy else '直连'}")
            _GOOD_MODE = choice
            return resp
        except urllib.error.HTTPError:
            _GOOD_MODE = "proxy" if use_proxy else "direct"
            raise
        except (urllib.error.URLError, OSError) as exc:
            last_err = exc
            continue
    reason = str(last_err) if last_err else "网络不可用"
    if _proxy_alive():
        reason += "（直连和系统代理都试过了）"
    raise RuntimeError(reason) from None


def install_api_opener() -> None:
    """按配置决定 API 请求走直连还是代理。

    浏览器可能开着代理看视频，但 Python 这边的请求没必要跟着走；
    国内接口（DeepSeek / 硅基流动）走系统代理经常 TLS 被断。
    """
    mode = str(load_config().get("api_proxy") or "auto").strip().lower()
    if mode == "auto":
        _log("[net] API 请求：先直连，失败自动走系统代理")
        return
    if mode in ("", "direct", "none", "off"):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        label = "直连（忽略系统代理）"
    elif mode == "system":
        opener = urllib.request.build_opener()
        label = "跟随系统代理 " + str(urllib.request.getproxies().get("https") or "")
    else:
        opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({"http": mode, "https": mode}))
        label = "指定代理 " + mode
    urllib.request.install_opener(opener)
    _log(f"[net] API 请求使用：{label}")


def _proxy_hint() -> str:
    """本机开了系统代理时，失败信息里带上它，省得误判成程序坏了"""
    try:
        proxies = urllib.request.getproxies()
    except Exception:
        return ""
    proxy = proxies.get("https") or proxies.get("http") or ""
    if not proxy or not _proxy_alive():
        return ""
    return (f"（配置项 api_proxy 现在是 system，走系统代理 {proxy}；"
            f"国内接口建议改成 direct 直连）")


def _log_client(payload: dict) -> None:
    """浏览器端异常/事件落盘，方便事后定位（不用再靠用户截图）。

    固定字段：时间、事件类型、mode、stored.length、inflight、serverDown、
    recoverConcurrency、最近一次 ping 耗时；附带 message/ctx/stack。
    不记录 KEY、请求体或页面内容。
    """
    try:
        def clean(value, limit=120):
            text = re.sub(r"[\x00-\x1f\x7f]", " ", str(value if value is not None else ""))
            return re.sub(r"\s+", " ", text).strip()[:limit]

        items = [
            time.strftime("%Y-%m-%d %H:%M:%S"),
            "kind=" + clean(payload.get("kind") or "error", 24),
            "mode=" + clean(payload.get("mode"), 12),
            "stored=" + clean(payload.get("stored"), 8),
            "inflight=" + clean(payload.get("inflight"), 8),
            "serverDown=" + clean(payload.get("serverDown"), 8),
            "recoverConcurrency=" + clean(payload.get("recoverConcurrency"), 4),
            "pingMs=" + clean(payload.get("pingMs"), 8),
            "running=" + clean(payload.get("running"), 8),
            "view=" + clean(payload.get("view") or "-", 20),
            "msg=" + clean(payload.get("message"), 300),
        ]
        ctx = payload.get("ctx")
        if ctx:
            items.append("ctx=" + clean(ctx, 200))
        blob = " | ".join(items)
        stack = str(payload.get("stack") or "")
        if stack:
            for part in stack.splitlines()[:8]:
                blob += "\n    " + clean(part, 200)
        _append_log(CLIENT_LOG, blob)
    except Exception:
        pass


def _notes_chat(cfg: dict, messages: list, max_tokens: int) -> tuple[str, str]:
    """调一次 DeepSeek（网络抖动/限流自动重试），返回（内容, finish_reason）"""
    key = cfg.get("notes_api_key") or ""
    url = cfg["notes_base_url"].rstrip("/") + "/chat/completions"
    body = json.dumps(
        {
            "model": cfg.get("notes_model") or "deepseek-flash",
            "messages": messages,
            "stream": False,
            "temperature": 0.3,
            "max_tokens": max_tokens,
        },
        ensure_ascii=False,
    ).encode("utf-8")

    last_err = ""
    # 网络瞬断（VPN 切换、DNS 节点抽风）会报 10061/10054，多给几次机会
    backoff = [3, 6, 10, 15]
    for attempt in range(len(backoff) + 1):
        req = urllib.request.Request(
            url, data=body, method="POST",
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
            },
        )
        try:
            with api_request(req, timeout=int(cfg.get("notes_timeout", 300))) as resp:
                data = json.loads(resp.read().decode("utf-8", errors="replace"))
            choice = data["choices"][0]
            return choice["message"]["content"], (choice.get("finish_reason") or "")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", errors="replace")[:300]
            last_err = f"HTTP {exc.code}：{detail}"
            if exc.code in (429, 500, 502, 503, 504) and attempt < len(backoff):
                time.sleep(backoff[attempt])
                continue
            raise RuntimeError(f"DeepSeek 接口返回 {last_err}") from None
        except (urllib.error.URLError, ConnectionResetError, TimeoutError) as exc:
            reason = getattr(exc, "reason", exc)
            last_err = str(reason)
            print(f"[notes] 第 {attempt + 1} 次请求失败：{last_err}")
            if attempt < len(backoff):
                time.sleep(backoff[attempt])
                continue
            raise RuntimeError(
            f"连不上 {url}（已重试 {len(backoff)} 次）：{last_err}。"
            f"{_proxy_hint()}检查网络后重试。") from None
        except json.JSONDecodeError:
            raise RuntimeError("DeepSeek 返回的不是合法 JSON。") from None
        except (KeyError, IndexError, TypeError):
            raise RuntimeError("DeepSeek 返回结构异常。") from None

    raise RuntimeError(f"DeepSeek 请求失败：{last_err}")


def _notes_chat_full(cfg: dict, messages: list, max_tokens: int, rounds: int = 6) -> str:
    """被 max_tokens 截断时自动续写，拼成完整内容"""
    out, msgs = "", list(messages)
    for i in range(rounds):
        content, finish = _notes_chat(cfg, msgs, max_tokens)
        out += content
        if finish != "length":
            return out
        # 截断了：把已写的当 assistant 历史，让它接着写
        msgs = list(messages) + [
            {"role": "assistant", "content": out},
            {"role": "user", "content": "上一条被长度截断了。请紧接断点继续输出剩余内容，不要重复已写过的部分，不要加开场白。"},
        ]
        print(f"[notes] 输出被截断，续写第 {i + 2} 轮")
    return out


LIVE_FIX_PROMPT = """你是课堂实时字幕的校对员。下面这句是语音识别结果，请只做最小必要的校正。

规则：
1. 只改错别字、同音字、标点、断句和明显的口语词（嗯、啊、呃、那个、就是说）。
2. 不改意思，不扩写，不补内容，不总结，不翻译，不润色改写。
3. 只输出整理后的句子；不要解释、不要编号、不要加引号、不要输出多行。
4. 如果没有什么可改的，原样输出。"""


def _live_fix_redact(msg: str, key: str) -> str:
    """日志和返回给前端的错误里绝不能出现 Key。"""
    text = str(msg or "")
    if key:
        text = text.replace(key, "***")
    return text


def live_fix_correct(cfg: dict, text: str) -> str:
    """实时字幕纠错：一次短请求（不重试），失败由前端保留原文。"""
    key = (cfg.get("notes_api_key") or "").strip()
    if not key:
        raise RuntimeError("尚未配置 DeepSeek API Key：请在「设置 → 笔记整理」里填入。")
    base = (cfg.get("notes_base_url") or "https://api.deepseek.com").rstrip("/")
    url = base + "/chat/completions"
    # 默认用不带推理的 deepseek-chat，不能回退到 notes_model：它可能是带推理的
    # deepseek-flash，思考 token 会先吃掉预算，正文还没写就被 finish_reason=length 截断。
    # 想用别的模型，在配置里显式写 live_fix_model。
    model = str(cfg.get("live_fix_model") or "").strip() or "deepseek-chat"
    # 实时纠错只要一句短文本；但推理模型也可能被显式配进来，思考+正文要留足余量。
    # 普通模型用不完这个额度，不会因为额度大就变慢或更贵。
    max_tokens = max(300, min(800, len(text) * 3 + 64))
    body = json.dumps(
        {
            "model": model,
            "messages": [
                {"role": "system", "content": LIVE_FIX_PROMPT},
                {"role": "user", "content": text},
            ],
            "stream": False,
            "temperature": 0,
            "max_tokens": max_tokens,
        },
        ensure_ascii=False,
    ).encode("utf-8")
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={
            "Authorization": f"Bearer {key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        # 实时字幕不能等：短超时、不重试；失败由前端保留原文
        with api_request(req, timeout=5) as resp:
            data = json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:200]
        msg = _live_fix_redact(f"HTTP {exc.code}：{detail}", key)
        print(f"[live-fix] 校正失败：{msg}", file=sys.stderr)
        raise RuntimeError(msg) from None
    except (urllib.error.URLError, ConnectionResetError, TimeoutError, OSError) as exc:
        reason = getattr(exc, "reason", exc)
        msg = _live_fix_redact(f"连不上 DeepSeek：{reason}", key)
        print(f"[live-fix] 校正失败：{msg}", file=sys.stderr)
        raise RuntimeError(msg) from None
    except json.JSONDecodeError:
        raise RuntimeError("DeepSeek 返回的不是合法 JSON。") from None

    try:
        choice = data["choices"][0]
        content = str(choice["message"]["content"] or "")
        finish = choice.get("finish_reason") or ""
    except (KeyError, IndexError, TypeError):
        raise RuntimeError("DeepSeek 返回结构异常。") from None
    if finish == "length":
        raise RuntimeError("纠错结果被截断。")
    out = content.strip()
    out = re.sub(r"^```[A-Za-z0-9_-]*\s*", "", out)
    out = re.sub(r"\s*```$", "", out).strip()
    lines = [line.strip() for line in out.splitlines() if line.strip()]
    if len(lines) != 1:
        raise RuntimeError("纠错结果不是一句话。")
    out = lines[0]
    if len(out) >= 2 and out[0] + out[-1] in ("“”", "‘’", "「」", "『』", '""', "''"):
        out = out[1:-1].strip()
    if not out:
        raise RuntimeError("纠错结果为空。")
    # 防扩写：明显变长就不替换，宁可显示 ASR 原文
    if len(out) > max(64, len(text) * 2 + 8):
        raise RuntimeError("纠错结果疑似扩写。")
    return out


_CHAPTER_TIME_RE = re.compile(
    r"^\s*\[\[(\d{1,3}:\d{2}(?::\d{2})?)\]\]\s*##\s*(.+?)\s*$"
)


def _keep_chapter_times(raw: str) -> str:
    """长课分段整理：行首 `[[05:12]] ## 标题` 改成 `## 标题 [05:12]`。

    时间留在标题里，截图才有锚点；正文其它位置的 `[[t]]` 仍然删掉。
    """
    out = []
    for line in str(raw or "").split("\n"):
        m = _CHAPTER_TIME_RE.match(line)
        if m:
            out.append(f"## {m.group(2).strip()} [{m.group(1)}]")
        else:
            out.append(_TIME_MARK_RE.sub("", line))
    return "\n".join(out)


def generate_notes(payload: dict) -> dict:
    global ACTIVE_NOTES
    with NOTES_LOCK:
        ACTIVE_NOTES += 1
    try:
        return _generate_notes(payload)
    finally:
        with NOTES_LOCK:
            ACTIVE_NOTES -= 1


def _generate_notes(payload: dict) -> dict:
    """把转写稿交给 DeepSeek：产出「整理后的完整讲稿」+「结构化笔记」两份文件"""
    cfg = load_config()
    job = str(payload.get("job") or "")
    if not (cfg.get("notes_api_key") or ""):
        _progress(job, stage="error", text="没配 DeepSeek KEY")
        raise RuntimeError("尚未配置 DeepSeek API Key：请在「设置 → 笔记生成」里填入。")

    payload = _notes_source(payload)
    annotations = payload["annotations"]
    segments = [s for s in (payload.get("segments") or []) if str(s.get("text", "")).strip()]
    if not segments:
        _progress(job, stage="error", text="没有可用的转写内容")
        raise RuntimeError("没有可用的转写内容。")

    title = (payload.get("title") or "课堂记录").strip()
    max_tokens = int(cfg.get("notes_max_tokens") or 8192)
    system_prompt = NOTE_PROMPT.replace("__MAX_READS__", str(cfg.get("reading_list_max", 4)))
    has_spk = any(seg.get("spk") for seg in segments)
    if has_spk:
        system_prompt += (
            "\n\n【说话人】转写稿里，发言人变化处会带「发言人一：」这类前缀，"
            "同一人连续说话只在第一段标注。整理讲稿时保留这些前缀，"
            "不同发言人各自成段，不要把两个人的话合并；没有人名的地方不要自己补。"
        )

    _prev = 0
    _lines = []
    for _s in segments:
        _line, _prev = _seg_line(_s, _prev)
        _lines.append(_line)
    transcript = "\n".join(_lines)
    total_chars = len(transcript)
    print(f"[notes] 转写稿 {len(segments)} 段 / {total_chars} 字")
    _progress(job, stage="start", done=0, total=1, text="正在准备")

    try:
        # 长课：分段整理讲稿，笔记用整理后的讲稿生成（上下文更省、去噪更好）
        if total_chars > 24000:
            article_parts = []
            chapters = []            # [(时间, 标题)]，从 [[05:12]] 标记里抽出来
            chunk_size = int(cfg.get("notes_chunk_chars") or 14000)
            chunks, buf, used = [], [], 0
            # 分块里存的是已排好版的字符串行，不是 segment dict；发言人信息要
            # 从原始 segments 判断，不能对 chunk 里的字符串调 .get()。
            has_spk = any(bool(seg.get("spk")) for seg in segments)
            spk_prev = 0
            for seg in segments:
                line, spk_prev = _seg_line(seg, spk_prev)
                if used + len(line) > chunk_size and buf:
                    chunks.append(buf)
                    buf, used = [], 0
                buf.append(line)
                used += len(line) + 1
            if buf:
                chunks.append(buf)
            print(f"[notes] 分 {len(chunks)} 段整理讲稿")
            _progress(job, stage="article", done=0, total=len(chunks), text="整理讲稿")

            for idx, chunk in enumerate(chunks):
                part_msgs = [
                    {"role": "system", "content": (
                        "你是课堂记录整理助手。下面是同一节课转写稿的第 "
                        f"{idx + 1}/{len(chunks)} 部分。请只整理这一部分："
                        "去掉语气词与口吃，合并重复，改成通顺书面语，保留老师原话风格与例子，"
                        "不添加原文没有的内容。\n"
                        "要求：每个 `## 小标题` 前面加一个时间标记，写成 `[[05:12]] ## 一、标题`，"
                        "时间取该小节在转写稿里开始的那个时间戳。正文其它地方不要出现时间标记。\n"
                        "只输出整理后的正文，不要写「第一部分」之类的前后缀，不要总结。"
                        + ("行首带「发言人X：」的地方是发言人切换，整理时保留这些前缀，"
                           "不同发言人的话不要合并；没标的地方是同一人继续说，不要自己补。\n"
                           if has_spk else "")
                    )},
                    {"role": "user", "content": "\n".join(chunk)},
                ]
                raw = _notes_chat_full(cfg, part_msgs, max_tokens).strip()
                for m in re.finditer(r"\[\[(\d{1,3}:\d{2}(?::\d{2})?)\]\]\s*##\s*([^\n]+)", raw):
                    chapters.append((m.group(1), m.group(2).strip()))
                article_parts.append(_keep_chapter_times(raw))
                _progress(job, stage="article", done=idx + 1, total=len(chunks),
                          text=f"整理讲稿 {idx + 1}/{len(chunks)}")

            article = "\n\n".join(article_parts)

            # 笔记改用讲稿 + 章节时间轴
            timeline = "\n".join(f"- [{t}] {h}" for t, h in chapters)
            notes_user = (
                f"课程：{title}（时长 {payload.get('duration', '未知')}）\n\n"
                f"整理后的讲稿：\n{article}\n\n"
                + (f"已知章节时间轴（章节速览必须用这些时间，不要自己编）：\n{timeline}\n" if timeline else "")
            )
            _progress(job, stage="notes", done=0, total=1, text="整理笔记")
            notes_raw = _notes_chat_full(
                cfg,
                [{"role": "system", "content": system_prompt},
                 {"role": "user", "content": notes_user}],
                max_tokens,
            )
            _, notes = split_parts(notes_raw)
            if not notes:
                notes = notes_raw
            notes = notes.replace("<<<ARTICLE>>>", "").replace("<<<NOTES>>>", "").strip()
        else:
            _progress(job, stage="all", done=0, total=1, text="整理讲稿和笔记")
            user_msg = (
                f"课程：{title}（时长 {payload.get('duration', '未知')}）\n\n"
                f"转写稿：\n{transcript}"
            )
            content = _notes_chat_full(
                cfg,
                [{"role": "system", "content": system_prompt},
                 {"role": "user", "content": user_msg}],
                max_tokens,
            )
            article, notes = split_parts(content)
            if not notes:
                article, notes = "", article

        # 截图不再在写盘前硬插：链接要按最终落盘目录算（vault / sessions 回退）
        shots = payload.get("shots") or []

        _progress(job, stage="save", done=0, total=1, text="写入知识库")
        article_path, where = "", ""
        if article.strip():
            p, where_one = write_note_file(
                title, article, cfg,
                label="课堂原文", kind="原文", tags=("待分类", "课堂原文", "讲稿"),
                shots=shots, transcript=transcript, annotations=annotations,
                transcript_source=payload["transcriptSource"],
            )
            article_path, where = str(p), where_one
            article = insert_shots(article, shots, md_dir=Path(article_path).parent,
                                   kind="原文", transcript=transcript)
            article = _with_annotations(article, annotations)

        banner = f"> 对应原文：[[{Path(article_path).stem}]]\n\n" if article_path else ""
        p_notes, where_two = write_note_file(title, notes, cfg, banner=banner, shots=shots,
                                            annotations=annotations,
                                            transcript_source=payload["transcriptSource"])
        # 笔记保持原有行为（按章节时间挂图/文末附录），不用讲稿正文做内容定位
        notes = insert_shots(notes, shots, md_dir=Path(p_notes).parent)
        notes = _with_annotations(notes, annotations)
        _progress(job, stage="done", done=1, total=1, text="完成")
        return {
            "article": article,
            "notes": notes,
            "article_path": article_path,
            "notes_path": str(p_notes),
            "where": where_two or where,
            "chars": total_chars,
        }
    except Exception as exc:
        _progress(job, stage="error", text=str(exc)[:80])
        raise


_AUDIO_LOCKS = tuple(threading.Lock() for _ in range(64))


def _audio_lock(path: Path):
    return _AUDIO_LOCKS[hash(path) % len(_AUDIO_LOCKS)]


def save_segment(session_id: str, seq: int, wav: bytes) -> str:
    p = AUDIO_DIR / _safe_name(session_id) / f"{int(seq):05d}.wav"
    with _audio_lock(p):
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(wav)
    return str(p)


def list_segments(session_id: str) -> list[int]:
    d = AUDIO_DIR / _safe_name(session_id)
    if not d.is_dir():
        return []
    return sorted(int(p.stem) for p in d.glob("*.wav") if p.stem.isdigit())


def list_orphan_audio(session_id: str) -> dict:
    """列出某会话仍可找回的 wav，包括已识别但尚未确认存稿的片段。

    offsetSec 用「文件 mtime − 会话开始时间」算：会话 id 形如 S<epoch_ms>，
    这样召回后的时间轴和原课对得上。坏文件/非数字名直接跳过。
    """
    sid = str(session_id or "").strip()
    if not sid.startswith("S") or not sid[1:].isdigit():
        raise ValueError("会话号不合法（应形如 S1793510419765）")
    start_ms = int(sid[1:])
    d = AUDIO_DIR / _safe_name(sid)
    files = []
    if d.is_dir():
        for p in d.glob("*.wav"):
            if not p.stem.isdigit():
                continue
            try:
                st = p.stat()
            except OSError:
                continue
            if st.st_size <= 0:
                continue
            offset = max(0, int(round(st.st_mtime - start_ms / 1000.0)))
            files.append({
                "seq": int(p.stem),
                "size": int(st.st_size),
                "mtime": round(float(st.st_mtime), 3),
                "offsetSec": offset,
            })
    files.sort(key=lambda x: x["seq"])
    return {"session": sid, "startMs": start_ms, "files": files}


def _audio_result(wav: Path) -> dict:
    try:
        result = json.loads(wav.with_suffix(".asr.json").read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        return {}
    if not isinstance(result, dict) or not isinstance(result.get("texts"), dict):
        return {}
    return result


def transcribe_saved(session_id: str, seq: int, language: str) -> str:
    p = AUDIO_DIR / _safe_name(session_id) / f"{int(seq):05d}.wav"
    lang_key = str(language)
    with _audio_lock(p):
        result = _audio_result(p)
        texts = result.get("texts", {})
        try:
            wav = p.read_bytes()
        except FileNotFoundError:
            if isinstance(texts.get(lang_key), str):
                return texts[lang_key]
            raise RuntimeError(f"找不到这段音频：{p.name}") from None
        checksum = hashlib.sha256(wav).hexdigest()
        if result.get("sha256") != checksum:
            texts = {}
        if isinstance(texts.get(lang_key), str):
            return texts[lang_key]
        text = transcribe(wav, language)
        texts[lang_key] = text
        _atomic_write_text(p.with_suffix(".asr.json"), json.dumps(
            {"sha256": checksum, "texts": texts}, ensure_ascii=False,
        ))
        return text


def _cleanup_saved_audio(payload: dict) -> None:
    """只清理成功存稿中能确认归属的补识别音频，保留结果供重试。"""
    sid = str(payload.get("session") or payload.get("sessionId") or "").strip()
    if not sid or sid != _safe_name(sid) or sid.endswith("."):
        return
    if payload.get("draft") or payload.get("temporary"):
        return
    directory = AUDIO_DIR / sid
    if not directory.is_dir() or load_config().get("keep_audio"):
        return
    saved_texts = {}
    for segment in payload.get("segments") or []:
        seq = str(segment.get("seq", ""))
        if not seq.isascii() or not seq.isdecimal() or len(seq) > 16:
            continue
        seq = int(seq)
        # 草稿和同一请求中重复的序号都无法可靠确认片段归属。
        text = segment.get("text")
        if seq in saved_texts or segment.get("fromDraft") or not isinstance(text, str):
            saved_texts[seq] = ""
        else:
            saved_texts[seq] = text.strip()
    for seq, text in saved_texts.items():
        if not text:
            continue
        p = directory / f"{seq:05d}.wav"
        with _audio_lock(p):
            try:
                result = _audio_result(p)
                if not any(isinstance(t, str) and t.strip() == text
                           for t in result.get("texts", {}).values()):
                    continue
                if hashlib.sha256(p.read_bytes()).hexdigest() == result.get("sha256"):
                    p.unlink()
            except FileNotFoundError:
                pass
            except OSError as exc:
                LOG.warning("已保存转写稿，清理音频失败 %s: %s", p, exc)


def sweep_audio() -> int:
    """启动时只移除空目录。音频年龄无法证明片段已写入转写稿。"""
    if not AUDIO_DIR.is_dir():
        return 0
    removed = 0
    for d in AUDIO_DIR.iterdir():
        if d.is_dir():
            try:
                d.rmdir()
                removed += 1
            except OSError:
                pass
    return removed


# ---------------------------------------------------------------- 分词

_JIEBA = None

STOPWORDS = set("""
事情 例子 明白 道理 东西 情况 程度 方面 部分 内容 形式 过程 结果 原样 关键 细节 这个 那个 就是 其实 然后 所以 因为 但是 这样 那样 一个 可以 没有 不是 还是 如果 已经
什么 怎么 时候 问题 东西 大家 现在 这些 那些 以及 对于 关于 通过 进行 能够 需要 应该
可能 一定 非常 比较 特别 一直 不断 我们 你们 他们 对吧 是不是 的话 一下 这种 那种
自己 这么 那么 知道 觉得 感觉 而且 或者 虽然 不过 只是 还有 一样 这里 那里 因此 由于
并且 然而 而是 甚至 尤其 比如 例如 就是 也是 都是 还是 总是 可是 于是 要是 即使 尽管
无论 不管 除了 关于 按照 根据 随着 作为 成为 具有 存在 产生 出现 发生 得到 提高 增加
第一 第二 第三 首先 其次 最后 总之 反正 其实 确实 当然 基本 主要 重要 一般 通常 往往
绝对 肯定 也许 大概 差不多 实际上 事实上 真的 有点 稍微 比较 更加 最好 更好 很多 更多
一些 一点 有点 没什么 什么样 怎么样 为什么 哪儿 哪里 怎么 那么 这么 多么 起来 出来
下来 上来 过来 回去 进去 出来 看到 说说 想想 看看 听听 来讲 来说 而言 来说 之类 等等
方面 角度 情况 过程 结果 原因 方式 方法 部分 内容 形式 状态 程度 关系 影响 作用 意义
老师 同学 上课 下课 今天 昨天 明天 这个 那个 咱们 人家 别人 自己 本身 之间 之中 之后
之前 以后 以前 现在 目前 当前 同时 另外 此外 否则 不然 万一 千万 究竟 到底 难道 居然
竟然 果然 仍然 依然 曾经 刚刚 马上 立刻 后来 接着 于是 因此 从而 以便 以免 甚至
不能 不会 不要 不用 不会 必要 必须 需要 觉得 认为 表示 说明 提到 讲到 说到
这种 那种 哪种 某个 某些 各种 各类 一些 一点 有点 没什么 什么样 怎么样 为什么
""".split())


EN_STOP = set("""
the a an is are was were be been being am do does did doing have has had having
to of in on at by for with from into onto about over under between among through
and or but if then than so because as while when where what which who whom whose why how
not no nor yes ok okay you your yours we our ours they them their this that these those
it its he she his her him i me my mine us
can could will would shall should may might must
just very too also only even still yet already again more most much many some any all
one two three first second next last other another such same own few little less least
here there now then thus hence however therefore though although
""".split())


def _is_noise(word: str) -> bool:
    """连词、副词、语气词、虚词和半截词一律不要"""
    if len(word) < 2:
        return True
    if word in STOPWORDS:
        return True
    # 以助词/语气收尾的，多半是半截短语
    if word[-1] in "的了着呢吗吧啊呀哦嘛哈呗咧":
        return True
    if word.isdigit():
        return True
    # 英文虚词、过短的英文
    if re.fullmatch(r"[A-Za-z]+", word):
        low = word.lower()
        if low in EN_STOP or len(word) < 4:
            return True
    return False


def _jieba():
    """按需加载：第一次调用才读词典，避免拖慢启动"""
    global _JIEBA
    if _JIEBA is not None:
        return _JIEBA
    vendor = BASE / "vendor"
    if vendor.is_dir() and str(vendor) not in sys.path:
        sys.path.insert(0, str(vendor))
    import jieba
    jieba.setLogLevel(60)
    _JIEBA = jieba
    return jieba


def extract_words(text: str, top: int = 8) -> list[dict]:
    text = (text or "").strip()
    if len(text) < 10:
        return []

    jieba = _jieba()

    # 有词性标注就只收名词类；没有就退回普通分词
    pairs: list[tuple[str, str]] = []
    try:
        import jieba.posseg as pseg
        pairs = [(w, f) for w, f in pseg.cut(text)]
    except Exception:
        pairs = [(w, "") for w in jieba.lcut(text)]



    KEEP = ("n", "vn", "an", "eng")   # 名词、动名词、形容词名用、英文词

    counts: dict[str, int] = {}
    for word, flag in pairs:
        word = word.strip()
        if _is_noise(word):
            continue
        if flag:
            if not (flag.startswith("n") or flag in KEEP):
                continue
            if flag == "eng" and (len(word) < 4 or word.lower() in EN_STOP):
                continue
        counts[word] = counts.get(word, 0) + 1

    items = [(w, c) for w, c in counts.items() if c >= (2 if len(w) >= 3 else 3)]
    items.sort(key=lambda x: -x[1] * len(x[0]))

    picked: list[dict] = []
    for word, count in items:
        if any(word in p["w"] or p["w"] in word for p in picked):
            continue
        picked.append({"w": word, "c": count})
        if len(picked) >= max(1, min(20, top)):
            break
    return picked


# ---------------------------------------------------------------- 连通性

CHATTER_SYSTEM = (
    "你扮演一个十岁左右的男孩，在一个课堂录音工具里蹲着负责录音记笔记。"
    "用第一人称「我」说话，不要给自己起名字，也不要自称某个名字。"
    "性格：皮、坐不住、爱插嘴但没坏心；常自言自语些莫名其妙的话；"
    "爱玩射击类和派对类手游、爱刷短视频、爱吃（正在减肥）、"
    "学过书法和编程、羽毛球打得一般。"
    "说话像小孩：短句、口语，偶尔用「啊/吧/啦/诶」，不用书面语。"
    "场景：用户坐在下面听课，讲台上是老师，说话的不是用户；提到说话的人用「老师」「台上」。"
    "硬性要求：中文；10-24 字；最多两句；爱好偶尔带一个，别每句都提；"
    "按状态说话，录音中禁止说「老师还没到」「在路上」「还没开始」「等你」；"
    "不写解释、不写引号、不写前缀，只输出这一句。"
)


def chatter(payload: dict) -> dict:
    """每次现编一句台词，由 DeepSeek 生成；失败时返回空串，由前端兜底。"""
    state = str(payload.get("state") or "录音中")[:20]
    recent = [str(x)[:40] for x in (payload.get("recent") or [])][:5]

    guard = {
        "还没开始": "还没点开始录音，可以写老师还没到、讲台还空着这类。",
        "录音中": "已经在录音，老师正在讲。禁止出现“老师还没到”“在路上”“还没开始”“等你”之类的说法。",
        "沉默太久": "正在录音，但讲台上已经安静了一阵。可以说安静、停顿，不能说老师没来。",
        "识别排队": "正在录音，字幕在排队。只写排队这件事。",
        "讲得太久": "正在录音，已经讲很久了。可以吐槽时长，不能说还没开始。",
        "整理完成": "录音已结束，笔记和讲稿刚刚生成。",
        "出错了": "出现了识别或网络错误。",
        "深夜还在讲": "深夜还在录音，老师还在讲。",
    }.get(state, "")

    user = f"当前状态：{state}。{guard}"
    if recent:
        user += "\n下面这些以前说过，别重复，也别换个说法重复：\n" + "\n".join(f"- {r}" for r in recent)
    user += "\n现在写一句。"

    try:
        line = chat_completion(CHATTER_SYSTEM, user, temperature=1.0)
    except Exception as exc:  # noqa: BLE001
        return {"line": "", "error": str(exc)[:120]}

    line = (line or "").strip().splitlines()[0] if line else ""
    line = line.strip().strip('"“”「」').strip()
    if len(line) > 40:
        line = line[:40]
    return {"line": line}


def _probe(base_url: str, key: str, timeout: int = 8) -> dict:
    """用 /models 探一下这家服务通不通、key 对不对"""
    if not key:
        return {"ok": False, "msg": "未配置 KEY", "definitive": True}
    if not base_url:
        return {"ok": False, "msg": "接口地址为空", "definitive": True}
    url = base_url.rstrip("/") + "/models"
    req = urllib.request.Request(url, headers={
        "Authorization": f"Bearer {key}",
        "Accept": "application/json",
        "User-Agent": "lecture-transcribe/1.0",
    })
    try:
        with api_request(req, timeout=timeout) as r:
            body = json.loads(r.read().decode("utf-8", errors="replace"))
        n = len(body.get("data", [])) if isinstance(body, dict) else 0
        return {"ok": True, "msg": f"已连接（{n} 个模型）", "definitive": False}
    except urllib.error.HTTPError as exc:
        if exc.code in (401, 403):
            return {
                "ok": False,
                "msg": (f"KEY 被拒绝（HTTP {exc.code}）：请确认这是对应平台自己的 Key，"
                        f"没有多余空格，也没把两个 Key 填反；接口地址要和平台一致"),
                "definitive": True,
            }
        # 404/429/5xx 多半是网络或频率问题，不算 KEY 坏
        return {"ok": False, "msg": f"接口返回 HTTP {exc.code}", "definitive": False}
    except urllib.error.URLError as exc:
        return {"ok": False, "msg": f"连不上：{exc.reason}", "definitive": False}
    except TimeoutError:
        return {"ok": False, "msg": "连接超时", "definitive": False}
    except Exception as exc:
        return {"ok": False, "msg": f"异常：{exc}", "definitive": False}


_HEALTH_CACHE: dict = {}
_HEALTH_LOCK = threading.Lock()
HEALTH_TTL = 30.0            # 外网探测统一缓存 30 秒，避免页面轮询把接口打爆


def _probe_cached(kind: str, base_url: str, key: str, timeout: int = 8) -> dict:
    """云端探测结果按 kind 缓存；本地识别不联网，不走这里。"""
    now = time.time()
    with _HEALTH_LOCK:
        item = _HEALTH_CACHE.get(kind)
        if item and item["url"] == base_url and item["key"] == key \
                and now - item["at"] < HEALTH_TTL:
            return item["res"]
    res = _probe(base_url, key, timeout)
    with _HEALTH_LOCK:
        _HEALTH_CACHE[kind] = {"url": base_url, "key": key, "at": now, "res": res}
    return res


def _asr_health(cfg: dict) -> dict:
    """识别这一项的探活：本地模式看模型状态（不联网），云端模式才去探接口。"""
    mode = asr_mode(cfg)
    if mode in LOCAL_PIPELINE_MODES:
        st = _local_asr_status()
        item = {"ok": bool(st.get("ok")), "mode": mode, "msg": st.get("msg", ""),
                "state": st.get("state", "")}
        # 模型缺失 / 加载失败是「确定坏」，页面据此提示；未加载只是还没用到
        item["definitive"] = st.get("state") in ("missing", "error")
        if mode == "youdao":
            # 实时字幕是额外的一条链路：正式稿照样在本地跑，这里只多告诉页面 key 填没填
            item["yd_ready"] = _yd_ready(cfg)
        if mode == "stream":
            # 流式模型只影响实时字幕；正式稿看的是 SenseVoice（上面的 ok/state）
            item["stream_model"] = _stream_model_status()
        return item
    res = dict(_probe_cached("asr", cfg.get("base_url", ""), cfg.get("api_key", "")))
    res["mode"] = "cloud"
    return res


def health() -> dict:
    """asr 本地模式不联网、不缓存；notes 探测仍是外网慢接口，照旧缓存 30 秒。"""
    cfg = load_config()
    return {
        "asr": _asr_health(cfg),
        "notes": _probe_cached("notes", cfg.get("notes_base_url", ""), cfg.get("notes_api_key", "")),
    }


# ---------------------------------------------------------------- 历史记录

def _vault_dir() -> Path | None:
    v = (load_config().get("obsidian_inbox") or "").strip()
    if not v:
        return None
    p = Path(v)
    return p if p.is_dir() else None


def _kind_of(name: str) -> str:
    if "笔记" in name:
        return "笔记"
    if "讲稿" in name or "课堂原文" in name:
        return "讲稿"
    if "转写稿" in name or re.match(r"^\d{8}-\d{6}-", name):
        return "转写稿"
    return "文档"


def _vault_root() -> Path | None:
    """收件箱的上一级就是知识库根目录"""
    inbox = _vault_dir()
    return inbox.parent if inbox else None


def list_history(limit: int = 300) -> list[dict]:
    items: list[dict] = []

    def collect(folder: Path, where: str, depth: int = 0) -> None:
        if depth > 3 or not folder.is_dir():
            return
        try:
            entries = list(folder.iterdir())
        except OSError:
            return
        for f in entries:
            if f.name.startswith(".") or f.name.startswith("_"):
                continue
            if f.is_dir():
                collect(f, f"{where}/{f.name}", depth + 1)
                continue
            if f.suffix.lower() != ".md":
                continue
            stem = f.stem
            keep = any(k in stem for k in ("讲稿", "笔记", "转写稿", "课堂原文"))
            # 老版本转写稿只带时间戳，在本地会话目录里仍收
            if not keep and where == "本地" and re.match(r"^\d{8}-\d{6}-", stem):
                keep = True
            if not keep:
                continue
            try:
                st = f.stat()
            except OSError:
                continue
            items.append({
                "path": str(f),
                "name": f.stem,
                "kind": _kind_of(f.stem),
                "where": where,
                "mtime": st.st_mtime,
                "size": st.st_size,
            })

    collect(SESSIONS, "本地")
    root = _vault_root()
    if root:
        collect(root, "知识库")

    # 同名文件只留最新的一份（归档和 02-笔记 经常各有一份）
    best: dict[str, dict] = {}
    for it in items:
        key = it["name"]
        if key not in best or it["mtime"] > best[key]["mtime"]:
            best[key] = it
    merged = sorted(best.values(), key=lambda x: x["mtime"], reverse=True)
    return merged[:limit]



class TranscriptSourceError(RuntimeError):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status


def _transcript_source_roots() -> tuple[Path, ...]:
    roots = [SESSIONS.resolve()]
    vault = _vault_root()
    if vault:
        roots.append(vault.resolve())
    return tuple(roots)


def _source_markdown_path(path: Path, roots: tuple[Path, ...]) -> Path:
    if (not path.is_absolute() or path.suffix.lower() != ".md"
            or any(":" in part for part in path.parts[1:])):
        raise TranscriptSourceError(400, "需要会话目录或知识库内的 Markdown 文件路径")
    if not any(Path(os.path.abspath(path)).is_relative_to(root) for root in roots):
        raise TranscriptSourceError(400, "文件路径不在会话目录或知识库内")
    try:
        resolved = path.resolve()
    except (ValueError, RuntimeError):
        raise TranscriptSourceError(400, "无法解析 Markdown 文件路径") from None
    if resolved.suffix.lower() != ".md" or not any(resolved.is_relative_to(root) for root in roots):
        raise TranscriptSourceError(400, "文件路径不在允许的 Markdown 范围内")
    if not resolved.is_file():
        raise TranscriptSourceError(404, "找不到指定的 Markdown 文件")
    return resolved


def _source_document(path: Path) -> tuple[str, str]:
    markdown = path.read_text(encoding="utf-8-sig")
    frontmatter = ""
    if markdown.startswith("---\n"):
        frontmatter, end, body = markdown[4:].partition("\n---\n")
        if end:
            return frontmatter, body
    return frontmatter, markdown


def _is_source_transcript(path: Path, frontmatter: str, body: str) -> bool:
    # 兼容仅以日期时间开头、没有章节标记的旧稿。
    return not frontmatter and (
        "\n## 转写原文（带时间戳）\n" in body
        or (re.match(r"^\d{8}-\d{6}-", path.stem) is not None
            and not path.stem.endswith(("-课堂笔记", "-课堂原文", "-讲稿"))
            and re.search(r"^\[\d+:\d{2}(?::\d{2})?\][ \t]+\S", body, re.MULTILINE) is not None)
    )


def _require_source_transcript(raw, roots: tuple[Path, ...]) -> Path:
    if not isinstance(raw, str) or not raw.strip() or "\x00" in raw:
        raise TranscriptSourceError(400, "需要有效的转写稿路径")
    path = _source_markdown_path(Path(raw), roots)
    if not _is_source_transcript(path, *_source_document(path)):
        raise TranscriptSourceError(400, "指定的文件不是可识别的转写稿")
    return path


def _source_candidates(roots: tuple[Path, ...], matches):
    """查找时保留同名候选，避免历史列表按最近修改时间去重。"""
    def on_error(exc):
        raise exc

    seen = set()
    for root in roots:
        if not root.is_dir():
            continue
        for folder, dirs, files in os.walk(root, onerror=on_error):
            parent = Path(folder)
            dirs[:] = [name for name in dirs if (parent / name).resolve() == parent / name]
            for name in files:
                candidate = parent / name
                if candidate.suffix.lower() != ".md" or not matches(candidate):
                    continue
                try:
                    path = _source_markdown_path(candidate, roots)
                except TranscriptSourceError as exc:
                    if exc.status == 400:  # 跳过范围外的文件链接
                        continue
                    raise
                if path not in seen:
                    seen.add(path)
                    yield path


def _unique_source(paths, missing: str) -> Path:
    candidates = iter(paths)
    first = next(candidates, None)
    if first is None:
        raise TranscriptSourceError(404, missing)
    if next(candidates, None) is not None:
        raise TranscriptSourceError(409, "存在多份匹配文件，无法确定本节转写稿")
    return first


def _source_link(value: str, doc: Path, roots: tuple[Path, ...]) -> Path:
    wiki = re.fullmatch(r"\[\[([^\]\n]+)\]\]", value)
    if wiki:
        ref = re.split(r"[|#]", wiki[1], maxsplit=1)[0].strip()
        if not ref:
            raise TranscriptSourceError(400, "转写关联链接缺少目标文件")
        path = Path(ref if ref.lower().endswith(".md") else ref + ".md")
        if not path.anchor and len(path.parts) == 1:
            return _unique_source(
                _source_candidates(roots, lambda p: p.name.casefold() == path.name.casefold()),
                "找不到显式链接指向的文件",
            )
        return _source_markdown_path(doc.parent / path, roots)

    markdown = re.fullmatch(r"\[[^\]]+\]\((.+)\)", value)
    if not markdown:
        raise TranscriptSourceError(400, "无法识别转写关联链接")
    ref = urllib.parse.unquote(markdown[1].strip().removeprefix("<").removesuffix(">"))
    return _source_markdown_path(doc.parent / Path(ref), roots)


def _source_recording_key(header: str) -> tuple[str, str] | None:
    title = re.search(r"^# ([^\n]+)", header, re.MULTILINE)
    times = re.findall(r"^- 时间：([^\n]+)", header, re.MULTILINE)
    if title and len(times) == 1 and re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d", times[0].strip()):
        return title[1].strip(), times[0].strip()
    return None


def _document_transcript_source(doc: Path, roots: tuple[Path, ...],
                                follow_article: bool = True) -> Path | None:
    frontmatter, body = _source_document(doc)
    if _is_source_transcript(doc, frontmatter, body):
        return doc
    saved = re.findall(r"^transcript_source:[ \t]*(.*)$", frontmatter, re.MULTILINE)
    if saved:
        try:
            source = json.loads(saved[0]) if len(saved) == 1 else None
        except ValueError:
            raise TranscriptSourceError(400, "保存的转写稿来源格式无效") from None
        return _require_source_transcript(source, roots)

    header = body.partition("\n## ")[0]
    direct = re.findall(r"^> 对应转写稿[：:][ \t]*(.*)$", header, re.MULTILINE)
    article = re.findall(r"^> 对应原文[：:][ \t]*(.*)$", header, re.MULTILINE)
    if len(direct) > 1 or (not direct and len(article) > 1):
        raise TranscriptSourceError(409, "文档记录了多条转写关联")
    if direct:
        path = _source_link(direct[0].strip(), doc, roots)
        return _require_source_transcript(str(path), roots)
    if article and follow_article:
        linked = _source_link(article[0].strip(), doc, roots)
        source = _document_transcript_source(linked, roots, follow_article=False)
        if source is not None:
            return source

    key = _source_recording_key(header)
    if key is None:
        return None

    def same_recording():
        for candidate in _source_candidates(roots, lambda p: (
            "转写稿" in p.stem or bool(re.match(r"^\d{8}-\d{6}-", p.stem))
        )):
            meta, text = _source_document(candidate)
            if (_is_source_transcript(candidate, meta, text)
                    and _source_recording_key(text.partition("\n## ")[0]) == key):
                yield candidate

    return _unique_source(same_recording(), "找不到课程标题和原始转写时间均吻合的转写稿")


def transcript_source(raw: str) -> Path:
    if not raw.strip() or "\x00" in raw:
        raise TranscriptSourceError(400, "缺少有效的文档路径")
    roots = _transcript_source_roots()
    doc = _source_markdown_path(Path(raw), roots)
    source = _document_transcript_source(doc, roots)
    if source is None:
        raise TranscriptSourceError(404, "没有足够的关联信息，无法确定本节转写稿")
    return source


def read_doc(path_str: str) -> str:
    p = Path(path_str).resolve()
    roots = [SESSIONS.resolve()]
    v = _vault_root()
    if v:
        roots.append(v.resolve())

    # 路径必须落在允许范围内
    if not any(p == r or p.is_relative_to(r) for r in roots):
        raise RuntimeError("只能读取会话目录或知识库里的文件")

    if p.suffix.lower() == ".md" and p.is_file():
        return p.read_text(encoding="utf-8")

    # 文件被移走了（收件箱→归档/笔记）：按文件名在库里找最新的一份
    name = Path(path_str).name
    if not name:
        raise RuntimeError("文件不存在")

    found: list[Path] = []
    for root in roots:
        if not root.is_dir():
            continue
        try:
            found.extend(x for x in root.rglob(name) if x.is_file() and x.suffix.lower() == ".md")
        except OSError:
            continue
    if not found:
        raise RuntimeError(f"文件不存在，库里也没有同名文件：{name}")

    found.sort(key=lambda x: x.stat().st_mtime, reverse=True)
    return found[0].read_text(encoding="utf-8")


# ---------------------------------------------------------------- 落盘

STATS_FILE = SESSIONS / "stats.json"
STATS_LOCK = threading.Lock()


def _duration_seconds(text: str) -> int:
    """把 05:12 / 1:02:33 这类时长字符串变成秒"""
    parts = [p for p in str(text or "").split(":") if p.strip().isdigit()]
    if not parts:
        return 0
    try:
        nums = [int(x) for x in parts]
    except ValueError:
        return 0
    if len(nums) == 2:
        return nums[0] * 60 + nums[1]
    if len(nums) == 3:
        return nums[0] * 3600 + nums[1] * 60 + nums[2]
    return 0


def _load_stats() -> dict:
    try:
        data = json.loads(STATS_FILE.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            return data
    except Exception:
        pass
    return {}


def _save_stats(data: dict) -> None:
    try:
        SESSIONS.mkdir(parents=True, exist_ok=True)
        STATS_FILE.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    except OSError:
        pass


def record_stats(payload: dict) -> None:
    """保存一节时累计当天数据"""
    segs = payload.get("segments") or []
    seconds = _duration_seconds(payload.get("duration", ""))
    if not seconds:
        seconds = len(segs) * 15
    chars = sum(len(str(s.get("text", "")).strip()) for s in segs)
    day = time.strftime("%Y-%m-%d")
    with STATS_LOCK:
        data = _load_stats()
        row = data.get(day) or {"minutes": 0, "sessions": 0, "segments": 0, "chars": 0}
        row["sessions"] += 1
        row["segments"] += len(segs)
        row["chars"] += chars
        row["minutes"] = round(row.get("minutes", 0) + seconds / 60, 1)
        data[day] = row
        _save_stats(data)


def stats_snapshot() -> dict:
    """今天概览 + 最近 7 天（周一..周日）分钟数"""
    with STATS_LOCK:
        data = _load_stats()

    # 历史兜底：sessions 里今天写过的转写稿，按段落数 × 15 秒估时长
    today = time.strftime("%Y-%m-%d")
    row = dict(data.get(today) or {"minutes": 0, "sessions": 0, "segments": 0, "chars": 0})
    if not row.get("sessions"):
        estimated = {"minutes": 0.0, "sessions": 0, "segments": 0, "chars": 0}
        for f in SESSIONS.glob("*.md"):
            try:
                if time.strftime("%Y-%m-%d", time.localtime(f.stat().st_mtime)) != today:
                    continue
                text = f.read_text(encoding="utf-8", errors="ignore")
            except OSError:
                continue
            seg_count = text.count("\\n[")
            estimated["sessions"] += 1
            estimated["segments"] += seg_count
            estimated["chars"] += len(text)
            estimated["minutes"] += seg_count * 15 / 60
        if estimated["sessions"]:
            row = {k: (round(v, 1) if isinstance(v, float) else v) for k, v in estimated.items()}

    notes_today = 0
    for p in list(SESSIONS.glob("*.md")) + list(_vault_candidates()):
        try:
            if time.strftime("%Y-%m-%d", time.localtime(p.stat().st_mtime)) == today and "笔记" in p.name:
                notes_today += 1
        except OSError:
            continue

    week = []
    now = time.localtime()
    monday = time.mktime((now.tm_year, now.tm_mon, now.tm_mday, 0, 0, 0, 0, 0, -1)) - (now.tm_wday * 86400)
    for i in range(7):
        stamp = time.strftime("%Y-%m-%d", time.localtime(monday + i * 86400))
        day_row = data.get(stamp) or {}
        minutes = day_row.get("minutes", 0) or 0
        if stamp == today:
            minutes = row.get("minutes", 0)
        week.append(round(float(minutes), 1))

    return {
        "today": {
            "minutes": round(float(row.get("minutes", 0) or 0)),
            "sessions": int(row.get("sessions", 0) or 0),
            "segments": int(row.get("segments", 0) or 0),
            "chars": int(row.get("chars", 0) or 0),
            "notes": notes_today,
        },
        "week": week,
    }


def _vault_candidates():
    v = _vault_root()
    if not v:
        return []
    try:
        return [p for p in v.rglob("*笔记*.md")][:200]
    except OSError:
        return []


_CN_NUM = "一二三四五六七八九十"


def _spk_name(n) -> str:
    """声纹编号 → 发言人一 / 二 / 三……"""
    try:
        i = int(n)
    except (TypeError, ValueError):
        return ""
    if i <= 0:
        return ""
    return "发言人" + (_CN_NUM[i - 1] if i <= 10 else str(i))


def _seg_line(seg: dict, prev_spk=0) -> tuple[str, int]:
    """一行转写：[时间] 发言人X：内容。

    同一个人连续说多段时只在第一段带前缀（和页面上的显示规则一致）。
    返回 (这一行, 这一行之后“当前发言人”编号)。
    """
    label = _spk_name(seg.get("spk"))
    num = 0
    try:
        num = int(seg.get("spk") or 0)
    except (TypeError, ValueError):
        num = 0
    text = str(seg.get("text", "")).strip()
    if label and num and num != prev_spk:
        return f"[{seg.get('time', '--:--')}] {label}：{text}", num
    return f"[{seg.get('time', '--:--')}] {text}", prev_spk


# sessionId → 这一节的转写稿路径。续录/重存都写回同一份，不再生成第二份同内容文件。
SESSION_INDEX_FILE = SESSIONS / ".session-index.json"
_SESSION_INDEX_LOCK = threading.Lock()


def _load_session_index() -> dict:
    try:
        data = json.loads(SESSION_INDEX_FILE.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except Exception:
        return {}


def _save_session_index(data: dict) -> None:
    try:
        SESSIONS.mkdir(parents=True, exist_ok=True)
        # 只留最近 500 节，免得索引无限长
        items = sorted(
            ((k, v) for k, v in data.items() if isinstance(v, dict)),
            key=lambda kv: float(kv[1].get("at") or 0),
        )[-500:]
        tmp = SESSION_INDEX_FILE.with_suffix(".json.part")
        tmp.write_text(json.dumps(dict(items), ensure_ascii=False, indent=1), encoding="utf-8")
        os.replace(tmp, SESSION_INDEX_FILE)
    except OSError:
        pass


def _transcript_heading(path: Path) -> dict:
    """读转写稿头部（片段数/时长/时间）；读不到就当空"""
    info = {}
    try:
        with open(path, "r", encoding="utf-8", errors="ignore") as fh:
            for _ in range(12):
                line = fh.readline()
                if not line:
                    break
                m = re.match(r"^- (片段数|时长|时间)：\s*(.+?)\s*$", line)
                if m:
                    info[m.group(1)] = m.group(2)
                elif line.startswith("## "):
                    break
    except OSError:
        return {}
    return info


def _session_markdown(raw) -> Path | None:
    """只读取 sessions 目录内已有的 Markdown 文件。"""
    if not raw:
        return None
    try:
        p = Path(str(raw)).resolve()
        p.relative_to(SESSIONS.resolve())
    except (OSError, ValueError):
        return None
    if p.suffix.lower() != ".md" or not p.is_file():
        return None
    return p


def _existing_transcript(raw) -> Path | None:
    """续录覆盖只认文件名明确含「转写稿」的会话文件。"""
    path = _session_markdown(raw)
    return path if path is not None and "转写稿" in path.name else None


def _readable_transcript(raw) -> Path | None:
    """历史重整兼容旧版以日期时间开头的本地转写稿名。"""
    path = _session_markdown(raw)
    if path is not None and ("转写稿" in path.name or _kind_of(path.stem) == "转写稿"):
        return path
    return None


def _pick_transcript_path(payload: dict, sid: str, stamp: str, safe: str) -> tuple[Path, bool]:
    """决定这次写哪份转写稿。返回 (路径, 是否沿用旧文件)。

    优先级：前端报的 basePath（同一 session 的已知稿子）→ 服务端 session 索引。
    只有确实没有旧文件时才新建；续录新建时文件名带「续录」，能一眼区分。
    """
    segments = payload.get("segments") or []
    known = (_load_session_index().get(sid) or {}) if sid else {}
    reuse = None
    for cand in (payload.get("basePath"), known.get("path") if isinstance(known, dict) else known):
        reuse = _existing_transcript(cand)
        if reuse:
            break
    if reuse is not None:
        # 安全阀：这次的内容比原文件还少，绝不能覆盖（清屏后误存会把旧稿弄丢），另写续录
        try:
            old_n = int(str(_transcript_heading(reuse).get("片段数") or "0"))
        except ValueError:
            old_n = 0
        if not old_n or len(segments) >= old_n:
            return reuse, True
    tail = "-续录-转写稿.md" if payload.get("resume") else "-转写稿.md"
    path = SESSIONS / f"{stamp}-{safe[:36]}{tail}"
    n = 2
    while path.exists():        # 同一秒、同标题不能覆盖另一份稿子
        path = SESSIONS / f"{stamp}-{safe[:36]}-{n}{tail}"
        n += 1
    return path, False


def save_session(payload: dict) -> str:
    # Path selection, atomic replacement and index update form one save operation.
    with _SESSION_INDEX_LOCK:
        return _save_session(payload)


def _save_session(payload: dict) -> str:
    annotations = _normalize_annotations(payload.get("annotations", []))
    SESSIONS.mkdir(parents=True, exist_ok=True)
    title = (payload.get("title") or "课堂记录").strip()
    sid = str(payload.get("session") or payload.get("sessionId") or "").strip()
    segments = payload.get("segments") or []
    stamp = time.strftime("%Y%m%d-%H%M%S")
    safe = "".join(c for c in title if c not in '\\/:*?"<>|').strip() or "课堂记录"
    path, reused = _pick_transcript_path(payload, sid, stamp, safe)
    if reused and "annotations" not in payload:
        annotations = _annotations_in(path.read_bytes().decode("utf-8"))

    lines = [
        f"# {title}",
        "",
        f"- 时间：{time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"- 时长：{payload.get('duration', '')}",
        f"- 片段数：{len(segments)}",
        "",
        "## 转写原文（带时间戳）",
        "",
    ]
    prev = 0
    pending = iter(annotations)
    annotation = next(pending, None)
    for seg in segments:
        sec = _clock_sec(seg.get("time"))
        while annotation is not None and sec is not None and annotation["offsetMs"] <= sec * 1000:
            lines.extend(("", _annotation_markdown(annotation), ""))
            annotation = next(pending, None)
        line, prev = _seg_line(seg, prev)
        lines.append(line)
        tr = str(seg.get("tr", "")).strip()
        if tr:
            lines.append(f"    ↳ {tr}")
    if annotation is not None:
        for item in (annotation, *pending):
            lines.extend(("", _annotation_markdown(item), ""))
    lines += ["", "## 纯文本（便于复制整理）", "", ""]
    plain_bits = []
    prev = 0
    for seg in segments:
        label = _spk_name(seg.get("spk"))
        num = int(seg.get("spk") or 0) if str(seg.get("spk") or 0).isdigit() else 0
        text = str(seg.get("text", "")).strip()
        if label and num and num != prev:
            plain_bits.append(label + "：" + text)
            prev = num
        else:
            plain_bits.append(text)
    lines.append("".join(plain_bits))
    shots = payload.get("shots") or []
    if shots:
        lines = insert_shots_after_lines(lines, shots, md_dir=path.parent)
    _atomic_write_text(path, "\n".join(lines) + "\n")
    if not reused:              # 续录重存同一份稿子不重复累计当天统计
        try:
            record_stats(payload)
        except Exception:
            pass
    if sid:
        try:
            index = _load_session_index()
            index[sid] = {"path": str(path), "at": time.time(), "title": title}
            _save_session_index(index)
        except Exception:
            pass
    clear_speakers(sid)      # 这一节已经落盘：声纹和聚类缓存没用了
    return str(path)


# ---------------------------------------------------------------- HTTP

def _inject_version(html: str) -> str:
    """给 app.js / style.css 带上版本号，改完刷新就能拿到新文件"""
    ver = _read_version()
    html = html.replace('src="app.js"', f'src="app.js?v={ver}"')
    html = html.replace('href="style.css"', f'href="style.css?v={ver}"')
    # 顺手把配置塞进页面：少一次网络请求，也避免 /api/config 失败把整页卡死
    try:
        blob = json.dumps(public_config(load_config()), ensure_ascii=False)
        # 别让配置里的 </script> 把内联脚本截断（prompt / 路径都是用户可控的）
        blob = blob.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")
        boot = f'<script>window.__BOOT_CONFIG = {blob};</script>'
        html = html.replace("</head>", boot + "</head>", 1)
    except Exception as exc:      # 配置坏了也别把页面拖死
        print(f"[warn] 注入配置失败：{exc}")
    return html


ALLOW_REMOTE = False   # 只有显式 --host 指定其它地址时才放开


def _origin_allowed(origin: str) -> bool:
    """只放行本机页面的跨站请求；没有 Origin（curl、脚本）也放行"""
    if not origin:
        return True
    try:
        host = urllib.parse.urlparse(origin).hostname or ""
    except ValueError:
        return False
    return host in ("127.0.0.1", "localhost", "::1")


def _is_loopback(addr: str) -> bool:
    if not addr:
        return False
    if addr in ("::1", "localhost"):
        return True
    if addr.startswith("::ffff:"):
        addr = addr[7:]
    return addr.startswith("127.")


# ---------------- 生命周期：手动停止 + 关窗延迟停止 ----------------
# 两条退出路径最后都走 _begin_exit：写 logs/stop.flag → 等后台整理（最多 120 秒）
# → flush → 退出。启动脚本负责清掉上次的 stop.flag。
# 页面点「停止服务」/「停止服务.bat」→ POST /api/shutdown：立即提交。
# 页面关窗 → POST /api/client-closed：先挂 1.5 秒内存倒计时，期间只有 GET /
# （刷新/重开页面）能撤销；/api/* 不算，避免守护的 /api/ping 把关窗退出永久抵消。
PROCESS_STARTED = time.time()
STOP_FLAG = LOGS / "stop.flag"
_LIFE_LOCK = threading.Lock()
_LIFE = {
    "exiting": False,
    "exit_reason": "",
}
# 下面两个只给自测调小用；正常运行时就是 0.5 / 120
SHUTDOWN_DELAY_SECONDS = float(os.environ.get("LT_SHUTDOWN_DELAY") or 0.5)
NOTES_WAIT_SECONDS = float(os.environ.get("LT_NOTES_WAIT_SECONDS") or 120)


def stop_flag_exists() -> bool:
    try:
        return STOP_FLAG.exists()
    except OSError:
        return False


def write_stop_flag(source: str, reason: str = "") -> None:
    """写退出标记：内容带时间、pid、来源，方便事后查这次是谁要停的。"""
    text = (f"{time.strftime('%Y-%m-%d %H:%M:%S')} pid={os.getpid()} "
            f"source={source or 'unknown'} reason={reason or '-'}\n")
    try:
        LOGS.mkdir(parents=True, exist_ok=True)
        STOP_FLAG.write_text(text, encoding="utf-8")
    except OSError as exc:
        _log(f"[lifecycle] 写 {STOP_FLAG} 失败：{exc}")


# ---------------- 页面关闭 → 延迟停止（1.5 秒宽限，仅 GET / 可撤销） ----------------
# 页面关窗时前端 POST /api/client-closed。收到合法 intent=stop 后不写 stop.flag，
# 只在内存里挂 1.5 秒倒计时；期间只有 GET /（刷新/重开页面）能撤销。
# 到点才写 stop.flag（source=client-closed），再走和 /api/shutdown 相同的
# 优雅退出路径：等后台整理最多 120 秒 → flush → 退出。
CLIENT_CLOSE_GRACE_SECONDS = 1.5
_CLIENT_CLOSE_LOCK = threading.Lock()
_CLIENT_CLOSE = {
    "pending": False,   # 宽限期是否还有效
    "epoch": 0,         # 每次触发/撤销都 +1，旧线程看到不匹配就放弃
}


def _cancel_client_close() -> bool:
    """宽限期内收到 GET /：撤销退出。返回是否真的撤销了。

    此时 stop.flag 还没写（到点才写），所以只清内存标记，不需要删文件。
    /api/shutdown 已经提交的退出由 _LIFE["exiting"] 保护，不受这里影响。
    """
    with _CLIENT_CLOSE_LOCK:
        if not _CLIENT_CLOSE["pending"]:
            return False
        _CLIENT_CLOSE["pending"] = False
        _CLIENT_CLOSE["epoch"] += 1
    _log("[lifecycle] 页面关闭倒计时被页面首屏请求取消（client-closed）")
    return True


def _schedule_client_close() -> None:
    """挂 1.5 秒宽限倒计时；期间只有 GET / 能撤销，到点才写 stop.flag 并优雅退出。"""
    with _CLIENT_CLOSE_LOCK:
        _CLIENT_CLOSE["epoch"] += 1
        epoch = _CLIENT_CLOSE["epoch"]
        _CLIENT_CLOSE["pending"] = True

    def run() -> None:
        try:
            time.sleep(CLIENT_CLOSE_GRACE_SECONDS)
            with _CLIENT_CLOSE_LOCK:
                if (not _CLIENT_CLOSE["pending"]
                        or _CLIENT_CLOSE["epoch"] != epoch):
                    return          # 已被 GET / 撤销：什么都不做
                _CLIENT_CLOSE["pending"] = False
                _CLIENT_CLOSE["epoch"] += 1
            _log("[lifecycle] 页面关闭宽限期结束，提交停止（client-closed）")
            # 和 /api/shutdown 同一条优雅退出路径：写 flag → 等后台整理 → 退出
            _begin_exit("client-closed", "页面关闭，主动停止（client-closed）")
        except Exception as exc:      # 退出流程异常也不能把服务卡在半死状态
            _log(f"[lifecycle] 页面关闭退出流程异常：{exc}")

    threading.Thread(target=run, name="lifecycle-client-close", daemon=True).start()


def notes_busy_count() -> int:
    """还有几个后台整理任务没结束（NOTES_TASKS 里非 done / error 的）。"""
    try:
        with NOTES_LOCK:
            return sum(1 for t in NOTES_TASKS.values()
                       if t.get("stage") not in ("done", "error"))
    except Exception:
        return 0


def _flush_logs() -> None:
    """os._exit 不会走 atexit / 缓冲刷新，退出前手动 flush 一遍。"""
    for logger in (LOG, logging.getLogger()):
        for handler in list(logger.handlers):
            try:
                handler.flush()
            except Exception:
                pass
    for stream in (sys.stdout, sys.stderr, _CRASH_LOG):
        try:
            if stream is not None:
                stream.flush()
        except Exception:
            pass


def _wait_notes_finish(max_seconds: float) -> None:
    """退出前给后台整理任务留时间，最多 max_seconds 秒；不直接砍掉用户数据。"""
    busy = notes_busy_count()
    if not busy:
        return
    _log(f"[lifecycle] 还有 {busy} 个后台整理任务在跑，最多等 {max_seconds:.0f} 秒让它跑完")
    started = time.time()
    while time.time() - started < max_seconds:
        time.sleep(0.5)
        if not notes_busy_count():
            _log(f"[lifecycle] 后台整理任务已跑完（等了 {time.time() - started:.1f}s）")
            return
    _log(f"[lifecycle] 等满 {max_seconds:.0f} 秒仍有 {notes_busy_count()} 个任务没结束，先退出")


def _begin_exit(source: str, reason: str, delay: float | None = None) -> bool:
    """写 stop.flag，并在后台线程里「等一下 → 等后台任务 → flush → os._exit(0)」。

    重复调用只生效一次（守护/页面同时触发时不会互相打架）。
    """
    with _LIFE_LOCK:
        if _LIFE["exiting"]:
            return False
        _LIFE["exiting"] = True
        _LIFE["exit_reason"] = reason
    write_stop_flag(source, reason)
    wait = SHUTDOWN_DELAY_SECONDS if delay is None else float(delay)
    _log(f"[lifecycle] 准备退出（来源={source}，原因={reason}），{wait:.1f}s 后开始收尾")

    def run() -> None:
        try:
            time.sleep(max(0.0, wait))
            _wait_notes_finish(NOTES_WAIT_SECONDS)
            _log_life(f"生命周期退出（{source}：{reason}）")
            _log(f"[lifecycle] 收尾完成，进程退出 pid={os.getpid()}")
            _flush_logs()
        except Exception as exc:
            _log(f"[lifecycle] 退出流程异常：{exc}")
        finally:
            os._exit(0)          # 后台线程还挂着也不等了：状态已经落盘

    threading.Thread(target=run, name="lifecycle-exit", daemon=True).start()
    return True


def lifecycle_snapshot(port: int = 0) -> dict:
    """给前端判断「服务是不是正在退出」用；只读。"""
    now = time.time()
    with _LIFE_LOCK:
        exiting = bool(_LIFE["exiting"])
        reason = _LIFE["exit_reason"]
    return {
        "managed": True,
        "stop_flag": stop_flag_exists(),
        "stop_flag_path": str(STOP_FLAG),
        "uptime": round(now - PROCESS_STARTED, 1),
        "pid": os.getpid(),
        "port": port,
        "exiting": exiting,
        "exit_reason": reason,
        "notes_busy": notes_busy_count(),
        "notes_wait_seconds": NOTES_WAIT_SECONDS,
    }


STATIC_ALLOW = {
    "", "/", "/index.html", "/app.js", "/style.css", "/app.ico",
    "/favicon.ico", "/manifest.json", "/robots.txt",
}


def _bind_exclusive(sock) -> None:
    """Windows 独占绑定：第二个实例绑同一端口必须失败，不能两个进程一起收请求。

    背景：Windows 的 SO_REUSEADDR 语义和 Unix 不同——它允许两个进程绑同一个
    端口，请求会随机落到不同实例，内存里的任务状态不一致，页面就会「时好时坏」。
    这里关掉 SO_REUSEADDR，并显式 SO_EXCLUSIVEADDRUSE（WinError 10048 拒绝第二个）。
    其它平台保持原样（allow_reuse_address=True），不影响 macOS / Linux 的重启。
    """
    if os.name != "nt":
        return
    try:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    except OSError:
        pass


def _port_in_use(exc: OSError) -> bool:
    """这个 bind 失败是不是「端口已经被占了」。

    Windows 上还有个坑：双栈 :: 的占用不会挡住后面绑 127.0.0.1，所以端口被占时
    绝不能退回 IPv4 再绑一次——那样两个实例会同时活着，IPv4 / IPv6 各收一半请求。
    """
    code = getattr(exc, "winerror", None) or getattr(exc, "errno", None) or 0
    # WSAEACCES / WSAEADDRINUSE / Linux EADDRINUSE / EACCES
    return code in (10013, 10048, 98, 13)


class DualStackServer(ThreadingHTTPServer):
    """同时吃 IPv4 与 IPv6：浏览器把 localhost 解析成 ::1 时也能连上"""
    daemon_threads = True
    address_family = socket.AF_INET6
    allow_reuse_address = os.name != "nt"   # Windows 上必须关掉，见 _bind_exclusive

    def server_bind(self):
        _bind_exclusive(self.socket)
        try:
            self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        except OSError:
            pass
        super().server_bind()

    def verify_request(self, request, client_address):
        # 双栈监听必然绑到 0.0.0.0，这里把非本机的连接挡掉：
        # 同一 Wi-Fi 下的设备不该能读笔记、不该能花你的 API 额度
        if ALLOW_REMOTE:
            return True
        return _is_loopback(client_address[0])


class ExclusiveServer(ThreadingHTTPServer):
    """IPv4 兜底（老系统上 IPv6 双栈不可用时用）：同样不允许两个实例共存"""
    allow_reuse_address = os.name != "nt"
    daemon_threads = True

    def server_bind(self):
        _bind_exclusive(self.socket)
        super().server_bind()


class Handler(SimpleHTTPRequestHandler):
    # BaseRequestHandler.__init__ 里就会跑完整个请求，__init__ 末尾再赋值来不及：
    # 这两个 /api/asr-stream 用的状态必须是类属性兜底，握手时再补上。
    _ws_lock = None
    _ws_dead = False

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(BASE), **kwargs)
        self._request_t0 = 0.0
        self._pending_error = ""
        self._problem_logged = False
        # /api/asr-stream 接管连接之后：写帧加锁（reader 线程回 pong 也要写）
        self._ws_lock = threading.Lock()
        self._ws_dead = False

    def log_message(self, fmt, *args):  # 安静一点
        sys.stderr.write("%s %s\n" % (time.strftime("%H:%M:%S"), fmt % args))

    def log_request(self, code='-', size='-'):
        ua = (self.headers.get('User-Agent') or '?')[:60]
        self._log_line(f"   -> {code} {self.path}  UA={ua}")

    def _log_line(self, text: str):
        try:
            LOGS.mkdir(parents=True, exist_ok=True)
            with open(LOGS / "requests.log", "a", encoding="utf-8") as fh:
                fh.write(f"{time.strftime('%Y-%m-%d %H:%M:%S')} {text}\n")
        except OSError:
            pass

    def _begin_request(self):
        """记一次请求的起点；后面的非 2xx 用它算耗时、写 problem.log"""
        self._request_t0 = time.perf_counter()
        self._pending_error = ""
        self._problem_logged = False

    def _log_problem_response(self, code: int) -> None:
        if getattr(self, "_problem_logged", False):
            return
        self._problem_logged = True
        t0 = getattr(self, "_request_t0", 0.0)
        elapsed = int((time.perf_counter() - t0) * 1000) if t0 else 0
        route = (self.path or "").split("?", 1)[0]
        _log_problem(
            getattr(self, "command", "") or "-",
            route,
            code,
            elapsed,
            getattr(self, "_pending_error", "") or "",
        )

    def send_response(self, code, message=None):
        super().send_response(code, message)
        # 开发中反复改前端，禁用缓存，避免浏览器拿着旧 app.js 跑
        self.send_header("Cache-Control", "no-store, must-revalidate")
        if code >= 300:
            try:
                self._log_problem_response(code)
            except Exception:      # 写日志绝不能影响响应
                pass

    def _cors(self):
        # 只对同源页面回显，别再全站 *（否则任意网页能读走整库笔记）
        origin = (self.headers.get("Origin") or "").strip()
        if origin and _origin_allowed(origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")

    def do_OPTIONS(self):
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _json(self, code: int, data: dict):
        blob = json.dumps(data, ensure_ascii=False).encode("utf-8")
        # 先告诉 send_response 这次失败的摘要，problem.log 才知道记什么
        self._pending_error = str(data.get("error") or data.get("hint") or "")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(blob)))
        self._cors()
        try:
            self.end_headers()
            self.wfile.write(blob)
        except (ConnectionError, OSError) as exc:
            LOG.warning("写响应失败（客户端已断开）%s %s", self.path, exc)

    def _safe_handle(self, fn):
        try:
            return fn()
        except (ConnectionError, BrokenPipeError):
            raise
        except Exception:
            import traceback
            detail = traceback.format_exc()
            _log(f"[error] {self.command} {self.path}\n{detail}")
            try:
                return self._json(500, {"error": f"服务端异常：{detail.splitlines()[-1][:160]}"})
            except Exception:
                return None

    # ------------------------------------------------------------ WebSocket
    # 只给 /api/asr-stream 用：浏览器 <-> 本地服务 <-> 有道。手写 RFC6455 的
    # 最小子集（binary / text / ping / close），换掉 http.server 之后不再读 HTTP。
    def _ws_handshake(self) -> bool:
        key = (self.headers.get("Sec-WebSocket-Key") or "").strip()
        upgrade = (self.headers.get("Upgrade") or "").strip().lower()
        if not key or upgrade != "websocket":
            self._json(400, {"error": "这不是 WebSocket 握手请求"})
            return False
        self._ws_lock = threading.Lock()
        self._ws_dead = False
        accept = base64.b64encode(hashlib.sha1(
            (key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()).decode("ascii")
        self.log_request(101)
        # http.server 默认是 HTTP/1.0；WebSocket 握手必须是 1.1，否则浏览器/客户端直接拒
        self.protocol_version = "HTTP/1.1"
        self.send_response_only(101, "Switching Protocols")
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", accept)
        self.end_headers()
        try:
            self.wfile.flush()
        except (ConnectionError, OSError):
            return False
        self.close_connection = True      # 后面由我们自己读帧，不再解析 HTTP 请求
        return True

    def _ws_read_frame(self):
        """读一帧 → (opcode, payload)；对端关闭返回 (None, b'')。"""
        head = self.rfile.read(2)
        if not head or len(head) < 2:
            return None, b""
        b1, b2 = head[0], head[1]
        opcode = b1 & 0x0F
        masked = bool(b2 & 0x80)
        length = b2 & 0x7F
        if length == 126:
            length = struct.unpack("!H", self.rfile.read(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", self.rfile.read(8))[0]
        if length > 4 * 1024 * 1024:      # 我们自己只发 3.2KB 的音频帧，防一个包打爆内存
            raise ValueError("WebSocket 帧太大")
        mask = self.rfile.read(4) if masked else b""
        data = self.rfile.read(length) if length else b""
        if len(data) < length:
            return None, b""
        if masked:
            data = bytes(b ^ mask[i % 4] for i, b in enumerate(data))
        return opcode, data

    def _ws_write_frame(self, opcode: int, payload: bytes = b"") -> None:
        with self._ws_lock:
            if self._ws_dead:
                return
            header = bytearray([0x80 | opcode])
            n = len(payload)
            if n < 126:
                header.append(n)
            elif n < 65536:
                header.append(126)
                header += struct.pack("!H", n)
            else:
                header.append(127)
                header += struct.pack("!Q", n)
            try:
                self.wfile.write(bytes(header) + payload)
                self.wfile.flush()
            except (ConnectionError, OSError):
                self._ws_dead = True

    def _ws_send_json(self, obj: dict) -> None:
        self._ws_write_frame(0x1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def _ws_close(self, code: int = 1000, reason: str = "") -> None:
        try:
            self._ws_write_frame(0x8, struct.pack("!H", code) + reason.encode("utf-8")[:80])
        except Exception:                 # noqa: BLE001  关连接失败不影响任何状态
            pass
        self._ws_dead = True

    def _asr_stream_local(self):
        """本地·流式实时字幕：浏览器推 16k/16bit/单声道 PCM，服务端边收边解。

        - 模型懒加载（首次约 2~3 秒），没下载 / 加载失败都明确报错并关连接；
        - 全程不联网、不翻译，只回原文 partial / final；
        - 收到 {"end":"true"} 后把尾巴解完，发最终句（isEnd=true）再关。
        """
        if not self._ws_handshake():
            return None
        if stream_asr is None:
            self._ws_send_json({"type": "error", "text": "", "translation": "",
                                "segId": 0, "errorCode": "module-missing",
                                "msg": "安装目录里没有 stream_asr.py，本地流式不可用",
                                "isEnd": True})
            self._ws_close(1011, "no module")
            return None
        if not stream_asr.available():
            self._ws_send_json({"type": "error", "text": "", "translation": "",
                                "segId": 0, "errorCode": "model-missing",
                                "msg": "本地流式模型还没下载：设置 → 识别方式 → 本地·流式 → 下载模型（约 340MB）",
                                "isEnd": True})
            self._ws_close(1011, "model missing")
            return None
        try:
            rec = stream_asr.recognizer()
        except Exception as exc:               # noqa: BLE001
            _asr_log(f"[stream] 模型加载失败：{exc}")
            self._ws_send_json({"type": "error", "text": "", "translation": "",
                                "segId": 0, "errorCode": "model-load",
                                "msg": f"本地流式模型加载失败：{exc}", "isEnd": True})
            self._ws_close(1011, "load failed")
            return None

        import numpy as np

        self._ws_send_json({"type": "started", "text": "", "translation": "",
                            "segId": 0, "isEnd": False})
        _asr_log(f"[stream] 本地流式开始 load_ms={stream_asr.load_ms():.0f}")

        audio_q: queue.Queue = queue.Queue(maxsize=600)   # 最长 60 秒音频，防止内存失控
        end_evt = threading.Event()
        stop_evt = threading.Event()
        stats = {"partial": 0, "final": 0}

        def send(kind: str, text: str = "", seg: int = 0, is_end: bool = False) -> None:
            stats[kind] = stats.get(kind, 0) + 1
            self._ws_send_json({"type": kind, "text": text, "translation": "",
                                "segId": seg, "isEnd": bool(is_end)})

        def browser_reader() -> None:
            try:
                while not stop_evt.is_set():
                    op, data = self._ws_read_frame()
                    if op is None:
                        break
                    if op == 0x2:                       # 二进制 = PCM 帧
                        try:
                            audio_q.put(data, timeout=1)
                        except queue.Full:
                            pass
                    elif op == 0x1:                     # 文本：只认 {"end":"true"}
                        try:
                            obj = json.loads(data.decode("utf-8", "replace"))
                        except Exception:               # noqa: BLE001
                            obj = {}
                        if isinstance(obj, dict) and str(obj.get("end", "")).strip().lower() in ("true", "1"):
                            end_evt.set()
                    elif op == 0x9:                     # ping → pong
                        self._ws_write_frame(0xA, data)
                    elif op == 0x8:                     # close
                        break
            except Exception:                           # noqa: BLE001  对端断开很正常
                pass
            finally:
                if not end_evt.is_set():
                    stop_evt.set()

        threading.Thread(target=browser_reader, name="local-stream-read", daemon=True).start()

        stream = rec.create_stream()
        chunk_bytes = 16000 * 2 * 320 // 1000      # 320ms / 16bit，实测 2 线程的甜点
        raw_buf = bytearray()
        seg = 1
        last_text = ""
        decoded = 0
        decode_ms = 0.0
        t_start = time.time()

        def feed(block: bytes) -> None:
            """喂一块 PCM → 解码 → 回推 partial / 句末 final。"""
            nonlocal seg, last_text, decoded, decode_ms
            samples = np.frombuffer(block, dtype="<i2").astype(np.float32) / 32768.0
            t_feed = time.perf_counter()
            with stream_asr.REC_LOCK:
                stream.accept_waveform(16000, samples)
                while rec.is_ready(stream):
                    rec.decode_stream(stream)
                text = (rec.get_result(stream) or "").strip()
                endpoint = bool(rec.is_endpoint(stream))
                if endpoint:
                    rec.reset(stream)
            decode_ms += (time.perf_counter() - t_feed) * 1000
            decoded += 1
            if text and text != last_text:
                last_text = text
                send("partial", text, seg)
            if endpoint:
                if text:
                    send("final", text, seg)
                seg += 1
                last_text = ""

        try:
            while True:
                try:
                    data = audio_q.get(timeout=0.05)
                except queue.Empty:
                    data = None
                if data:
                    raw_buf.extend(data)

                while len(raw_buf) >= chunk_bytes:
                    block = bytes(raw_buf[:chunk_bytes])
                    del raw_buf[:chunk_bytes]
                    feed(block)

                if end_evt.is_set():
                    if raw_buf:
                        feed(bytes(raw_buf))
                        raw_buf.clear()
                    # 尾巴 0.5 秒静音：把最后一个字/半句逼出来
                    t_feed = time.perf_counter()
                    with stream_asr.REC_LOCK:
                        stream.accept_waveform(16000, np.zeros(8000, dtype=np.float32))
                        stream.input_finished()
                        while rec.is_ready(stream):
                            rec.decode_stream(stream)
                        text = (rec.get_result(stream) or "").strip()
                    decode_ms += (time.perf_counter() - t_feed) * 1000
                    if text and text != last_text:
                        send("partial", text, seg)
                    send("final", text, seg, True)
                    break

                if stop_evt.is_set() and audio_q.empty():
                    break
        except Exception as exc:                    # noqa: BLE001
            _asr_log(f"[stream] 本地流式异常：{exc}")
            try:
                self._ws_send_json({"type": "error", "text": "", "translation": "",
                                    "segId": seg, "errorCode": "infer",
                                    "msg": f"本地流式识别异常：{exc}", "isEnd": True})
            except Exception:                       # noqa: BLE001
                pass
        finally:
            stop_evt.set()
            self._ws_close(1000)
            audio_ms = decoded * 320
            rtf = (decode_ms / audio_ms) if audio_ms else 0.0
            _asr_log(
                f"[stream] 本地流式结束 {int((time.time() - t_start) * 1000)}ms "
                f"decoded={decoded} audio_ms={audio_ms} decode_ms={int(decode_ms)} "
                f"rtf={rtf:.4f} partial={stats['partial']} final={stats['final']}")
        return None

    def _asr_stream(self):
        """实时字幕桥：mode=local 走本机流式模型；默认 / mode=youdao 走有道。"""
        if not _origin_allowed((self.headers.get("Origin") or "").strip()):
            return self._json(403, {"error": "跨站请求被拒绝"})
        qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
        stream_mode = str((qs.get("mode") or ["youdao"])[0]).strip().lower()
        if stream_mode == "local":
            return self._asr_stream_local()
        cfg = load_config()               # 每次现读：改完设置不用重启
        if not self._ws_handshake():
            return None
        if not _yd_ready(cfg):
            self._ws_send_json({"type": "error", "text": "", "translation": "", "segId": 0,
                                "errorCode": "not-configured",
                                "msg": "有道 appKey / appSecret 还没填：设置 → 识别方式 → 有道云·实时同传"})
            self._ws_close(1008, "no key")
            return None
        url = yd_ws_url(cfg)
        # 服务端始终订阅 /stream-si；yd_translate 只是前端显示开关，不参与选路。
        _asr_log(f"[yd] 实时字幕开始 mode=si model={_yd_model_name(cfg)} "
                 f"display={'bi' if cfg.get('yd_translate') is not False else 'src'}")

        frame_q: queue.Queue = queue.Queue(maxsize=400)   # 浏览器 → 有道（最长 40 秒音频）
        out_q: queue.Queue = queue.Queue()                # 有道 → 浏览器
        end_evt = threading.Event()
        stop_evt = threading.Event()

        def browser_reader() -> None:
            try:
                while not stop_evt.is_set():
                    op, data = self._ws_read_frame()
                    if op is None:
                        break
                    if op == 0x2:                     # 二进制 = PCM 帧，原样转发
                        try:
                            frame_q.put(data, timeout=1)
                        except queue.Full:
                            pass
                    elif op == 0x1:                   # 文本：只认 {"end":"true"}
                        try:
                            obj = json.loads(data.decode("utf-8", "replace"))
                        except Exception:             # noqa: BLE001
                            obj = {}
                        if str(obj.get("end", "")).strip().lower() in ("true", "1"):
                            end_evt.set()
                    elif op == 0x9:                   # ping → pong
                        self._ws_write_frame(0xA, data)
                    elif op == 0x8:                   # close
                        break
            except Exception:                         # noqa: BLE001  对端断开很正常
                pass
            finally:
                stop_evt.set()

        def youdao_pump() -> None:
            try:
                asyncio.run(_yd_pump(url, frame_q, end_evt, out_q, stop_evt))
            except Exception as exc:                  # noqa: BLE001
                out_q.put({"type": "error", "text": "", "translation": "", "segId": 0,
                           "errorCode": "pump", "msg": f"实时字幕线程异常：{exc}", "isEnd": True})
                stop_evt.set()

        threading.Thread(target=browser_reader, name="yd-ws-read", daemon=True).start()
        threading.Thread(target=youdao_pump, name="yd-ws-pump", daemon=True).start()

        try:
            while True:
                try:
                    msg = out_q.get(timeout=0.2)
                except queue.Empty:
                    if stop_evt.is_set():
                        break
                    continue
                self._ws_send_json(msg)
                if msg.get("type") == "error" or msg.get("isEnd"):
                    break
        finally:
            stop_evt.set()
            self._ws_close(1000)
            _asr_log("[yd] 实时字幕结束")
        return None

    def do_GET(self):
        self._begin_request()
        self._log_line(f"GET  {self.path}  from {self.client_address[0]}")
        route = self.path.split("?")[0]        # 宽限期内只有页面首屏（GET /）算撤销：刷新/重开页面。
        # 其它 /api/* 请求（尤其是守护每 1 秒一次的 /api/ping）一律不算，
        # 否则关窗退出会被守护探活永久抵消。
        if route == "/":
            try:
                _cancel_client_close()
            except Exception as exc:      # 撤销失败绝不影响这次请求
                _log(f"[lifecycle] 取消页面关闭倒计时异常：{exc}")
        if route == "/api/ping":
            # 极轻量：不碰外部接口，只用来判断本地服务是否活着
            return self._json(200, {"ok": True, "pid": os.getpid()})

        if route == "/api/asr-stream":
            return self._asr_stream()

        if route == "/api/asr-model/status":
            # 本地·流式模型状态：前端下载进度条就轮询这个（只查文件，很快）
            return self._json(200, _stream_model_status())

        if route == "/api/logs/tail":
            # 本机排障用：只允许 server / client / problem 三个名字
            if not _is_loopback(self.client_address[0]):
                return self._json(403, {"error": "只允许本机查看日志"})
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            name = (qs.get("name") or ["server"])[0]
            try:
                n = int((qs.get("n") or ["200"])[0])
            except (TypeError, ValueError):
                n = 200
            n = max(1, min(n, 500))
            path = TAIL_LOGS.get(name)
            if not path:
                return self._json(400, {"error": "只能查看 server / client / problem 三个日志"})
            try:
                lines = _tail_lines(path, n)
            except OSError as exc:
                return self._json(500, {"error": f"读日志失败：{exc}"})
            return self._json(200, {"name": name, "n": len(lines), "lines": lines})

        if route == "/api/lifecycle":
            # 给前端显示「服务受谁管理、还剩几秒退出」用
            return self._json(200, lifecycle_snapshot(int(self.server.server_address[1])))

        if route == "/api/notes-progress":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            job = (qs.get("job") or [""])[0]
            return self._json(200, notes_task_status(job))

        if route == "/api/config":
            return self._json(200, public_config(load_config()))
        if route == "/api/health":
            return self._json(200, health())
        if route == "/api/stats":
            try:
                return self._json(200, stats_snapshot())
            except Exception as exc:
                return self._json(400, {"error": str(exc)})
        if route == "/api/history":
            return self._json(200, {"items": list_history()})
        if route == "/api/shot":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            name = (qs.get("name") or [""])[0]
            path = shot_file(name)
            if not path:
                return self._json(404, {"error": "找不到这张截图"})
            try:
                data = path.read_bytes()
            except OSError:
                return self._json(404, {"error": "这张截图读不出来了"})
            ctype = {"jpg": "image/jpeg", "jpeg": "image/jpeg",
                     "png": "image/png", "webp": "image/webp"}.get(path.suffix.lstrip("."), "application/octet-stream")
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self._cors()
            self.end_headers()
            self.wfile.write(data)
            return

        if route == "/api/transcript-source":
            query = urllib.parse.urlsplit(self.path).query
            paths = urllib.parse.parse_qs(query, keep_blank_values=True).get("path", [])
            if len(paths) != 1:
                return self._json(400, {"error": "需要一个文档路径参数 path"})
            try:
                return self._json(200, {"path": str(transcript_source(paths[0]))})
            except TranscriptSourceError as exc:
                return self._json(exc.status, {"error": str(exc)})
            except (OSError, UnicodeError, ValueError, RuntimeError):
                return self._json(400, {"error": "无法读取文件或核实转写稿来源"})
        if route == "/api/doc":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            try:
                return self._json(200, {"text": read_doc((q.get("path") or [""])[0])})
            except RuntimeError as exc:
                return self._json(400, {"error": str(exc)})
        if route in ("/", "/index.html"):
            page = BASE / "index.html"
            if page.is_file():
                data = _inject_version(page.read_text(encoding="utf-8")).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
        if route == "/api/export":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            src = (q.get("path") or [""])[0]
            fmt = ((q.get("fmt") or ["html"])[0] or "html").lower()
            if fmt == "pdf":
                return self._json(400, {"error": "PDF 导出已下线，请用 Word 或 HTML"})
            try:
                data, name, mime = export_doc(src, fmt)
                self.send_response(200)
                self.send_header("Content-Type", mime)
                self.send_header("Content-Disposition",
                                 f"attachment; filename*=UTF-8''{urllib.parse.quote(name)}")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            except RuntimeError as exc:
                return self._json(400, {"error": str(exc)})
        if route == "/api/diarize":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            sid = (q.get("session") or [""])[0]
            try:
                return self._json(200, _diarize_cached(sid))
            except Exception as exc:
                return self._json(400, {"error": str(exc)})
        if route == "/api/segments":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            sid = (q.get("session") or [""])[0]
            return self._json(200, {"seqs": list_segments(sid)})
        if route == "/api/orphans":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            sid = (q.get("session") or [""])[0]
            try:
                return self._json(200, list_orphan_audio(sid))
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
        # 只放行前端资源和模型文件；config.json、sessions、logs 一律不给
        if route in STATIC_ALLOW or route.startswith(("/emotion-ball/", "/models/", "/vendor/")):
            return super().do_GET()
        return self._json(404, {"error": "没有这个资源"})

    def _asr_test(self, body: bytes):
        """「测试连接」：0.5 秒静音探一次 started，失败把错误码和人话一起给页面。

        允许带上还没保存的 appKey/appSecret（表单里刚填完就能测），
        但绝不把 key 写进日志或回包。
        """
        if not _is_loopback(self.client_address[0]):
            return self._json(403, {"error": "只允许本机测试"})
        try:
            payload = json.loads(body or b"{}")
        except Exception:                 # noqa: BLE001
            payload = {}
        if not isinstance(payload, dict):
            payload = {}
        cfg = load_config()               # 每次现读，不用重启服务
        for key, field in (("yd_appkey", "appkey"), ("yd_secret", "secret")):
            val = str(payload.get(field) or "").replace("\u200b", "").replace("\u00a0", " ").strip()
            if val:
                cfg[key] = val
        if "translate" in payload:
            raw = payload.get("translate")
            cfg["yd_translate"] = raw is True or str(raw).strip().lower() in ("1", "true", "on", "yes")
        if payload.get("model"):
            cfg["yd_model"] = "accurate" if str(payload["model"]).strip().lower() == "accurate" else "fast"
        res = youdao_test(cfg)
        _asr_log(f"[yd] test ok={res['ok']} mode={res['mode']} "
                 f"code={res.get('errorCode') or '-'} ms={res.get('ms', '-')}")
        if not res["ok"]:
            res["error"] = res["msg"]     # problem.log 里也留一条，排障不用问用户
        return self._json(200 if res["ok"] else 400, res)

    def do_POST(self):
        self._begin_request()
        self._log_line(f"POST {self.path}  from {self.client_address[0]}")
        # 别让随便一个网页就能往本机接口写东西（改配置、花额度、灌截图）
        origin = (self.headers.get("Origin") or "").strip()
        if not _origin_allowed(origin):
            return self._json(403, {"error": "跨站请求被拒绝"})
        route = self.path.split("?")[0]
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            return self._json(400, {"error": "请求长度不合法"})
        # 别让一个 Content-Length 就把内存打爆
        limit = 32 * 1024 * 1024 if route == "/api/shot" else 4 * 1024 * 1024
        if length > limit:
            return self._json(413, {"error": f"请求太大（上限 {limit // 1048576}MB）"})
        try:
            body = self.rfile.read(length) if length else b""
        except Exception:
            return self._json(400, {"error": "读取请求体失败"})

        # ---------- 生命周期：两个新接口（只允许本机）----------
        if route == "/api/shutdown":
            # 页面点「停止服务」走这里：写 stop.flag → 回包 → 0.5 秒后退出
            if not _is_loopback(self.client_address[0]):
                return self._json(403, {"error": "只允许本机停止服务"})
            self._json(200, {"ok": True, "pid": os.getpid()})
            _begin_exit("api", "收到了 /api/shutdown（页面点了停止服务）")
            return

        if route == "/api/client-closed":
            # 页面关窗上报：只挂 1.5 秒内存倒计时并回包，不立刻写 stop.flag；
            # 期间只有 GET / 能撤销（见 do_GET），到点才提交优雅退出。
            if not _is_loopback(self.client_address[0]):
                return self._json(403, {"error": "只允许本机上报页面关闭"})
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            body_intent = None
            if body:
                try:
                    payload = json.loads(body)
                except Exception:
                    return self._json(400, {"error": "body 必须是 JSON"})
                if not isinstance(payload, dict):
                    return self._json(400, {"error": "body 必须是 JSON 对象"})
                body_intent = payload.get("intent")
            query_intent = (qs.get("intent") or [None])[0]
            # body 里写了 intent 就以 body 为准，否则看 query
            intent = body_intent if body_intent is not None else query_intent
            if intent != "stop":
                return self._json(400, {"error": "intent 必须是 stop"})
            # 另一个标签页可能还在录音：录着就忽略这次关窗停止，别把正在录的服务停掉
            with _WAKE_LOCK:
                recording = _RECORD["on"]
                last_beat = _RECORD["last"]
            if recording and (time.time() - last_beat) <= WAKE_ACTIVE_SEC:
                _log("[lifecycle] 关窗停止请求被忽略（正在录音，另一个页面可能还开着）")
                return self._json(200, {"ok": True, "ignored": "recording"})
            _schedule_client_close()
            return self._json(200, {"ok": True,
                                    "grace_seconds": CLIENT_CLOSE_GRACE_SECONDS})

        if route == "/api/shot/backfill":
            try:
                payload = json.loads(body or b"{}")
                if not isinstance(payload, dict):
                    raise ValueError("body 必须是 JSON 对象")
                return self._json(200, backfill_shot(payload))
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
            except PermissionError as exc:
                return self._json(403, {"error": str(exc)})
            except RuntimeError as exc:
                return self._json(500, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"回填失败：{exc}"})

        if route == "/api/shot":
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            try:
                sec = float((qs.get("sec") or ["0"])[0])
            except ValueError:
                sec = 0.0
            title = (qs.get("title") or [""])[0]
            ext = (qs.get("ext") or ["jpg"])[0]
            try:
                info = save_shot(body, sec, title, ext)
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
            return self._json(200, info)

        if route == "/api/record":
            # 页面录音状态心跳：on=1 表示正在录音（保持系统唤醒），on=0 表示停止
            qs = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            raw = (qs.get("on") or [""])[0].strip().lower()
            on = raw in ("1", "true", "on", "yes")
            _record_state(on)
            return self._json(200, {"ok": True, "recording": on})

        if route == "/api/client-log":
            try:
                payload = json.loads(body or b"{}")
            except Exception:
                payload = {}
            _log_client(payload if isinstance(payload, dict) else {})
            return self._json(200, {"ok": True})

        if route == "/api/asr-test":
            return self._asr_test(body)

        if route == "/api/asr-model/download":
            # 后台下载本地流式模型（约 340MB），支持断点续传；进度靠 status 轮询
            if stream_asr is None:
                return self._json(500, {"error": "安装目录里没有 stream_asr.py，无法下载模型"})
            try:
                st = stream_asr.start_download()
            except Exception as exc:            # noqa: BLE001
                return self._json(500, {"error": f"启动模型下载失败：{exc}"})
            _asr_log(f"[stream] 模型下载开始 installed={st.get('installed')} "
                     f"downloaded={st.get('downloaded')}/{st.get('total')}")
            return self._json(200, st)

        if route == "/api/config":
            try:
                return self._json(200, public_config(save_config(json.loads(body or b"{}"))))
            except ConfigWriteError as exc:
                # 写不进去是环境问题：把 hint 和真实路径一起给前端，别只丢个 errno
                return self._json(500, exc.payload())
            except Exception as exc:
                return self._json(400, {"error": f"保存配置失败：{exc}"})

        if route == "/api/open-folder":
            try:
                payload = json.loads(body or b"{}")
                if not isinstance(payload, dict):
                    payload = {}
                return self._json(200, open_folder(
                    str(payload.get("path") or ""), bool(payload.get("create"))))
            except ValueError as exc:
                return self._json(400, {"error": str(exc),
                                        "hint": "路径要写成 D:\\知识库\\00-收件箱 这样的绝对路径。"})
            except FileNotFoundError as exc:
                return self._json(404, {
                    "error": f"文件夹不存在：{exc}",
                    "hint": "先保存一份笔记会自动建；或带 \"create\": true 让服务端创建。",
                })
            except OSError as exc:
                return self._json(500, {
                    "error": f"打开文件夹失败：{exc}",
                    "hint": "可以直接复制 path 到资源管理器地址栏打开。",
                })

        if route == "/api/transcribe":
            lang = "zh"
            if "?" in self.path:
                for pair in self.path.split("?", 1)[1].split("&"):
                    if pair.startswith("lang="):
                        lang = pair[5:] or "zh"
            if not body:
                return self._json(400, {"error": "空音频"})
            try:
                text = transcribe(body, lang)
                sess_id, seq = "", 0
                if "?" in self.path:
                    for pair in self.path.split("?", 1)[1].split("&"):
                        if pair.startswith("session="):
                            sess_id = urllib.parse.unquote(pair[8:])
                        elif pair.startswith("seq="):
                            try:
                                seq = int(pair[4:])
                            except ValueError:
                                seq = 0
                if sess_id and seq and diarize_enabled():
                    threading.Thread(
                        target=remember_speaker, args=(sess_id, seq, body), daemon=True
                    ).start()
                payload = {"text": text}
                fb = getattr(_ASR_LAST, "fallback", "")
                if fb:
                    # 本地识别不可用、已自动改走云端：多带这两个键让页面/排障看得见，
                    # 正常路径（本地成功）响应仍是 {"text": ...}，结构不变
                    payload["fallback"] = fb
                    payload["asr_mode"] = "cloud"
                    payload["fallback_reason"] = getattr(_ASR_LAST, "reason", "")
                if diarize_enabled():
                    # 兼容字段：单段识别此刻只有占位 0，真正的「发言人一/二」由
                    # /api/diarize 汇总全部向量后给前端；关闭时连这个键都不出现。
                    payload["spk"] = 0
                return self._json(200, payload)
            except RuntimeError as exc:
                return self._json(400, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"服务端异常：{exc}"})

        if route == "/api/segment":
            q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
            sid = (q.get("session") or [""])[0]
            seq = int((q.get("seq") or ["0"])[0])
            if not body or not sid:
                return self._json(400, {"error": "缺少音频或会话号"})
            try:
                return self._json(200, {"path": save_segment(sid, seq, body)})
            except OSError as exc:
                return self._json(500, {"error": f"存盘失败：{exc}"})

        if route == "/api/transcribe-file":
            try:
                d = json.loads(body or b"{}")
                text = transcribe_saved(d.get("session", ""), int(d.get("seq", 0)), d.get("lang", "zh"))
                return self._json(200, {"text": text})
            except RuntimeError as exc:
                return self._json(400, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"服务端异常：{exc}"})

        if route == "/api/chatter":
            try:
                d = json.loads(body or b"{}")
                return self._json(200, chatter(d))
            except Exception as exc:
                return self._json(500, {"error": f"生成台词失败：{exc}", "line": ""})

        if route == "/api/words":
            try:
                d = json.loads(body or b"{}")
                return self._json(200, {"words": extract_words(d.get("text", ""), int(d.get("top", 8)))})
            except Exception as exc:
                return self._json(500, {"error": f"分词失败：{exc}"})

        if route == "/api/translate":
            try:
                data_in = json.loads(body or b"{}")
                text = translate_text(data_in.get("text", ""), data_in.get("direction", ""))
                return self._json(200, {"text": text})
            except RuntimeError as exc:
                return self._json(400, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"服务端异常：{exc}"})

        if route == "/api/live-fix":
            try:
                payload = json.loads(body or b"{}")
            except Exception:
                return self._json(400, {"ok": False, "text": "", "error": "body 必须是 JSON 对象"})
            if not isinstance(payload, dict):
                return self._json(400, {"ok": False, "text": "", "error": "body 必须是 JSON 对象"})
            raw = payload.get("text")
            if not isinstance(raw, str) or not raw.strip():
                return self._json(400, {"ok": False, "text": "", "error": "缺少要校正的 text"})
            text = raw.strip()
            cfg = load_config()
            flag = cfg.get("live_fix")
            enabled = flag is True or str(flag).strip().lower() in ("1", "true", "on", "yes")
            if asr_mode(cfg) not in ("local", "stream") or not enabled:
                return self._json(200, {"ok": False, "text": text, "error": "实时纠错未开启"})
            if len(text) > 1000:
                return self._json(200, {"ok": False, "text": text, "error": "句子太长，保持原文"})
            try:
                fixed = live_fix_correct(cfg, text)
            except Exception as exc:
                err = _live_fix_redact(str(exc), cfg.get("notes_api_key") or "")
                return self._json(200, {"ok": False, "text": text, "error": err[:160]})
            return self._json(200, {"ok": True, "text": fixed})

        if route == "/api/notes":
            try:
                payload = json.loads(body or b"{}")
                if "annotations" in payload:
                    payload["annotations"] = _normalize_annotations(payload["annotations"])
                source = _readable_transcript(payload.get("source"))
                if not payload.get("shots") and source is not None:
                    payload["shots"] = load_shots_sidecar(source)
                if payload.get("background"):
                    try:
                        accepted = submit_notes(payload)
                    except ValueError as exc:
                        return self._json(409, {"error": str(exc)})
                    return self._json(202, accepted)
                return self._json(200, generate_notes(payload))
            except (RuntimeError, ValueError) as exc:
                return self._json(400, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"服务端异常：{exc}"})

        if route == "/api/save":
            try:
                payload = json.loads(body or b"{}")
                path = save_session(payload)
                if "shots" in payload:
                    save_shots_sidecar(path, payload.get("shots") or [])
            except ValueError as exc:
                return self._json(400, {"error": str(exc)})
            except Exception as exc:
                return self._json(500, {"error": f"保存失败：{exc}"})
            try:
                _cleanup_saved_audio(payload)
            except Exception:
                LOG.exception("已保存转写稿，清理音频失败")
            return self._json(200, {"path": path})

        return self._json(404, {"error": "未知接口"})


def _watch_server() -> None:
    """server.py 一改就原地重启（同一个窗口、同一个端口），免得手动杀进程"""
    if os.environ.get("DICT_RELOAD") != "1":
        return

    target = Path(__file__)
    try:
        last = (target.stat().st_mtime, target.stat().st_size)
    except OSError:
        return

    def loop() -> None:
        nonlocal last
        while True:
            time.sleep(1.5)
            try:
                cur = (target.stat().st_mtime, target.stat().st_size)
            except OSError:
                continue
            if cur == last:
                continue
            last = cur
            time.sleep(0.2)
            print("\n[reload] server.py 有改动，正在重启…", flush=True)
            try:
                os.execv(sys.executable, [sys.executable, str(target)] + sys.argv[1:])
            except OSError as exc:
                print(f"[reload] 重启失败：{exc}", flush=True)
                return

    threading.Thread(target=loop, name="reload-watch", daemon=True).start()


def main():
    _log_life("服务启动")
    # 热重启默认关闭：它会在文件一改时重启服务，正在录音的人会被打断
    if os.environ.get("DICT_RELOAD") == "1":
        _watch_server()
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    global ALLOW_REMOTE
    ALLOW_REMOTE = args.host not in ("127.0.0.1", "localhost", "::1")

    _migrate_config()                 # 换过数据目录就把旧 config.json 带过来，别让用户重填 KEY
    cfg = load_config()
    if not CONFIG_PATH.exists():
        try:
            _atomic_write_text(CONFIG_PATH, json.dumps(cfg, ensure_ascii=False, indent=2))
        except OSError as exc:       # 连备用目录都不可写：先起来，保存时再给明确提示
            print(f"[warn] config.json 写不进去（{CONFIG_PATH}）：{exc}", file=sys.stderr)

    install_api_opener()
    _start_wake_thread()          # Windows：录音期间别让系统待机（其它平台线程内自动跳过）

    try:
        host = "::" if args.host in ("127.0.0.1", "localhost", "0.0.0.0") else args.host
        try:
            srv = DualStackServer((host, args.port), Handler)
        except OSError as exc:
            if _port_in_use(exc):
                raise           # 端口被占：不能退到 IPv4 偷偷再起一个（会双实例共存）
            # IPv6 双栈在这台机器上用不了（老系统 / 被禁用）时退回 IPv4；同样独占
            srv = ExclusiveServer((args.host, args.port), Handler)
    except OSError as exc:
        # 端口已经被另一个实例占着：绝对不能共存（请求会被分到两个进程）
        msg = f"端口 {args.port} 已被占用，第二个实例不能同时跑：{exc}"
        _log(f"[fatal] {msg}")
        _log_life(f"端口占用退出（port={args.port}）")
        print(f"[fatal] {msg}", file=sys.stderr, flush=True)
        _flush_logs()
        raise SystemExit(2)
    swept = sweep_audio()
    if swept:
        print(f"清理了 {swept} 个空音频目录")
    print(f"课堂实时转写已启动： http://{args.host}:{args.port}")
    print(f"数据目录：{DATA}")
    if DATA_FALLBACK_ACTIVE:
        print(f"  （程序目录不可写，已自动改存这里；原因：{DATA_FALLBACK_REASON}）")
    print(f"配置：{CONFIG_PATH}")
    if cfg.get("diarize"):
        _log("[diarize] 已开启（设置开关）")
    else:
        _log("[diarize] 已关闭（配置开关）")
    _mode = asr_mode(cfg)
    _st = _asr_health({"asr_mode": _mode, "base_url": cfg.get("base_url", ""),
                       "api_key": cfg.get("api_key", "")})
    print(f"识别方式：{_mode}（{_st.get('msg', '')}）")
    _log(f"[asr] 启动：mode={_mode} state={_st.get('state', '')} msg={_st.get('msg', '')}")
    if _mode == "cloud" and not cfg.get("api_key"):
        print("提示：还没有 API Key，页面右上角「设置」里填。")
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")


if __name__ == "__main__":
    os.chdir(BASE)
    main()
