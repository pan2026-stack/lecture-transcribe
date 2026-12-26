"""打包成 Windows 安装包（exe，IExpress 自解压 + zip 载荷）。

产物：D:\\DSH-Data\\workspace\\installer\\课堂转写-安装包-v<版本>.exe（并复制到桌面）

结构：
  安装包.exe  →  解压出 install.cmd + payload.zip
              →  install.cmd 用 tar 解开 payload.zip 到 %TEMP%
              →  复制到 %LOCALAPPDATA%\\课堂转写
              →  桌面快捷方式 + 卸载项 + 询问是否启动

不用另装 Python：运行时已内置（只保留标准库，去掉 site-packages / tkinter 等）。
"""
import pathlib
import shutil
import subprocess
import sys
import time
import zipfile

LIVE = pathlib.Path(r'D:\DSH-Data\workspace\lecture-transcribe')
PY_SRC = pathlib.Path.home() / 'AppData' / 'Roaming' / 'uv' / 'python' / 'cpython-3.12-windows-x86_64-none'
BUILD = pathlib.Path(r'D:\DSH-Data\workspace\installer')
STAGE = BUILD / 'stage'          # 安装包根：install.cmd + payload.zip
PAYLOAD = BUILD / 'payload'      # 真正要装的内容
VERSION = (LIVE / 'VERSION').read_text(encoding='utf-8').strip().lstrip('\ufeff') or '0.0.0'
OUT_EXE = BUILD / f'课堂转写-安装包-v{VERSION}.exe'

if BUILD.exists():
    shutil.rmtree(BUILD)
STAGE.mkdir(parents=True)
PAYLOAD.mkdir(parents=True)

print(f'=== 版本 {VERSION} ===')

# ---------------- 1) 程序文件 ----------------
for name in ['server.py', 'local_asr.py', 'speaker.py', 'export.py', 'cli.py', 'index.html',
             'style.css', 'app.js', 'VERSION', 'README.md', 'SKILL.md', 'app.ico',
             '课堂转写.bat', '停止服务.bat']:
    src = LIVE / name
    if src.exists():
        shutil.copy2(src, PAYLOAD / name)

for d in ('emotion-ball', 'models', 'vendor'):
    if (LIVE / d).is_dir():
        shutil.copytree(LIVE / d, PAYLOAD / d)
        print(f'  已复制 {d}')

# ---------------- 2) 精简 Python 运行时 ----------------
SKIP_TOP = {'site-packages', 'test', 'tests', 'idlelib', 'ensurepip', 'tkinter',
            'turtledemo', 'lib2to3', 'pydoc_data', 'distutils', 'venv',
            'include', 'libs', 'Scripts', 'share', 'Doc', 'tcl'}
SKIP_ANY = {'__pycache__', 'test', 'tests'}

py_dst = PAYLOAD / 'python'
py_dst.mkdir()
copied = 0
for item in PY_SRC.iterdir():
    if item.name in SKIP_TOP:
        continue
    if item.is_file():
        shutil.copy2(item, py_dst / item.name)
        copied += 1
        continue
    for root, dirs, files in __import__('os').walk(item):
        dirs[:] = [d for d in dirs if d not in SKIP_ANY]
        rel = pathlib.Path(root).relative_to(PY_SRC)
        target = py_dst / rel
        target.mkdir(parents=True, exist_ok=True)
        for f in files:
            shutil.copy2(pathlib.Path(root) / f, target / f)
            copied += 1
py_mb = sum(f.stat().st_size for f in py_dst.rglob('*') if f.is_file()) / 1048576
print(f'  已内置 Python 运行时：{copied} 个文件 / {py_mb:.0f} MB')

if not (py_dst / 'python.exe').exists() or not (py_dst / 'pythonw.exe').exists():
    print('  [error] 运行时缺 python.exe / pythonw.exe')
    sys.exit(1)

# ---------------- 3) 打成 payload.zip ----------------
zip_path = STAGE / 'payload.zip'
print('  打包 payload.zip ...')
t0 = time.time()
with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
    for f in PAYLOAD.rglob('*'):
        if f.is_file():
            z.write(f, f.relative_to(PAYLOAD))
