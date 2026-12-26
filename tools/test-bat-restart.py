"""验证 1.26.13 的 课堂转写.bat：前台启动、异常退出提示、正常退出。

用法: python tools/test-bat-restart.py
测试在 %TEMP%\\bat-restart-test 里跑，不会碰 8787/8899 的真实服务。
"""
import pathlib
import shutil
import subprocess

LIVE = pathlib.Path(r'D:\DSH-Data\workspace\lecture-transcribe')
TMP = pathlib.Path(r'C:\Users\92182\AppData\Local\Temp\bat-restart-test')

if TMP.exists():
    shutil.rmtree(TMP)
TMP.mkdir(parents=True)
(TMP / 'logs').mkdir()

bat_src = (LIVE / '课堂转写.bat').read_text(encoding='utf-8')
bat = bat_src.replace('8787', '8899')
(TMP / 'test.bat').write_bytes(bat.replace('\n', '\r\n').encode('utf-8'))

# 假服务：异常退出，用来触发 :failed 分支（不能真起 server.py）
(TMP / 'server.py').write_text(
    "import sys\nprint('fake server running')\nsys.exit(3)\n", encoding='utf-8')


def run() -> subprocess.CompletedProcess:
    return subprocess.run(
        ['cmd', '/c', 'test.bat', 'noopen'], cwd=str(TMP),
        stdin=subprocess.DEVNULL, capture_output=True, text=True,
        encoding='utf-8', errors='ignore', timeout=60)


print('=== 场景一：服务异常退出（退出码 3）===')
r = run()
out = r.stdout or ''
print('出现「服务没有正常启动」:', '服务没有正常启动' in out)
print('出现退出码 3:', '退出码 3' in out)
print('尾部输出:')
for line in out.strip().splitlines()[-4:]:
    print('   ', line.strip())
ok1 = '服务没有正常启动' in out and '退出码 3' in out

print()
print('=== 场景二：正常退出（退出码 0）===')
(TMP / 'server.py').write_text(
    "import sys\nprint('fake server running')\nsys.exit(0)\n", encoding='utf-8')
r = run()
out = r.stdout or ''
print('显示「服务已停止」:', '服务已停止' in out)
print('没有误报错误:', '服务没有正常启动' not in out)
ok2 = '服务已停止' in out and '服务没有正常启动' not in out

print()
shutil.rmtree(TMP, ignore_errors=True)
print()
print('PASS' if (ok1 and ok2) else 'FAIL')
raise SystemExit(0 if (ok1 and ok2) else 1)
