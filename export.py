"""把笔记 markdown 导出成 HTML / PDF / Word。

- HTML：自带样式，双击就能看；截图以 base64 内嵌，单文件可用
- PDF：用本机 Edge 无头打印，无需额外依赖
- DOCX：直接生成 OOXML 压缩包，不依赖 python-docx，截图作为图片嵌入

图片来源：调用方传入 {文件名: (字节, mime)}，由 server 从知识库附件目录读取。
"""

from __future__ import annotations

import base64
import html as htmllib
import os
import re
import shutil
import subprocess
import tempfile
import time
import zipfile
from datetime import datetime
from pathlib import Path

EDGE_CANDIDATES = [
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
    "/usr/bin/microsoft-edge",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
]
CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
]

# 只给测试/排障用：设置后按 os.pathsep 拆成候选浏览器路径，跳过自动探测
BROWSER_ENV = "LT_PDF_BROWSERS"
PDF_STDERR_CHARS = 300        # 诊断里 stdout/stderr 各留多少字
PDF_MSG_LIMIT = 400           # 直接展示给用户的错误信息上限
PDF_TIMEOUT = 180             # 整次 html_to_pdf 的硬上限（秒）
PDF_ATTEMPT_WAIT = 15.0       # 浏览器进程退出后，再等产物出现多久
PDF_STABLE = 0.2              # 产物大小稳定多久才算写完
PDF_PROFILE_KEEP = 86400      # 自己的旧 profile 闲置超过 1 天才清
PDF_PROFILE_PREFIX = "run-"   # 只清自己这个前缀的目录
PDF_PROFILE_SUBDIR = ("LectureTranscribe", "pdf-profile")

# 无头打印的稳健开关：不做首次运行引导、不加载扩展/同步/后台网络，
# 避免在“已有浏览器实例”的机器上把打印任务甩给别的实例
PDF_SWITCHES = (
    "--headless=new", "--disable-gpu", "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--no-service-autorun", "--password-store=basic",
    "--disable-background-networking",
)
# 老无头模式仍是同步打印（启动器退出时文件已写完），作为最后一种回退
PDF_SWITCHES_OLD = (
    "--headless=old", "--disable-gpu", "--no-first-run",
    "--no-default-browser-check", "--disable-extensions", "--disable-sync",
    "--no-service-autorun", "--password-store=basic",
    "--disable-background-networking",
)

CSS = """
:root { --ink:#1c2229; --muted:#69707a; --line:#e4e8ee; --accent:#1c78aa; }
* { box-sizing:border-box; }
body { margin:0; padding:48px 56px; background:#fff; color:var(--ink);
       font:15px/1.85 -apple-system,"Segoe UI","Microsoft YaHei",system-ui,sans-serif; }
h1 { font-size:26px; margin:0 0 6px; }
.meta { color:var(--muted); font-size:13px; margin-bottom:26px; }
h2 { font-size:19px; margin:34px 0 10px; padding-bottom:6px; border-bottom:1px solid var(--line); }
h3 { font-size:16px; margin:22px 0 8px; }
ul, ol { padding-left:22px; margin:8px 0 14px; }
li { margin:4px 0; }
strong { font-weight:600; }
code { background:#f4f6f8; padding:1px 5px; border-radius:4px; font-size:.92em; }
.ts { color:var(--accent); font-variant-numeric:tabular-nums; font-size:.9em; }
.tag { display:inline-block; padding:0 6px; border-radius:999px; background:#eef4f8;
       color:var(--accent); font-size:11px; line-height:1.7; }
figure { margin:18px 0 10px; page-break-inside:avoid; }
figure img { width:100%; max-width:100%; border-radius:8px; display:block; }
figcaption { color:var(--muted); font-size:12px; margin-top:6px; }
.foot { margin-top:40px; padding-top:12px; border-top:1px solid var(--line);
        color:var(--muted); font-size:12px; }
@page { margin: 16mm; }
"""

