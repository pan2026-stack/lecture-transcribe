"""验证两处修复：请求体上限、配置注入转义。"""
import json
import urllib.error
import urllib.request

BASE = 'http://127.0.0.1:8899'

print('=== 1) 超大请求体应被拒 ===')
big = json.dumps({'title': 'x', 'segments': [{'text': 'a' * 1000}] * 5000}).encode()
print('payload 大小:', len(big) / 1048576, 'MB')
req = urllib.request.Request(BASE + '/api/save', data=big,
                             headers={'Content-Type': 'application/json'}, method='POST')
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print('结果:', r.status, r.read()[:100])
except urllib.error.HTTPError as e:
    print('结果: HTTP', e.code, e.read()[:100].decode('utf-8', 'ignore'))

print()
print('=== 2) 配置里的 </script> 是否被转义 ===')
payload = {'prompt': '</script><script>window.__XSS=1</script>'}
req = urllib.request.Request(BASE + '/api/config', data=json.dumps(payload).encode(),
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=15) as r:
    print('保存配置:', r.status)
with urllib.request.urlopen(BASE + '/', timeout=15) as r:
    html = r.read().decode('utf-8', 'ignore')
i = html.find('__BOOT_CONFIG')
blob = html[i:i + 400] if i > 0 else ''
print('boot 片段:', blob[:220])
print('含裸 </script>:', '</script><script>window.__XSS' in blob)
print('已转义:', '\\\\u003c/script' in blob or '\\u003c/script' in blob)

# 还原 prompt，别留在配置里
req = urllib.request.Request(BASE + '/api/config', data=json.dumps({'prompt': '以下是大学课堂的中文讲解，可能中英夹杂，保留专业术语、公式和符号。'}).encode(),
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=15) as r:
    print('恢复默认 prompt:', r.status)
