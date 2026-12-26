"""再自查两个点：CSRF（跨站发 POST）与跨源读接口。"""
import json
import urllib.request

BASE = 'http://127.0.0.1:8899'

# 1) 伪造 Origin 发一个会消耗额度的请求（用 /api/chatter，轻量但走大模型）
req = urllib.request.Request(BASE + '/api/chatter',
                             data=json.dumps({'emotion': '02'}).encode(),
                             headers={'Content-Type': 'application/json',
                                      'Origin': 'https://evil.example.com'},
                             method='POST')
try:
    with urllib.request.urlopen(req, timeout=20) as r:
        print('跨源 POST /api/chatter:', r.status, 'ACAO=', r.headers.get('Access-Control-Allow-Origin'))
except Exception as e:
    print('跨源 POST 失败:', type(e).__name__, str(e)[:60])

# 2) 伪造 Origin 改配置（会被拒吗）
req = urllib.request.Request(BASE + '/api/config',
                             data=json.dumps({'language': 'zh'}).encode(),
                             headers={'Content-Type': 'application/json',
                                      'Origin': 'https://evil.example.com'},
                             method='POST')
try:
    with urllib.request.urlopen(req, timeout=15) as r:
        d = json.loads(r.read().decode())
        print('跨源 POST /api/config:', r.status, 'ACAO=', r.headers.get('Access-Control-Allow-Origin'),
              '| api_key 字段回显:', 'api_key' in d)
except Exception as e:
    print('跨源改配置失败:', type(e).__name__, str(e)[:60])