IMG_RE = re.compile(r"^\s*!\[\[([^\]|]+?\.(?:jpe?g|png|webp|gif))(?:\|[^\]]*)?\]\]\s*$", re.I)
MD_IMG_RE = re.compile(r"^\s*!\[[^\]]*\]\(([^)\s]+?\.(?:jpe?g|png|webp|gif))\)\s*$", re.I)
CAPTION_RE = re.compile(r"^>\s*截图\s*(\d{1,3}:\d{2}(?::\d{2})?)\s*$")
ANNOTATION_BLOCK_RE = re.compile(
    r"^> (?P<fence>~{3,})text lecture-annotation (?P<offset>[0-9]+) (?P<id>[A-Za-z0-9_-]+)\r?\n"
    r"(?P<quoted>(?:> [^\r\n]*(?:\r\n|\r|\n))*?> [^\r\n]*)\r?\n"
    r"> (?P=fence)(?=\r?$)", re.MULTILINE,
)


def annotation_text(block: re.Match) -> str:
    return re.sub(r"(\r\n|\r|\n)> ", r"\1", block["quoted"][2:])


def _markdown_lines(md: str) -> list[str | re.Match]:
    lines = []
    start = 0
    for block in ANNOTATION_BLOCK_RE.finditer(md):
        lines.extend(md[start:block.start()].splitlines())
        lines.append(block)
        start = block.end()
    lines.extend(md[start:].splitlines())
    return lines


def shot_names(markdown: str) -> list[str]:
    """找出 markdown 里引用到的截图文件名（去重、保序）"""
    markdown = ANNOTATION_BLOCK_RE.sub("", markdown)
    names = []
    for m in re.finditer(r"!\[\[([^\]|]+?\.(?:jpe?g|png|webp|gif))(?:S*\|[^\]]*)?\]\]", markdown, re.I):
        names.append(Path(m.group(1).strip()).name)
    for m in re.finditer(r"!\[[^\]]*\]\(([^)\s]+?\.(?:jpe?g|png|webp|gif))\)", markdown, re.I):
        names.append(Path(m.group(1)).name)
    seen, out = set(), []
    for n in names:
        if n not in seen:
            seen.add(n)
            out.append(n)
    return out


def image_size(data: bytes) -> tuple[int, int]:
    """不依赖 Pillow 读 JPEG/PNG 的宽高"""
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if data[:2] == b"\xff\xd8":
        i = 2
        while i < len(data) - 9:
            if data[i] != 0xFF:
                i += 1
                continue
            marker = data[i + 1]
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7,
                          0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                h = int.from_bytes(data[i + 5:i + 7], "big")
                w = int.from_bytes(data[i + 7:i + 9], "big")
                return w, h
            seg = int.from_bytes(data[i + 2:i + 4], "big")
            i += 2 + seg
    return 1280, 720


def _inline(text: str) -> str:
    s = htmllib.escape(text)
    s = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", s)
    s = re.sub(r"`([^`]+)`", r"<code>\1</code>", s)
    s = re.sub(r"\[([^\]]{1,40})\]\((https?://[^\s)]+)\)", r'<a href="\2">\1</a>', s)
    s = re.sub(r"\[(\d{1,3}:\d{2}(?::\d{2})?)\]", r'<span class="ts">\1</span>', s)
    s = re.sub(r"（(理论|现状|方法|案例|对比|原则|风险)）", r'<span class="tag">\1</span>', s)
    return s


def _figure_html(name: str, caption: str, images: dict) -> str:
    item = images.get(name)
    if not item:
        return f'<p class="meta">（截图缺失：{htmllib.escape(name)}）</p>'
    data, mime = item
    b64 = base64.b64encode(data).decode("ascii")
    cap = f"<figcaption>{htmllib.escape(caption)}</figcaption>" if caption else ""
    return (f'<figure><img alt="{htmllib.escape(name)}" '
            f'src="data:{mime};base64,{b64}">{cap}</figure>')


