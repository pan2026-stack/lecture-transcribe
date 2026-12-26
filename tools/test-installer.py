"""装一遍验证：临时目录静默安装 → 检查文件 → 用装好的 python 起服务 → 还原。"""
import json
import os
import pathlib
import shutil
import subprocess
import time
import urllib.request

BUILD = pathlib.Path(r'D:\DSH-Data\workspace\installer')
LIVE = pathlib.Path(r'D:\DSH-Data\workspace\lecture-transcribe')
TEST_DIR = pathlib.Path(os.environ['TEMP']) / 'kb-install-test'
PORT = 8899

exe = next(BUILD.glob('课堂转写-安装包-v*.exe'), None)
if not exe:
    raise SystemExit('没有安装包')
print('安装包:', exe.name, f'{exe.stat().st_size / 1048576:.0f} MB')

if TEST_DIR.exists():
    shutil.rmtree(TEST_DIR)

env = dict(os.environ, KB_INSTALL_DIR=str(TEST_DIR), KB_INSTALL_QUIET='1')
print('\n=== 运行安装包（静默装到临时目录）===')
t0 = time.time()
r = subprocess.run([str(exe)], env=env, capture_output=True, text=True,
                   encoding='utf-8', errors='ignore', timeout=1800)
print('退出码:', r.returncode, f'| 耗时 {time.time()-t0:.0f}s')
for line in (r.stdout or '').splitlines():
    if line.strip():
        print('  ', line.strip())

print('\n=== 安装结果 ===')
for rel in ('server.py', 'python\\python.exe', 'python\\pythonw.exe', '课堂转写.bat',
            '卸载.bat', 'app.ico', 'vendor', 'models'):
    p = TEST_DIR / rel
    print(f'  {rel:22} {"有" if p.exists() else "缺失"}')
if TEST_DIR.exists():
    total = sum(f.stat().st_size for f in TEST_DIR.rglob('*') if f.is_file()) / 1048576
    print(f'  体积: {total:.0f} MB')

print('\n=== 用装好的 python 起服务 ===')
ok = False
if (TEST_DIR / 'python' / 'python.exe').exists():
    proc = subprocess.Popen([str(TEST_DIR / 'python' / 'python.exe'), 'server.py', '--port', str(PORT)],
                            cwd=str(TEST_DIR), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    for _ in range(30):
        time.sleep(1)
        try:
            with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/ping', timeout=2) as resp:
                if resp.status == 200:
                    ok = True
                    break
        except Exception:
            continue
    print('  服务:', '启动成功' if ok else '启动失败')
    if ok:
        with urllib.request.urlopen(f'http://127.0.0.1:{PORT}/api/config', timeout=5) as resp:
            print('  版本:', json.loads(resp.read().decode()).get('version'))
    proc.terminate()
    try:
        proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        proc.kill()

print('\n=== 还原测试污染 ===')
ps = f"""
$live = '{LIVE}'
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) '课堂转写.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = Join-Path $live '课堂转写.bat'
$s.WorkingDirectory = $live
$s.IconLocation = (Join-Path $live 'app.ico') + ',0'
$s.Save()
"""
ps_file = pathlib.Path(os.environ['TEMP']) / 'kb-restore.ps1'
ps_file.write_text(ps, encoding='utf-16')
subprocess.run(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', str(ps_file)],
               capture_output=True)
ps_file.unlink(missing_ok=True)
subprocess.run(['reg', 'delete', r'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写',
                '/f'], capture_output=True)
print('  快捷方式已指回开发目录，测试卸载项已删除')

shutil.rmtree(TEST_DIR, ignore_errors=True)
print('  临时安装目录已清理')
print('\n结论:', '安装包可用' if ok else '安装或启动有问题，见上面输出')
