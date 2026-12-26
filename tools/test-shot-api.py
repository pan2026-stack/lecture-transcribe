"""截图接口自测：上传 → 取回 → 校验。"""
import io
import json
import urllib.parse
import urllib.request

from PIL import Image

BASE = 'http://127.0.0.1:8899'

buf = io.BytesIO()
Image.new('RGB', (640, 360), (40, 120, 180)).save(buf, 'JPEG', quality=85)
data = buf.getvalue()

url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': 245, 'title': '截图测试', 'ext': 'jpg'})
req = urllib.request.Request(url, data=data, headers={'Content-Type': 'image/jpeg'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    info = json.loads(r.read().decode())
print('上传:', info)

get_url = BASE + '/api/shot?' + urllib.parse.urlencode({'name': info['name']})
with urllib.request.urlopen(get_url, timeout=10) as r:
    body = r.read()
    print('取回:', r.status, r.headers.get('Content-Type'), len(body), '字节')
    assert body == data, '取回内容与上传不一致'
    print('内容一致 ✓')

# 目录穿越防护
try:
    bad = BASE + '/api/shot?' + urllib.parse.urlencode({'name': '../config.json'})
    urllib.request.urlopen(bad, timeout=10)
    print('穿越防护: ✗ 竟然取到了')
except urllib.error.HTTPError as e:
    print('穿越防护: ✓ 返回', e.code)