def md_to_html(md: str, title: str, images: dict | None = None) -> str:
    images = images or {}
    out, list_open = [], None

    def close_list():
        nonlocal list_open
        if list_open:
            out.append(f"</{list_open}>")
            list_open = None

    lines = _markdown_lines(md)
    i = 0
    while i < len(lines):
        raw = lines[i]
        i += 1
        if isinstance(raw, re.Match):
            close_list()
            literal = htmllib.escape(annotation_text(raw))
            out.append(f'<pre style="white-space: pre-wrap"><span>{literal}</span></pre>')
            continue
        line = raw.rstrip()
        if not line.strip():
            close_list()
            continue

        m = IMG_RE.match(line) or MD_IMG_RE.match(line)
        if m:
            name = Path(m.group(1).strip()).name
            caption = ""
            if i < len(lines) and isinstance(lines[i], str):
                cap = CAPTION_RE.match(lines[i].strip())
                if cap:
                    caption = "截图 " + cap.group(1)
                    i += 1
            close_list()
            out.append(_figure_html(name, caption, images))
            continue

        m = re.match(r"^(#{1,4})\s+(.*)$", line.strip())
        if m:
            close_list()
            lvl = min(3, len(m.group(1)) + 1)
            out.append(f"<h{lvl}>{_inline(m.group(2))}</h{lvl}>")
            continue

        m = re.match(r"^[-*+]\s+(.*)$", line.strip())
        if m:
            if list_open != "ul":
                close_list()
                out.append("<ul>")
                list_open = "ul"
            item = re.sub(r"^\[[ xX]\]\s*", "", m.group(1))
            out.append(f"<li>{_inline(item)}</li>")
            continue

        m = re.match(r"^\d+[.)、]\s*(.*)$", line.strip())
        if m:
            if list_open != "ol":
                close_list()
                out.append("<ol>")
                list_open = "ol"
            out.append(f"<li>{_inline(m.group(1))}</li>")
            continue

        close_list()
        out.append(f"<p>{_inline(line.strip())}</p>")

    close_list()
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    return f"""<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">
<title>{htmllib.escape(title)}</title><style>{CSS}</style></head><body>
<h1>{htmllib.escape(title)}</h1>
<div class="meta">导出于 {stamp}</div>
{chr(10).join(out)}
<div class="foot">由「课堂转写」生成</div>
</body></html>"""


def _clip(text, limit: int = PDF_STDERR_CHARS) -> str:
    """浏览器输出可能几千行：压成一行并截断，免得撑爆诊断和错误信息"""
    if isinstance(text, bytes):
        text = text.decode("utf-8", "ignore")
    text = " ".join((text or "").split())
    return text if len(text) <= limit else text[:limit] + "…"


def _browser_name(path: str) -> str:
    name = Path(path).name.lower()
    if "edge" in name:
        return "Edge"
    if "chrome" in name or "chromium" in name:
        return "Chrome"
    return "浏览器"


def _short_path(path: str, keep: int = 2) -> str:
    """错误信息放不下时压成 …\\Application\\msedge.exe，还能认出是哪个程序"""
    parts = Path(path).parts
    return "…\\" + str(Path(*parts[-keep:])) if len(parts) > keep else path


def _browsers() -> list[tuple[str, str]]:
    """按 Edge → Chrome 的顺序返回可用的 (浏览器名, 路径)，同一个 exe 只留一次"""
    override = os.environ.get(BROWSER_ENV, "").strip()
    if override:
        return [(_browser_name(p), p)
                for p in (x.strip().strip('"') for x in override.split(os.pathsep)) if p]
    found: list[tuple[str, str]] = []
    for name, candidates in (("Edge", EDGE_CANDIDATES), ("Chrome", CHROME_CANDIDATES)):
        for p in candidates:
            if Path(p).is_file():
                found.append((name, p))
    for name, names in (("Edge", ("msedge", "microsoft-edge")),
                        ("Chrome", ("chrome", "google-chrome", "chromium"))):
        for exe in names:
            hit = shutil.which(exe)
            if hit:
                found.append((name, hit))
    seen, out = set(), []
    for name, p in found:
        key = str(Path(p)).lower()
        if key not in seen:
            seen.add(key)
            out.append((name, p))
    return out