print(f'  payload.zip {zip_path.stat().st_size / 1048576:.0f} MB，用时 {time.time()-t0:.0f}s')

# ---------------- 4) install.cmd ----------------
INSTALL = r'''@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 课堂转写 安装程序

set "SRC=%~dp0"
set "TARGET=%LOCALAPPDATA%\课堂转写"
if defined KB_INSTALL_DIR set "TARGET=%KB_INSTALL_DIR%"
set "WORK=%TEMP%\课堂转写_安装"

echo.
echo   ==========================================
echo      课堂转写  安装程序
echo   ==========================================
echo.
echo   安装位置：%TARGET%
echo.

if not exist "%SRC%payload.zip" goto :broken

if exist "%TARGET%\server.py" (
    echo   检测到旧版本，将覆盖程序文件；
    echo   课堂记录 sessions 和 config.json（KEY）会保留。
    echo.
)

echo   正在解压（大约 1-2 分钟，窗口别关）...
if exist "%WORK%" rd /s /q "%WORK%" >nul 2>&1
mkdir "%WORK%" >nul 2>&1
tar -xf "%SRC%payload.zip" -C "%WORK%"
if errorlevel 1 (
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Expand-Archive -LiteralPath '%SRC%payload.zip' -DestinationPath '%WORK%' -Force" >nul 2>&1
)
if not exist "%WORK%\server.py" goto :failed

echo   正在复制到安装目录...
if not exist "%TARGET%" mkdir "%TARGET%" >nul 2>&1
robocopy "%WORK%" "%TARGET%" /E /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto :failed
rd /s /q "%WORK%" >nul 2>&1

rem ---------- 卸载脚本 ----------
> "%TARGET%\卸载.bat" echo @echo off
>> "%TARGET%\卸载.bat" echo chcp 65001 ^>nul
>> "%TARGET%\卸载.bat" echo echo 正在停止服务...
>> "%TARGET%\卸载.bat" echo for /f "tokens=5" %%%%p in ('netstat -ano ^^^| findstr ":8787" ^^^| findstr "LISTENING"') do taskkill /PID %%%%p /F ^>nul 2^>^&1
>> "%TARGET%\卸载.bat" echo echo 正在删除程序文件...
>> "%TARGET%\卸载.bat" echo for /d %%%%d in ("%TARGET%\*") do if /i not "%%%%~nxd"=="sessions" rd /s /q "%%%%d" 2^>nul
>> "%TARGET%\卸载.bat" echo del /q "%TARGET%\*.py" "%TARGET%\*.js" "%TARGET%\*.html" "%TARGET%\*.css" "%TARGET%\*.bat" "%TARGET%\*.md" "%TARGET%\*.ico" "%TARGET%\*.txt" "%TARGET%\VERSION" 2^>nul
>> "%TARGET%\卸载.bat" echo reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /f ^>nul 2^>^&1
>> "%TARGET%\卸载.bat" echo del "%%USERPROFILE%%\Desktop\课堂转写.lnk" 2^>nul
>> "%TARGET%\卸载.bat" echo echo.
>> "%TARGET%\卸载.bat" echo echo 已卸载。课堂记录保留在：%TARGET%\sessions
>> "%TARGET%\卸载.bat" echo pause

rem ---------- 桌面快捷方式 ----------
powershell -NoProfile -ExecutionPolicy Bypass -Command "$s=(New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) '课堂转写.lnk')); $s.TargetPath='%TARGET%\课堂转写.bat'; $s.WorkingDirectory='%TARGET%'; $s.IconLocation='%TARGET%\app.ico,0'; $s.Description='课堂实时转写：双击启动，关掉窗口即停止'; $s.Save()" >nul 2>&1

rem ---------- 应用和功能 ----------
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v DisplayName /t REG_SZ /d "课堂转写" /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v DisplayVersion /t REG_SZ /d "%VERSION%" /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v InstallLocation /t REG_SZ /d "%TARGET%" /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v UninstallString /t REG_SZ /d "\"%TARGET%\卸载.bat\"" /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v DisplayIcon /t REG_SZ /d "%TARGET%\app.ico" /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v NoModify /t REG_DWORD /d 1 /f >nul
reg add "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\课堂转写" /v NoRepair /t REG_DWORD /d 1 /f >nul

echo.
echo   安装完成：桌面已生成「课堂转写」图标，双击即可用。
echo.
if /i "%KB_INSTALL_QUIET%"=="1" goto :done
choice /c YN /n /m "   现在启动？(Y/N) "
if errorlevel 2 goto :done
start "" "%TARGET%\课堂转写.bat"

:done
if /i not "%KB_INSTALL_QUIET%"=="1" pause
exit /b 0

:broken
echo   [错误] 安装包不完整（缺 payload.zip）
if /i not "%KB_INSTALL_QUIET%"=="1" pause
exit /b 1

:failed
echo   [错误] 解压或复制失败，检查磁盘空间/杀毒软件拦截
if /i not "%KB_INSTALL_QUIET%"=="1" pause
exit /b 1
'''
INSTALL = INSTALL.replace('%VERSION%', VERSION)
(STAGE / 'install.cmd').write_bytes(INSTALL.replace('\n', '\r\n').encode('utf-8'))
print('  已生成 install.cmd')

