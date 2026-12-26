"""验证：带截图的笔记导出 HTML / PDF / DOCX 后，图片确实在里面。"""
import io
import json
import pathlib
import time
import urllib.parse
import urllib.request
import zipfile

from PIL import Image

BASE = 'http://127.0.0.1:8899'

# 1) 传一张有辨识度的图
buf = io.BytesIO()
img = Image.new('RGB', (1200, 675), (30, 90, 160))
from PIL import ImageDraw
draw = ImageDraw.Draw(img)
for x in range(0, 1200, 120):
    for y in range(0, 675, 120):
        draw.rectangle([x, y, x + 60, y + 60], fill=(250, 200, 60))
buf = io.BytesIO()
img.save(buf, 'JPEG', quality=80)

url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': 95, 'title': '导出测试', 'ext': 'jpg'})
req = urllib.request.Request(url, data=buf.getvalue(), headers={'Content-Type': 'image/jpeg'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    info = json.loads(r.read().decode())
print('截图:', info['name'])

# 2) 生成带图的笔记
job = 'jexp' + str(int(time.time()))
body = json.dumps({
    'title': '导出测试', 'duration': '6 分钟',
    'segments': [
        {'time': '00:20', 'text': '先讲搜索问题的形式化，初始状态、动作、转移模型。'},
        {'time': '01:35', 'text': '然后看转移模型的具体写法，result 函数返回后继状态。'},
        {'time': '03:10', 'text': '最后说一下启发式函数怎么设计。'},
    ],
    'job': job, 'background': True,
    'shots': [{'sec': info['sec'], 'name': info['name']}],
}).encode()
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
        print('生成失败:', st.get('error'))
        break
notes_path = (result or {}).get('notes_path') or ''
print('笔记:', pathlib.Path(notes_path).name)

# 3) 三种格式导出
for fmt in ('html', 'pdf', 'docx'):
    q = urllib.parse.urlencode({'path': notes_path, 'fmt': fmt})
    try:
        with urllib.request.urlopen(BASE + '/api/export?' + q, timeout=180) as r:
            data = r.read()
            ctype = r.headers.get('Content-Type')
    except urllib.error.HTTPError as e:
        print(f'{fmt}: 失败 {e.code} {e.read().decode()[:120]}')
        continue
    print(f'{fmt}: {len(data)} 字节  {ctype}')
    if fmt == 'html':
        text = data.decode('utf-8', 'ignore')
        print('  内嵌图片:', text.count('data:image'), '处')
    elif fmt == 'docx':
        with zipfile.ZipFile(io.BytesIO(data)) as z:
            media = [n for n in z.namelist() if n.startswith('word/media/')]
            print('  媒体文件:', media)
            doc = z.read('word/document.xml').decode('utf-8', 'ignore')
            print('  含 drawing:', '<w:drawing>' in doc, '| 关系:', 'r:embed' in doc)
    elif fmt == 'pdf':
        print('  含图片对象:', b'/Image' in data or b'DCTDecode' in data)

# 4) 清理
p = pathlib.Path(notes_path)
if p.exists():
    p.unlink()
art = pathlib.Path((result or {}).get('article_path') or '')
if art.exists():
    art.unlink()
shot = pathlib.Path(info['path'])
if shot.exists():
    shot.unlink()
print('测试产物已清理')
