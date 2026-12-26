"""确认两个上游现在是否真的通：健康检查 + 真实识别 + 真实整理。"""
import io
import json
import pathlib
import time
import urllib.request
import wave

BASE = 'http://127.0.0.1:8899'


def get(path, timeout=40):
    with urllib.request.urlopen(BASE + path, timeout=timeout) as r:
        return json.loads(r.read().decode())


print('=== 1) 健康检查（拿 /models 探两家） ===')
h = get('/api/health', 40)
for k, v in h.items():
    print(f'  {k}: ok={v["ok"]}  {v["msg"]}')

print()
print('=== 2) 真实识别一次（1 秒静音样本） ===')
buf = io.BytesIO()
with wave.open(buf, 'wb') as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(16000)
    w.writeframes(b'\x00\x00' * 16000)
req = urllib.request.Request(BASE + '/api/transcribe?lang=zh&seq=1', data=buf.getvalue(),
                             headers={'Content-Type': 'application/octet-stream'}, method='POST')
t0 = time.time()
try:
    with urllib.request.urlopen(req, timeout=90) as r:
        d = json.loads(r.read().decode())
    print(f'  识别接口 {r.status}  {time.time()-t0:.1f}s  文本={d.get("text")!r}')
except Exception as e:
    print('  识别失败:', type(e).__name__, str(e)[:100])

print()
print('=== 3) 真实整理一次（走 DeepSeek） ===')
job = 'jcheck' + str(int(time.time()))
body = json.dumps({
    'title': '连通性核对', 'duration': '1 分钟',
    'segments': [{'time': '00:05', 'text': '这一节只用来确认整理链路是否通畅。'},
                 {'time': '00:20', 'text': '如果能看到这份笔记，说明两个模型都通了。'}],
    'job': job, 'background': True,
}).encode()
req = urllib.request.Request(BASE + '/api/notes', data=body,
                             headers={'Content-Type': 'application/json'}, method='POST')
with urllib.request.urlopen(req, timeout=20) as r:
    print('  提交:', r.status, r.read().decode())

t0 = time.time()
result = None
while time.time() - t0 < 180:
    time.sleep(2)
    st = get('/api/notes-progress?job=' + job)
    if st.get('stage') == 'done':
        result = st.get('result') or {}
        break
    if st.get('stage') == 'error':
        print('  整理失败:', (st.get('error') or '')[:160])
        break
print(f'  整理结果: {"完成" if result else "未完成"}  {time.time()-t0:.0f}s')
if result:
    print('  笔记:', pathlib.Path(result.get('notes_path', '')).name)
    for key in ('notes_path', 'article_path'):
        p = pathlib.Path(result.get(key) or '')
        if p.exists():
            p.unlink()
    print('  测试文件已清理')

print()
print('=== 4) 网络模式 ===')
cfg = get('/api/config')
print('  api_proxy 配置:', cfg.get('api_proxy', '（未写，默认 direct）'))