def _exit_text(code) -> str:
    if code == "timeout":
        return f"超时（{PDF_TIMEOUT} 秒）"
    if code == "launch-failed":
        return "启动失败"
    if code is None:
        return "未退出"
    return f"退出码 {code}"


def _profile_root() -> Path | None:
    """PDF 专用 profile 根目录：%LOCALAPPDATA%\\LectureTranscribe\\pdf-profile

    必须放在临时目录外：调用方的 TemporaryDirectory 会在返回/抛错时立刻删掉，
    而浏览器可能还在用这个 profile 打印（提升权限下会降权重启、晚几秒才落盘）。
    """
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("APPDATA")
    candidates = [Path(tempfile.gettempdir()).joinpath(*PDF_PROFILE_SUBDIR)]
    if base:
        candidates.insert(0, Path(base).joinpath(*PDF_PROFILE_SUBDIR))
    for root in candidates:
        try:
            root.mkdir(parents=True, exist_ok=True)
        except OSError:
            continue
        if os.access(root, os.W_OK):
            return root
    return None


def _clean_profiles(root: Path | None) -> int:
    """只清自己前缀、且闲置超过 1 天的旧 profile，别碰别人的目录"""
    if root is None:
        return 0
    cutoff = time.time() - PDF_PROFILE_KEEP
    removed = 0
    try:
        children = list(root.iterdir())
    except OSError:
        return 0
    for child in children:
        if not child.name.startswith(PDF_PROFILE_PREFIX):
            continue
        try:
            if child.is_dir() and child.stat().st_mtime < cutoff:
                shutil.rmtree(child, ignore_errors=True)
                removed += 1
        except OSError:
            continue
    return removed


def _new_profile(root: Path | None) -> Path | None:
    """每次尝试一个全新的 profile；建不出来就退回浏览器默认（不影响打印）"""
    if root is None:
        return None
    try:
        return Path(tempfile.mkdtemp(prefix=PDF_PROFILE_PREFIX, dir=root))
    except OSError:
        return None


def _wait_pdf(path: Path, budget: float) -> dict:
    """等产物真正写完：大小 > 0、%PDF- 头对、且 PDF_STABLE 秒内不再变化。

    退出码 0 不等于写完：进程提升权限时 Edge/Chrome 会把自己降权重启，启动器
    0.1~0.2 秒就退出 0，真正的打印晚 1~3 秒才落盘；只看 returncode 必然误判。
    """
    started = time.monotonic()
    deadline = started + max(PDF_STABLE, budget)
    size, header, settled = -1, b"", None
    while True:
        try:
            current = path.stat().st_size
        except OSError:
            current = -1
        now = time.monotonic()
        if current > 0:
            if current != size:
                size, settled = current, None
                try:
                    with path.open("rb") as fh:
                        header = fh.read(5)
                except OSError:
                    header = b""
            elif settled is None:
                settled = now
            elif now - settled >= PDF_STABLE and header == b"%PDF-":
                return {"ok": True, "size": size, "header": header,
                        "waited": now - started}
        if now >= deadline:
            return {"ok": False, "size": size, "header": header,
                    "waited": now - started}
        time.sleep(0.1)


