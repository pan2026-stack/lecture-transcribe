"""端到端：带截图生成笔记 → 检查 markdown 里有图、接口能取图。"""
import io
import json
import pathlib
import time
import urllib.parse
import urllib.request

from PIL import Image

BASE = 'http://127.0.0.1:8899'

# 1) 先传两张图
shots = []
for sec, color in ((95, (200, 60, 60)), (640, (60, 140, 200))):
    buf = io.BytesIO()
    Image.new('RGB', (960, 540), color).save(buf, 'JPEG', quality=82)
    url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': sec, 'title': '截图端到端', 'ext': 'jpg'})
    req = urllib.request.Request(url, data=buf.getvalue(),
                                 headers={'Content-Type': 'image/jpeg'}, method='POST')
    with urllib.request.urlopen(req, timeout=20) as r:
        info = json.loads(r.read().decode())
    shots.append({'sec': info['sec'], 'name': info['name']})
    print('上传:', info['name'])

# 2) 带截图生成笔记
job = 'jshot' + str(int(time.time()))
body = json.dumps({
    'title': '截图端到端', 'duration': '12 分钟',
    'segments': [
        {'time': '00:30', 'text': '这一节先讲搜索问题怎么形式化，初始状态和目标测试。'},
        {'time': '01:35', 'text': '然后是转移模型，result 函数返回下一个状态。'},
        {'time': '05:20', 'text': '接下来看启发式函数的设计，曼哈顿距离是可采纳的。'},
        {'time': '10:40', 'text': '最后讲 A 星搜索的完备性和最优性条件。'},
    ],
    'job': job, 'background': True, 'shots': shots,
}).encode()
req = urllib.request.Request(BASE + '/api/notes', data=body,
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    print('提交:', r.status, r.read().decode())

# 3) 轮询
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
print(f'生成完成 {time.time()-t0:.0f}s')

notes_path = pathlib.Path((result or {}).get('notes_path') or '')
article_path = pathlib.Path((result or {}).get('article_path') or '')
for p in (notes_path, article_path):
    if not p.exists():
        print('缺少文件', p)
        continue
    text = p.read_text(encoding='utf-8')
    hits = [ln.strip() for ln in text.splitlines() if ln.strip().startswith('![')]
    print(f'{p.name}: 图片 {len(hits)} 处')
    for h in hits:
        print('   ', h[:70])
    # 章节定位
    for ln in text.splitlines():
        if ln.startswith('## ') and ln.strip().endswith(']'):
            print('    章节:', ln[:60])

print('notes_path:', notes_path)
print('article_path:', article_path)
