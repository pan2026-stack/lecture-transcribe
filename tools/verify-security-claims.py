"""核验安全审查的结论：静态文件泄露 + CORS。"""
import urllib.request

BASE = 'http://127.0.0.1:8899'
EVIL = 'https://evil.example.com'


def get(path, origin=None):
    headers = {'Origin': origin} if origin else {}
    req = urllib.request.Request(BASE + path, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            body = r.read(400)
            return r.status, r.headers.get('Access-Control-Allow-Origin'), body[:160]
    except urllib.error.HTTPError as e:
        return e.code, e.headers.get('Access-Control-Allow-Origin'), e.read()[:120]
    except Exception as e:
        return 'ERR', None, str(e)[:80]


print('=== 静态文件：能不能直接读到 config.json ===')
st, acao, body = get('/config.json', EVIL)
print('status:', st, '| ACAO:', acao)
print('内容前 160:', body)

print()
print('=== 能不能读到 sessions 里的转写稿 ===')
st, acao, body = get('/server.py', EVIL)
print('/server.py ->', st, '| ACAO:', acao, '| 前 80:', body[:80])

print()
print('=== /api/history 带跨源 Origin ===')
st, acao, body = get('/api/history', EVIL)
print('status:', st, '| ACAO:', acao, '| 前 100:', body[:100])