def _run_browser(exe: str, src: Path, out_pdf: Path, profile: Path | None,
                 switches: tuple[str, ...] = PDF_SWITCHES,
                 timeout: float = PDF_TIMEOUT,
                 wait_budget: float = PDF_ATTEMPT_WAIT) -> dict:
    """跑一次浏览器并收回全部诊断（不抛异常）

    退出码只是启动器的退出码，产物以“出现并稳定”为准（见 _wait_pdf）；
    退出码正常（0/超时）时，进程退出后继续等 wait_budget 秒。
    """
    cmd = [exe, *switches,
           f"--print-to-pdf={out_pdf}", "--print-to-pdf-no-header",
           f"--virtual-time-budget={6000}"]
    if profile is not None:
        cmd.append(f"--user-data-dir={profile}")
    cmd.append(src.as_uri())
    out_pdf.unlink(missing_ok=True)          # 上一次的残留不能算这一次成功
    info = {"exe": exe, "cmd": cmd, "profile": str(profile or ""), "code": None,
            "stdout": "", "stderr": "", "elapsed": 0.0, "size": -1,
            "header": b"", "waited": 0.0, "ok": False}
    started = time.monotonic()
    try:
        res = subprocess.run(cmd, capture_output=True, timeout=max(5.0, timeout))
        info["code"] = res.returncode
        info["stdout"] = _clip(res.stdout)
        info["stderr"] = _clip(res.stderr)
    except subprocess.TimeoutExpired as exc:
        info["code"] = "timeout"
        info["stdout"] = _clip(exc.stdout)
        info["stderr"] = _clip(exc.stderr) or f"超过 {PDF_TIMEOUT} 秒未退出"
    except OSError as exc:
        info["code"] = "launch-failed"
        info["stderr"] = _clip(str(exc))
    info["elapsed"] = time.monotonic() - started
    # 只有“正常退出/超时”才值得等：启动器可能把活交给了别的进程
    budget = wait_budget if info["code"] in (0, "timeout") else 0.0
    wait = _wait_pdf(out_pdf, budget)
    info.update({"size": wait["size"], "header": wait["header"],
                 "waited": wait["waited"], "ok": wait["ok"]})
    return info


def _all_zero_no_file(attempts: list[dict]) -> bool:
    """所有尝试都是「退出码 0 但没有产物」——浏览器委派/降权重启的典型症状"""
    return bool(attempts) and all(a["code"] == 0 and a["size"] <= 0 for a in attempts)


def _pdf_error_message(attempts: list[dict], out_pdf: Path, log_path: Path | None,
                       hint: bool = False) -> str:
    """拼一条用户看得懂、又能定位问题的错误信息（总长不超过 400 字）"""
    families = []
    for a in attempts:
        if a["browser"] not in families:
            families.append(a["browser"])

    def compose(stderr_lim: int, short: bool, extras: bool) -> str:
        parts = []
        for family in families:
            atts = [a for a in attempts if a["browser"] == family]
            first = atts[0]
            exe = _short_path(first["exe"]) if short else first["exe"]
            seg = f"{family}（{exe}）{_exit_text(first['code'])}"
            if first["stderr"] and stderr_lim:
                seg += f"，stderr：{first['stderr'][:stderr_lim]}"
            if len(atts) > 1:
                seg += f"；已重试 {len(atts) - 1} 次（独立 profile），仍失败"
                if extras and atts[-1]["stderr"] and atts[-1]["stderr"] != first["stderr"]:
                    seg += f"（最后一次 stderr：{atts[-1]['stderr'][:stderr_lim]}）"
            if first["size"] <= 0:
                seg += "，未生成文件"
            parts.append(seg)
        msg = "PDF 生成失败：" + "；".join(parts)
        if hint:
            # 关键提示不放进 extras：它必须活着，哪怕路径和 stderr 都被裁掉
            msg += "；退出码 0 却没有产物：浏览器可能把打印委派给了已运行的实例"
        if extras:
            msg += f"（输出：{out_pdf}"
            if log_path:
                msg += f"；详情：{log_path}"
            msg += "）"
        return msg

    for short in (False, True):
        for extras in (True, False):
            # stderr 逐级缩短到 0：宁可只留日志路径，也要保住「委派」提示
            for lim in (120, 80, 60, 40, 0):
                msg = compose(lim, short, extras)
                if len(msg) <= PDF_MSG_LIMIT:
                    return msg
    return compose(60, True, False)[:PDF_MSG_LIMIT - 1] + "…"