# ---------------- 5) SED（IExpress 只认扁平文件列表） ----------------
files = sorted(p.name for p in STAGE.iterdir())
strings = '\r\n'.join(f'FILE{i}={n}' for i, n in enumerate(files))
entries = '\r\n'.join(f'%FILE{i}%=' for i in range(len(files)))
sed = (
    '[Version]\r\nClass=IEXPRESS\r\nSEDVersion=3\r\n[Options]\r\n'
    'PackagePurpose=InstallApp\r\nShowInstallProgramWindow=1\r\nHideExtractAnimation=0\r\n'
    'UseLongFileName=1\r\nInsideCompressed=0\r\nCAB_FixedSize=0\r\nCAB_ResvCodeSigning=0\r\n'
    'RebootMode=N\r\nInstallPrompt=\r\nDisplayLicense=\r\nFinishMessage=\r\n'
    f'TargetName={OUT_EXE}\r\nFriendlyName=课堂转写 安装程序\r\nAppLaunched=install.cmd\r\n'
    'PostInstallCmd=<None>\r\nAdminQuietInstCmd=\r\nUserQuietInstCmd=\r\n'
    'SourceFiles=SourceFiles\r\n'
    f'[Strings]\r\n{strings}\r\n'
    f'[SourceFiles]\r\nSourceFiles0={STAGE}\\\r\n[SourceFiles0]\r\n{entries}\r\n'
)
sed_path = BUILD / 'installer.sed'
sed_path.write_bytes(sed.encode('gbk', errors='replace'))

print('\n=== IExpress 打包（载荷 {0:.0f} MB）==='.format(
    sum(f.stat().st_size for f in STAGE.iterdir() if f.is_file()) / 1048576))
t0 = time.time()
r = subprocess.run([r'C:\Windows\System32\iexpress.exe', '/N', '/Q', str(sed_path)],
                   capture_output=True, text=True, encoding='utf-8', errors='ignore', timeout=7200)
print('退出码:', r.returncode, f'| 耗时 {time.time()-t0:.0f}s')
for stream, text in (('stdout', r.stdout), ('stderr', r.stderr)):
    if text and text.strip():
        print(stream, text.strip()[:400])

if not OUT_EXE.exists():
    print('没有生成 exe')
    sys.exit(1)

size = OUT_EXE.stat().st_size / 1048576
print(f'\n生成成功：{OUT_EXE}（{size:.0f} MB）')
desk = pathlib.Path.home() / 'Desktop'
shutil.copy2(OUT_EXE, desk / OUT_EXE.name)
print('已复制到桌面：', desk / OUT_EXE.name)
