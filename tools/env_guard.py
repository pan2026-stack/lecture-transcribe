r"""Environment guard for Windows-aware operations.

Snapshot the user's desktop shortcuts plus the 8787 listener, then compare later.
Exit code: 0 = identical, 1 = differences found, 2 = usage error.

Usage:
    python tools/env_guard.py snapshot --out %TEMP%\env.json
    python tools/env_guard.py check --in %TEMP%\env.json
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path


PS_LNK = r'''
$sh = New-Object -ComObject WScript.Shell
$out = @()
Get-ChildItem ([Environment]::GetFolderPath('Desktop')) -Filter *.lnk -ErrorAction SilentlyContinue | ForEach-Object {
  $sc = $sh.CreateShortcut($_.FullName)
  $out += [pscustomobject]@{
    name = $_.Name
    target = $sc.TargetPath
    args = $sc.Arguments
    icon = $sc.IconLocation
    workdir = $sc.WorkingDirectory
  }
}
$out | ConvertTo-Json -Compress
'''


def run_ps(script: str) -> str:
    r = subprocess.run(
        ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if r.returncode != 0:
        raise RuntimeError((r.stderr or r.stdout or "").strip()[:400])
    return r.stdout.strip()


def desktop_shortcuts() -> list[dict]:
    raw = run_ps(PS_LNK) or "[]"
    data = json.loads(raw)
    if isinstance(data, dict):
        data = [data]
    return sorted(
        [
            {
                "name": item.get("name") or "",
                "target": item.get("target") or "",
                "args": item.get("args") or "",
                "icon": item.get("icon") or "",
                "workdir": item.get("workdir") or "",
            }
            for item in data
        ],
        key=lambda x: x["name"],
    )


def listener_8787() -> dict:
    """Return {'listening': bool, 'pid': int|None, 'start': str|None}."""
    try:
        out = subprocess.run(
            ["netstat", "-ano", "-p", "TCP"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        ).stdout
    except Exception:
        out = ""
    pid = None
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[1].endswith(":8787") and parts[3] == "LISTENING":
            try:
                pid = int(parts[4])
            except ValueError:
                pid = None
            break
    start = None
    if pid == 0:  # non-admin netstat sometimes reports owner 0; keep listening state only
        pid = None
    if pid:
        try:
            start = run_ps(
                f"(Get-Process -Id {pid} -ErrorAction Stop).StartTime.ToString('o')"
            )
        except Exception:
            start = None
    return {"listening": pid is not None, "pid": pid, "start": start}


def snapshot() -> dict:
    return {
        "desktop": desktop_shortcuts(),
        "listener_8787": listener_8787(),
    }


def diff(old: dict, new: dict) -> list[str]:
    problems: list[str] = []
    old_links = {x["name"]: x for x in old.get("desktop", [])}
    new_links = {x["name"]: x for x in new.get("desktop", [])}
    for name in sorted(set(old_links) - set(new_links)):
        problems.append(f"桌面快捷方式被删除: {name}")
    for name in sorted(set(new_links) - set(old_links)):
        problems.append(f"桌面新增快捷方式: {name}")
    for name in sorted(set(old_links) & set(new_links)):
        a, b = old_links[name], new_links[name]
        for key in ("target", "args", "icon", "workdir"):
            if a.get(key) != b.get(key):
                problems.append(f"{name} 的 {key} 变了: {a.get(key)!r} -> {b.get(key)!r}")
    a, b = old.get("listener_8787", {}), new.get("listener_8787", {})
    if a.get("listening") != b.get("listening"):
        problems.append(
            f"8787 监听状态变了: {a.get('listening')} -> {b.get('listening')}"
        )
    elif a.get("listening") and a.get("pid") != b.get("pid"):
        problems.append(f"8787 进程变了: {a.get('pid')} -> {b.get('pid')}")
    return problems


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description="桌面快捷方式 / 8787 环境守卫")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sp = sub.add_parser("snapshot")
    sp.add_argument("--out", required=True)
    cp = sub.add_parser("check")
    cp.add_argument("--in", dest="inp", required=True)
    args = ap.parse_args(argv)

    if args.cmd == "snapshot":
        data = snapshot()
        out = Path(os.path.expandvars(args.out))
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[env_guard] snapshot -> {out}")
        print(f"[env_guard] desktop={len(data['desktop'])} links; listener_8787={data['listener_8787']}")
        return 0

    data = json.loads(Path(os.path.expandvars(args.inp)).read_text(encoding="utf-8"))
    current = snapshot()
    problems = diff(data, current)
    if problems:
        print("[env_guard] FAIL")
        for p in problems:
            print("  -", p)
        return 1
    print("[env_guard] OK: 桌面快捷方式与 8787 状态未变")
    print(f"  desktop={len(current['desktop'])}; listener_8787={current['listener_8787']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
