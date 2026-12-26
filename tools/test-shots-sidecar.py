"""验证：转写稿旁挂截图清单 → 重新整理仍能把图插回去。"""
import io
import json
import pathlib
import time
import urllib.parse
import urllib.request

from PIL import Image, ImageDraw

BASE = 'http://127.0.0.1:8899'

# 1) 传一张图
img = Image.new('RGB', (960, 540), (40, 110, 170))
ImageDraw.Draw(img).rectangle([40, 40, 240, 160], fill=(240, 200, 80))
buf = io.BytesIO()
img.save(buf, 'JPEG', quality=80)
url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': 200, 'title': '旁挂测试', 'ext': 'jpg'})
req = urllib.request.Request(url, data=buf.getvalue(), headers={'Content-Type': 'image/jpeg'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    info = json.loads(r.read().decode())
print('截图:', info['name'])

# 2) 保存转写稿（带 shots）
segs = [
    {'seq': 1, 'time': '00:10', 'text': '先讲搜索问题怎么形式化，初始状态和目标测试。'},
    {'seq': 2, 'time': '01:20', 'text': '转移模型用 result 函数表示，返回后继状态。'},
    {'seq': 3, 'time': '03:40', 'text': '启发式函数要可采纳，曼哈顿距离就是一例。'},
]
body = json.dumps({'title': '旁挂测试', 'duration': '4 分钟', 'segments': segs,
                   'shots': [{'sec': info['sec'], 'name': info['name']}]}).encode()
req = urllib.request.Request(BASE + '/api/save', data=body,
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    saved = json.loads(r.read().decode())
transcript = saved['path']
print('转写稿:', pathlib.Path(transcript).name)

sidecar = pathlib.Path(transcript).with_suffix('.shots.json')
print('旁挂文件存在:', sidecar.is_file(), '内容:', sidecar.read_text(encoding='utf-8') if sidecar.is_file() else '')

# 3) 不带 shots，只给 source，模拟「重新整理」
job = 'jregen' + str(int(time.time()))
body = json.dumps({'title': '旁挂测试', 'duration': '4 分钟', 'segments': segs,
                   'source': transcript, 'job': job, 'background': True}).encode()
req = urllib.request.Request(BASE + '/api/notes', data=body,
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    r.read()

result = None
t0 = time.time()
while time.time() - t0 < 240:
    time.sleep(2)
    with urllib.request.urlopen(BASE + '/api/notes-progress?job=' + job, timeout=10) as r:
        st = json.loads(r.read().decode())
    if st.get('stage') == 'done':
        result = st.get('result') or {}
        break
    if st.get('stage') == 'error':
        print('失败:', st.get('error'))
        break

notes = pathlib.Path((result or {}).get('notes_path') or '')
if notes.exists():
    text = notes.read_text(encoding='utf-8')
    has_img = info['name'] in text
    print('重新整理后笔记里有图:', '✓' if has_img else '✗')
    print('图片行:', [ln for ln in text.splitlines() if ln.startswith('![')][:2])

# 4) 清理
for p in (notes, pathlib.Path((result or {}).get('article_path') or ''),
          pathlib.Path(transcript), sidecar, pathlib.Path(info['path'])):
    if p and p.exists():
        p.unlink()
print('测试产物已清理')
