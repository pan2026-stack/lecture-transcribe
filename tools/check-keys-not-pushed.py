"""确认 GitHub 仓库（含全部历史）里有没有用户的真实 KEY。

只输出命中数量与位置，不打印 KEY 本身。
"""
import json
import pathlib
import subprocess

PROJ = pathlib.Path(__file__).resolve().parent.parent
REPO = PROJ.parent / 'lecture-notes-repo'
cfg = json.loads((PROJ / 'config.json').read_text(encoding='utf-8'))
keys = {name: (cfg.get(name) or '').strip()
        for name in ('api_key', 'notes_api_key')}


def mask(v):
    return f'{v[:6]}…{v[-4:]}（{len(v)} 字符）' if v else '（空）'


print('待检查的两把 KEY：')
for name, value in keys.items():
    print(f'  {name}: {mask(value)}')


def git(*args):
    return subprocess.run(['git', *args], cwd=REPO, capture_output=True, text=True,
                          encoding='utf-8', errors='ignore')


print()
print('=== 1) 当前仓库 HEAD 里有没有 ===')
head_files = git('ls-tree', '-r', '--name-only', 'HEAD').stdout.splitlines()
print('  HEAD 文件数:', len(head_files))
print('  有 config.json:', any(f.endswith('config.json') for f in head_files))
print('  有 sessions/:', any(f.startswith('sessions/') for f in head_files))
print('  有 logs/:', any(f.startswith('logs/') for f in head_files))

print()
print('=== 2) 全部提交历史里有没有这两个字符串 ===')
commits = git('rev-list', '--all').stdout.split()
print('  提交数:', len(commits))
hits = {}
for name, value in keys.items():
    if not value:
        continue
    found = []
    for sha in commits:
        r = git('grep', '-F', '-l', value, sha, '--')
        if r.returncode == 0 and r.stdout.strip():
            found.append((sha[:7], r.stdout.strip().splitlines()[:2]))
    hits[name] = found
    print(f'  {name}: 命中 {len(found)} 个提交', found[:2])

print()
print('=== 3) 工作区（会被同步进仓库的文件）里有没有 ===')
leaked = []
for path in REPO.rglob('*'):
    if not path.is_file() or '.git' in path.parts:
        continue
    try:
        text = path.read_text(encoding='utf-8', errors='ignore')
    except OSError:
        continue
    for name, value in keys.items():
        if value and value in text:
            leaked.append((str(path.relative_to(REPO)), name))
print('  命中:', leaked or '无')

print()
print('=== 4) 历史里有没有 sk- 形状的密钥（广义扫描） ===')
import re
sk = re.compile(r'sk-[A-Za-z0-9]{20,}')
found_any = []
for sha in commits:
    r = git('grep', '-I', '-l', '-E', 'sk-[A-Za-z0-9]{20,}', sha, '--')
    if r.returncode == 0 and r.stdout.strip():
        found_any.append((sha[:7], r.stdout.strip().splitlines()[:3]))
print('  命中提交数:', len(found_any))
for item in found_any[:5]:
    print('   ', item)

print()
ok = (not hits.get('api_key')) and (not hits.get('notes_api_key')) and not leaked and not any(
    f.endswith('config.json') for f in head_files)
print('结论:', '仓库与历史里都没有你的 KEY' if ok else '发现痕迹，需要处理')
