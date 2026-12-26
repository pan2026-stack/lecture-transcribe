"""把「产品目录」里要用到的程序文件 + 本地识别资源同步进安装包 payload。

为什么要单独一份：
    build-installer-final.py 只负责 tar 现成的 payload；payload 里的程序文件是
    手工维护的，改完代码忘了同步就会打出旧版本（本项目踩过）。这里把同步动作
    写成**显式清单 + 断言**：跑一次就知道少没少，少一个就报错退出。
    测试时可以传临时目录，不碰正式 installer。

用法：
    python tools/payload_sync.py                      # 默认 LIVE → 正式 payload
    python tools/payload_sync.py <live> <payload>     # 指定目录（验证/试算用）
"""
from __future__ import annotations

import shutil
import sys
from pathlib import Path

LIVE = Path(r"D:\DSH-Data\workspace\lecture-transcribe")
PAYLOAD = Path(r"D:\DSH-Data\workspace\installer\payload")

# 程序文件（单文件）
FILES = [
    "server.py", "index.html", "app.js", "style.css", "local_asr.py",
    "stream_asr.py",
    "export.py", "speaker.py", "VERSION",
]

# 本地识别资源（目录）：源相对路径 → payload 里放哪儿
DIRS = [
    ("vendor/sherpa", "vendor/sherpa"),            # sherpa-onnx 引擎（含 dll/pyd）
    ("models/sensevoice", "models/sensevoice"),    # SenseVoice 模型 + tokens.txt
]

# 绝不能进安装包的东西：流式模型约 340MB，首次使用时从 hf-mirror 下载。
# 若 payload 里已经躺着一份（旧构建残留），直接报错让打包人先删掉，避免包体翻倍。
FORBIDDEN = [
    "models/streaming-zipformer",
]

# 装完必须能在 payload 里看到的文件：缺一个就说明包是坏的
REQUIRED = [
    "local_asr.py",
    "stream_asr.py",
    "vendor/sherpa/sherpa_onnx/__init__.py",
    "vendor/sherpa/sherpa_onnx/lib/onnxruntime.dll",
    "models/sensevoice/model.onnx",
    "models/sensevoice/tokens.txt",
]


def _dir_bytes(p: Path) -> int:
    return sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) if p.is_dir() else 0


def sync(live: Path = LIVE, payload: Path = PAYLOAD, quiet: bool = False) -> dict:
    """把清单里的东西复制进 payload，返回 {files, dirs, bytes}。缺文件直接抛错。"""
    live, payload = Path(live), Path(payload)
    if not (live / "server.py").is_file():
        raise SystemExit(f"[payload-sync] 产品目录不像产品目录：{live}")
    payload.mkdir(parents=True, exist_ok=True)

    copied, total = [], 0
    for name in FILES:
        src = live / name
        if not src.is_file():
            raise SystemExit(f"[payload-sync] 缺文件：{src}")
        shutil.copy2(src, payload / name)
        size = src.stat().st_size
        total += size
        copied.append(name)
        if not quiet:
            print(f"  · {name:<16} {size/1024:>8.0f} KB")

    for src_rel, dst_rel in DIRS:
        src = live / src_rel
        if not src.is_dir():
            raise SystemExit(f"[payload-sync] 缺目录：{src}")
        dst = payload / dst_rel
        dst.mkdir(parents=True, exist_ok=True)
        for f in src.rglob("*"):
            if not f.is_file():
                continue
            rel = f.relative_to(src)
            out = dst / rel
            out.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(f, out)
        size = _dir_bytes(dst)
        total += size
        copied.append(dst_rel + "/")
        if not quiet:
            print(f"  · {dst_rel + '/':<16} {size/1048576:>8.1f} MB")

    missing = [r for r in REQUIRED if not (payload / r).is_file()]
    if missing:
        raise SystemExit("[payload-sync] payload 里缺少必需文件：" + "、".join(missing))
    # 流式模型按需下载，不进包；这里只断言「没有」，不要求产品目录里存在它。
    forbidden = [r for r in FORBIDDEN if (payload / r).exists()]
    if forbidden:
        raise SystemExit(
            "[payload-sync] payload 里出现了不该打包的内容：" + "、".join(forbidden)
            + "。流式模型由首次使用时下载；请先删掉 payload 里的这一项再打包。")
    return {"files": copied, "bytes": total}


def main() -> int:
    live = Path(sys.argv[1]) if len(sys.argv) > 1 else LIVE
    payload = Path(sys.argv[2]) if len(sys.argv) > 2 else PAYLOAD
    print(f"[payload-sync] {live}  →  {payload}")
    info = sync(live, payload)
    print(f"[payload-sync] 完成：{len(info['files'])} 项，{info['bytes']/1048576:.1f} MB")
    print(f"[payload-sync] payload 现在共 "
          f"{_dir_bytes(payload)/1048576:.1f} MB")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