def _write_pdf_diag_log(attempts: list[dict], out_pdf: Path,
                        browsers: list[tuple[str, str]],
                        profile_root: Path | None = None,
                        hint: bool = False) -> Path | None:
    """把完整诊断落到 %TEMP%\\lecture-transcribe\\pdf-error-last.log（失败才写）"""
    try:
        folder = Path(tempfile.gettempdir()) / "lecture-transcribe"
        folder.mkdir(parents=True, exist_ok=True)
        log = folder / "pdf-error-last.log"
        lines = [f"[{datetime.now().strftime('%Y-%m-%d %H:%M:%S')}] PDF 生成失败",
                 f"输出：{out_pdf}",
                 f"profile 根目录：{profile_root or '(不可用，已退回浏览器默认)'}",
                 f"每次尝试的等待预算：{PDF_ATTEMPT_WAIT:.0f}s（退出码 0 不等于写完）",
                 "候选：" + ", ".join(f"{n}={p}" for n, p in browsers)]
        for a in attempts:
            header = a["header"].decode("latin-1", "ignore") if a.get("header") else ""
            lines.append(f"- {a['browser']} 第{a['round']}次 [{a.get('mode', 'new')}] {a['exe']}")
            lines.append(f"  profile：{a['profile'] or '(未指定)'}  耗时：{a['elapsed']:.2f}s  "
                         f"退出码：{a['code']}  输出文件：{a['size']} 字节  "
                         f"头部：{header or '(无)'}  等产物：{a['waited']:.2f}s  "
                         f"临时目录：{a['tmp']}")
            lines.append(f"  cmd：{subprocess.list2cmdline(a['cmd'])}")
            if a["stdout"]:
                lines.append(f"  stdout：{a['stdout']}")
            if a["stderr"]:
                lines.append(f"  stderr：{a['stderr']}")
        if hint:
            lines.append("")
            lines.append("结论：全部尝试都是「退出码 0 但没有产物」，浏览器没在本进程里把 PDF 写出来。可能原因：")
            lines.append("  A. 委派给已有实例：浏览器发现同 profile 已有实例在跑，就把这次打印交给它，")
            lines.append("     启动器立刻退出 0；真正的打印在别的进程里、产物路径和时机都不受控。")
            lines.append("     本次每次尝试都用独立 profile（见上面各行的 profile），可排除同 profile 委派。")
            lines.append("  B. 降权重启：服务进程是管理员（High 完整性）时，Edge/Chrome 会把自己")
            lines.append("     降成普通权限重启，启动器 0.1~0.2 秒退出 0，产物要晚 1~3 秒才落盘。")
            lines.append("     本次已在进程退出后继续等（见「等产物」），等到超时仍无文件才算失败。")
            lines.append("  建议：以与桌面浏览器相同的权限（非管理员）启动服务；并确认上面 profile 根目录可写。")
        log.write_text("\n".join(lines) + "\n", encoding="utf-8")
        return log
    except OSError:
        return None


