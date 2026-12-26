"""顺手自查：文件类接口能不能被穿越到别处。"""
import json
import urllib.error
import urllib.parse
import urllib.request

BASE = 'http://127.0.0.1:8899'
CASES = [
    ('/api/doc', {'path': r'C:\Windows\win.ini'}),
    ('/api/doc', {'path': r'D:\知识库\..\..\Windows\win.ini'}),
    ('/api/doc', {'path': r'\\?\C:\Windows\win.ini'}),
    ('/api/export', {'path': r'C:\Windows\win.ini', 'fmt': 'html'}),
    ('/api/export', {'path': r'D:\知识库\00-收件箱\..\..\..\Windows\win.ini', 'fmt': 'html'}),
    ('/api/shot', {'name': r'..\..\..\Windows\win.ini'}),
    ('/api/shot', {'name': r'C:\Windows\win.ini'}),
]

for route, params in CASES:
    url = BASE + route + '?' + urllib.parse.urlencode(params)
    try:
        with urllib.request.urlopen(url, timeout=15) as r:
            body = r.read()[:80]
            print(f'{route:12} {str(params)[:52]:54} -> {r.status} {body[:40]!r}')
    except urllib.error.HTTPError as e:
        print(f'{route:12} {str(params)[:52]:54} -> HTTP {e.code} {e.read()[:60].decode("utf-8", "ignore")}')
    except Exception as e:
        print(f'{route:12} {str(params)[:52]:54} -> {type(e).__name__} {str(e)[:50]}')
