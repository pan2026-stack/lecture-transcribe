"""直接查 GitHub 远端：仓库里（当前 main）有没有 config.json / 密钥。

只输出结论与命中位置，不打印密钥。
"""
import base64
import json
import pathlib
import urllib.request

PROJ = pathlib.Path(__file__).resolve().parent.parent
REPO_DIR = PROJ.parent / 'lecture-notes-repo'
OWNER_REPO = 'pan2026-stack/lecture-transcribe'
BRANCH = 'main'

cfg = json.loads((PROJ / 'config.json').read_text(encoding='utf-8'))
keys = [(name, (cfg.get(name) or '').strip()) for name in ('api_key', 'notes_api_key')]


def api(path):
    req = urllib.request.Request('https://api.github.com' + path,
                                 headers={'User-Agent': 'dsh-check', 'Accept': 'application/vnd.github+json'})
    with urllib.request.urlopen(req, timeout=25) as r:
        return json.loads(r.read().decode())


head = api(f'/repos/{OWNER_REPO}/commits/{BRANCH}')
print('远端 main 最新提交:', head['sha'][:7], '|', head['commit']['message'].splitlines()[0][:40])

tree = api(f'/repos/{OWNER_REPO}/git/trees/{BRANCH}?recursive=1')
files = [x for x in tree['tree'] if x['type'] == 'blob']
print('远端文件数:', len(files))
names = [f['path'] for f in files]
print('有 config.json:', any(n.endswith('config.json') for n in names))
print('有 sessions/:', any(n.startswith('sessions/') for n in names))
print('有 logs/:', any(n.startswith('logs/') for n in names))

print()
print('=== 逐文件下载并在内存里搜（不落盘） ===')
hits = []
sk_hits = []
checked = 0
for f in files:
    blob = api(f"/repos/{OWNER_REPO}/git/blobs/{f['sha']}")
    raw = base64.b64decode(blob.get('content') or '')
    text = raw.decode('utf-8', 'ignore')
    checked += 1
    for name, value in keys:
        if value and value in text:
            hits.append((f['path'], name))
    if 'sk-' in text and 'example' not in f['path']:
        # 只记录含 sk- 前缀的文件，人工确认是不是占位
        for line in text.splitlines():
            if 'sk-' in line and len(line) < 200:
                sk_hits.append((f['path'], line.strip()[:60]))
                break

print('已检查文件:', checked)
print('命中真实 KEY:', hits or '无')
print('出现 sk- 字样的文件:', sk_hits or '无')

ok = not hits and not any(n.endswith('config.json') for n in names)
print()
print('结论:', '远端仓库干净，没有你的 KEY' if ok else '发现疑似泄露，需要立刻处理')