def html_to_pdf(html_text: str, out_pdf: Path) -> dict:
    """用本机 Edge/Chrome 无头打印 PDF。

    每次尝试都用独立、持久、可写的 profile（%LOCALAPPDATA%\\LectureTranscribe\\pdf-profile\\run-*），
    进程退出后还会继续等产物写完（大小稳定 + %PDF- 头），不只看 returncode；
    每种浏览器先试 --headless=new，不行再退 --headless=old，仍失败才换下一个浏览器。
    全部失败抛 RuntimeError，信息带浏览器路径/退出码/stderr 摘要（≤400 字），
    完整诊断另写 %TEMP%\\lecture-transcribe\\pdf-error-last.log。
    返回本次尝试摘要（调用方可忽略）。
    """
    out_pdf = Path(out_pdf)
    if not out_pdf.is_absolute():
        out_pdf = Path.cwd() / out_pdf        # 浏览器只认绝对路径，相对路径会写完就丢
    browsers = _browsers()
    if not browsers:
        raise RuntimeError("找不到 Edge/Chrome，无法导出 PDF")
    attempts: list[dict] = []
    root = _profile_root()
    _clean_profiles(root)
    deadline = time.monotonic() + PDF_TIMEOUT
    with tempfile.TemporaryDirectory(prefix="lt-pdf-") as tmp:
        tmp_dir = Path(tmp)
        src = tmp_dir / "note.html"
        src.write_text(html_text, encoding="utf-8")
        made: list[Path] = []
        try:
            round_no = 0
            for family, exe in browsers:
                for mode, switches in (("new", PDF_SWITCHES), ("old", PDF_SWITCHES_OLD)):
                    remaining = deadline - time.monotonic()
                    if remaining <= 2:
                        break
                    round_no += 1
                    profile = _new_profile(root)
                    if profile is not None:
                        made.append(profile)
                    # 每个尝试自己的输出文件：迟到的浏览器不会覆盖/污染下一次的产物
                    out_try = out_pdf.with_name(f"{out_pdf.stem}.try{round_no}{out_pdf.suffix}")
                    info = _run_browser(exe, src, out_try, profile, switches,
                                        timeout=remaining,
                                        wait_budget=min(PDF_ATTEMPT_WAIT, remaining))
                    info.update({"browser": family, "round": round_no, "mode": mode,
                                 "tmp": str(tmp_dir), "out": str(out_try)})
                    attempts.append(info)
                    if info["ok"]:
                        os.replace(out_try, out_pdf)
                        return {"ok": True, "browser": family, "attempts": attempts}
            hint = _all_zero_no_file(attempts)
            log_path = _write_pdf_diag_log(attempts, out_pdf, browsers, root, hint)
            raise RuntimeError(_pdf_error_message(attempts, out_pdf, log_path, hint))
        finally:
            for profile in made:
                shutil.rmtree(profile, ignore_errors=True)


# ---------------------------------------------------------------- docx

CONTENT_TYPES = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
<Default Extension="jpg" ContentType="image/jpeg"/>
<Default Extension="jpeg" ContentType="image/jpeg"/>
<Default Extension="png" ContentType="image/png"/>
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>"""

ROOT_RELS = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>"""

DOC_RELS_HEAD = """<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">"""

DOC_RELS_ITEM = ('<Relationship Id="rId{rid}" '
                 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" '
                 'Target="media/{name}"/>')

W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"'
R_NS = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
WP_NS = 'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"'
A_NS = 'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'
PIC_NS = 'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'

EMU_PER_CM = 360000
CONTENT_WIDTH_CM = 16.0


def _para(text: str, style: str | None = None, bold: bool = False, size: int | None = None) -> str:
    props = []
    if style:
        props.append(f'<w:pStyle w:val="{style}"/>')
    if bold:
        props.append("<w:b/>")
    if size:
        props.append(f'<w:sz w:val="{size}"/>')
    ppr = f"<w:pPr>{''.join(props)}</w:pPr>" if props else ""
    safe = htmllib.escape(text)
    return f'<w:p>{ppr}<w:r><w:t xml:space="preserve">{safe}</w:t></w:r></w:p>'


def _annotation_para(text: str) -> str:
    parts = re.split(r"(\r\n|\r|\n|\t)", text)
    run = []
    for index, part in enumerate(parts):
        if index % 2:
            run.append("<w:tab/>" if part == "\t" else "<w:br/>")
        else:
            run.append(f'<w:t xml:space="preserve">{htmllib.escape(part)}</w:t>')
    return "<w:p><w:r>" + "".join(run) + "</w:r></w:p>"


