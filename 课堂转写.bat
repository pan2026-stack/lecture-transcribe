@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 课堂转写
set "APP=%~dp0"
if "%APP:~-1%"=="\" set "APP=%APP:~0,-1%"
rem 正式双击时永远是 8787；LT_PORT 只给自测用（不动线上服务）
set "PORT=8787"
if defined LT_PORT set "PORT=%LT_PORT%"
set "URL=http://127.0.0.1:%PORT%"
set "FLAG=%APP%\logs\stop.flag"
cd /d "%APP%"

rem ---------- 0) 守护等待模式 ----------
rem 由主流程 start /b 拉起；等 /api/ping 通了才启动 watchdog，绝不抢在服务之前。
set "PYW="
if exist "%APP%\python\pythonw.exe" set "PYW=%APP%\python\pythonw.exe"
if not defined PYW for %%p in (pythonw.exe) do if not defined PYW if exist "%%~$PATH:p" set "PYW=%%~$PATH:p"
if /i "%~1"=="__guard" goto :guard

echo.
echo   ==========================================
echo      课堂实时转写
echo   ==========================================
echo.

if not exist "%APP%\server.py" goto :nodir

rem ---------- 1) 浏览器 ----------
set "BROWSER="
call :trybrowser "%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
call :trybrowser "%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"
call :trybrowser "%ProgramFiles%\Google\Chrome\Application\chrome.exe"
call :trybrowser "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"

rem ---------- 2) python ----------
set "PY="
if exist "%APP%\python\python.exe" set "PY=%APP%\python\python.exe"
if not defined PY for %%p in (python.exe) do if not defined PY if exist "%%~$PATH:p" set "PY=%%~$PATH:p"
if not defined PY goto :nopy

if /i "%~1"=="dry" goto :dry

rem ---------- 3) 清掉上次「停止服务」留下的标记（否则这次起不来）----------
if exist "%FLAG%" del /q "%FLAG%" >nul 2>&1

rem ---------- 4) 先打开 App 窗口，再前台启动服务 ----------
rem 前台运行：这个黑窗口就是服务本身，关掉窗口 = 停止服务。
rem 守护不抢跑：先起一个后台等待器，/api/ping 通了才拉起 watchdog（见 :guard）。
echo   正在启动服务...
if /i not "%~1"=="noopen" call :openapp
call :startguard

"%PY%" "%APP%\server.py" --port %PORT%
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" goto :failed

echo.
echo   服务已停止。
goto :done

:failed
echo.
echo   [错误] 服务没有正常启动（退出码 %RC%）。
echo   最常见原因是端口 %PORT% 已经被另一个实例占用。
echo   可以先运行「停止服务.bat」，再重新双击本文件。
if exist "%APP%\logs\server.log" call :showlog
pause
goto :done

:dry
echo   [dry] 端口=%PORT%
echo   [dry] 目录=%APP%
echo   [dry] Python=%PY%
echo   [dry] 浏览器=%BROWSER%
echo   [dry] 退出标记=%FLAG%
goto :done

:showlog
echo   ---- server.log 最后 10 行 ----
powershell -NoProfile -Command "Get-Content -LiteralPath '%APP%\logs\server.log' -Tail 10 -Encoding UTF8 -ErrorAction SilentlyContinue"
goto :eof

:trybrowser
if not defined BROWSER if exist "%~1" set "BROWSER=%~1"
goto :eof

:openapp
if defined BROWSER (
    start "" "%BROWSER%" --app="%URL%" --window-size=1440,900
) else (
    start "" "%URL%"
)
goto :eof

:startguard
rem 后台拉起同一份 bat 的 :guard 分支（/b = 不新开窗口，关控制台时一起结束）
if not defined PYW (
    echo   [提示] 没找到 pythonw.exe，本次不启动守护（服务照常运行）。
    goto :eof
)
start "" /b "%~f0" __guard
goto :eof

:guard
rem 等 /api/ping 真的返回 200 再启动守护；最多等 120 秒，超时就放弃，什么都不拉起。
powershell -NoProfile -ExecutionPolicy Bypass -Command "$u='%URL%/api/ping'; for($i=0;$i -lt 120;$i++){ try { if((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 $u).StatusCode -eq 200){ exit 0 } } catch {}; Start-Sleep -Milliseconds 500 }; exit 1" >nul 2>&1
if errorlevel 1 exit /b 0
rem 注意：--dir 不能用 "%~dp0"（结尾的 \ 会把引号转义掉，Python 收到带引号的坏路径），
rem 这里统一用去掉尾部反斜杠的 %APP%；脚本路径仍用 "%~dp0watchdog.pyw"。
start "" /min "%PYW%" "%~dp0watchdog.pyw" --port %PORT% --dir "%APP%"
exit /b 0

:nodir
echo   [错误] 找不到 server.py：
echo   %APP%
goto :done

:nopy
echo   [错误] 找不到可用的 Python。
echo   这个安装包应该自带 python，请检查：
echo   %APP%\python\python.exe
echo   没有的话多半是被杀毒软件删了，重新安装一次即可。
goto :done

:done
exit /b 0
