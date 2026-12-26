"""等三个审查智能体跑完的间隙，先自查几个高概率问题。"""
import json
import urllib.error
import urllib.parse
import urllib.request

BASE = 'http://127.0.0.1:8899'

# 1) 服务是不是只听 127.0.0.1
import socket
try:
    ip = socket.gethostbyname(socket.gethostname())
except OSError:
    ip = '未知'
print('本机局域网 IP:', ip)
try:
    with urllib.request.urlopen(f'http://{ip}:8899/api/config', timeout=4) as r:
        print('从局域网 IP 访问: 可以访问（说明对外暴露）', r.status)
except Exception as e:
    print('从局域网 IP 访问: 不可达（好）', type(e).__name__)

# 2) /api/shot 上传超大文件
big = b'\xff\xd8' + b'\x00' * (13 * 1024 * 1024)
url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': 1, 'title': 'big', 'ext': 'jpg'})
req = urllib.request.Request(url, data=big, headers={'Content-Type': 'image/jpeg'}, method='POST')
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print('13MB 上传:', r.status, r.read()[:80])
except urllib.error.HTTPError as e:
    print('13MB 上传: 被拒', e.code, e.read()[:80].decode('utf-8', 'ignore'))

# 3) 文件名带 .. 的上传（ext 参数注入）
for ext in ('../../evil', 'jpg/../../x', 'exe'):
    url = BASE + '/api/shot?' + urllib.parse.urlencode({'sec': 2, 'title': 'ext', 'ext': ext})
    req = urllib.request.Request(url, data=b'\xff\xd8\xff\xe0' + b'0' * 100,
                                 headers={'Content-Type': 'image/jpeg'}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            info = json.loads(r.read().decode())
            print(f'ext={ext!r} -> 文件名 {info["name"]!r}')
    except urllib.error.HTTPError as e:
        print(f'ext={ext!r} -> HTTP {e.code}')