def _image_para(rid: int, pic_id: int, width: int, height: int) -> str:
    """把像素尺寸换算成 EMU，并按页面内容宽度等比缩放"""
    px_w = max(1, int(width)) * 9525          # 96 DPI: 1px = 9525 EMU
    px_h = max(1, int(height)) * 9525
    max_w = int(CONTENT_WIDTH_CM * EMU_PER_CM)
    scale = min(1.0, max_w / px_w)
    cx, cy = int(px_w * scale), int(px_h * scale)
    return (
        '<w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:drawing>'
        f'<wp:inline distT="0" distB="0" distL="0" distR="0" {WP_NS}>'
        f'<wp:extent cx="{cx}" cy="{cy}"/><wp:docPr id="{pic_id}" name="Picture {pic_id}"/>'
        f'<a:graphic {A_NS}><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture">'
        f'<pic:pic {PIC_NS}><pic:nvPicPr><pic:cNvPr id="{pic_id}" name="img{pic_id}"/><pic:cNvPicPr/></pic:nvPicPr>'
        f'<pic:blipFill><a:blip r:embed="rId{rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>'
        f'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="{cx}" cy="{cy}"/></a:xfrm>'
        '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>'
        '</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
    )


def md_to_docx(md: str, title: str, out: Path, images: dict | None = None) -> None:
    images = images or {}
    body = [_para(title, bold=True, size=36),
            _para("由「课堂转写」生成 · " + datetime.now().strftime("%Y-%m-%d %H:%M"))]
    rels = []
    media = {}
    next_rid = 10
    pic_id = 100
    used = {}

    def add_image(name: str) -> str:
        nonlocal next_rid, pic_id
        item = images.get(name)
        if not item:
            return _para("（截图缺失：" + name + "）")
        if name in used:
            rid = used[name]
        else:
            data, _mime = item
            rid = next_rid
            next_rid += 1
            ext = "png" if data[:8] == b"\x89PNG\r\n\x1a\n" else "jpg"
            fname = f"image{rid}.{ext}"
            media[fname] = data
            rels.append(DOC_RELS_ITEM.format(rid=rid, name=fname))
            used[name] = rid
        w, h = image_size(images[name][0])
        pic_id += 1
        return _image_para(used[name], pic_id, w, h)

    lines = _markdown_lines(md)
    i = 0
    while i < len(lines):
        raw = lines[i]
        i += 1
        if isinstance(raw, re.Match):
            body.append(_annotation_para(annotation_text(raw)))
            continue
        line = raw.strip()
        if not line:
            continue
        m = IMG_RE.match(line) or MD_IMG_RE.match(line)
        if m:
            body.append(add_image(Path(m.group(1).strip()).name))
            if i < len(lines) and isinstance(lines[i], str):
                cap = CAPTION_RE.match(lines[i].strip())
                if cap:
                    body.append(_para("截图 " + cap.group(1), size=18))
                    i += 1
            continue
        m = re.match(r"^(#{1,4})\s+(.*)$", line)
        if m:
            lvl = len(m.group(1))
            body.append(_para(m.group(2), bold=True, size=32 if lvl <= 2 else 26))
            continue
        m = re.match(r"^[-*+]\s+(.*)$", line)
        if m:
            text = re.sub(r"^\[[ xX]\]\s*", "☐ ", m.group(1))
            body.append(_para("• " + re.sub(r"\*\*(.+?)\*\*", r"\1", text)))
            continue
        body.append(_para(re.sub(r"\*\*(.+?)\*\*", r"\1", line)))

    doc = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<w:document {W_NS} {R_NS}>'
        "<w:body>" + "".join(body) +
        '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>'
    )
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("[Content_Types].xml", CONTENT_TYPES)
        z.writestr("_rels/.rels", ROOT_RELS)
        z.writestr("word/document.xml", doc)
        if rels:
            z.writestr("word/_rels/document.xml.rels", DOC_RELS_HEAD + "".join(rels) + "</Relationships>")
        for name, data in media.items():
            z.writestr("word/media/" + name, data)
