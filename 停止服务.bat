@echo off
chcp 65001 >nul
setlocal EnableExtensions
title 课堂转写 - 停止服务
set "APP=%~dp0"
if "%APP:~-1%"=="\" set "APP=%APP:~0,-1%"
rem 正式运行时是 8787；LT_PORT 只给自测用（不动线上服务）
set "PORT=8787"
if defined LT_PORT set "PORT=%LT_PORT%"
set "URL=http://127.0.0.1:%PORT%"
set "FLAG=%APP%\logs\stop.flag"

rem ---------- 0) 第一件事：先写退出标记 ----------
rem 守护每一轮都先看 stop.flag；这一步必须赶在任何查找/通知/杀进程之前，
rem 否则守护可能在服务退出后的几秒里把它拉回来。找不到服务时也照写。
if not exist "%APP%\logs" mkdir "%APP%\logs" >nul 2>&1
> "%FLAG%" echo %DATE% %TIME% source=stop-bat reason=port=%PORT%

echo.
echo   正在停止服务...

rem ---------- 1) 只查找：本目录的 server.py 在不在（标记已在开头写好）----------
rem 只认 python/pythonw，且命令行里同时有「本安装目录」和 server.py 的进程
set "OUR_PIDS="
for /f "usebackq delims=" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=$env:APP; $p=@(Get-CimInstance Win32_Process).Where({ ($_.Name -eq 'python.exe' -or $_.Name -eq 'pythonw.exe') -and $_.CommandLine -and $_.CommandLine.Contains($d) -and $_.CommandLine.Contains('server.py') }); $p.ProcessId -join ','"`) do set "OUR_PIDS=%%p"

rem 端口只作兜底：监听者必须也来自本目录的 server.py，才承认是「本程序的服务」
set "PORT_PIDS="
for /f "usebackq delims=" %%p in (`powershell -NoProfile -ExecutionPolicy Bypass -Command "$d=$env:APP; $c=@(Get-NetTCPConnection -LocalPort %PORT% -ErrorAction SilentlyContinue); $ok=@(); foreach($x in $c){ $q=Get-CimInstance Win32_Process -Filter ('ProcessId=' + $x.OwningProcess) -ErrorAction SilentlyContinue; if($q -and $q.CommandLine -and $q.CommandLine.Contains($d) -and $q.CommandLine.Contains('server.py')){ $ok += $x.OwningProcess } }; $ok -join ','"`) do set "PORT_PIDS=%%p"

if not defined OUR_PIDS if not defined PORT_PIDS goto :nothing

rem ---------- 2) 请服务自己优雅退出（它会先把后台整理任务收尾）----------
if not exist "%APP%\logs" mkdir "%APP%\logs" >nul 2>&1
rem 开头已经写过（保留最早的时间戳）；这里只在极端情况下补写一次
if not exist "%FLAG%" > "%FLAG%" echo %DATE% %TIME% source=stop-bat reason=%PORT%
if exist "%FLAG%" (
    echo   已写退出标记：%FLAG%
) else (
    echo   [警告] 写不了退出标记，下面直接强制结束。
)

set "ASKED="
if defined PORT_PIDS call :ask_quit
if defined ASKED (
    echo   已通知服务退出，正在等它收尾...
    call :wait_quit
) else (
    echo   服务没有响应（可能本来就没在跑），直接清理进程。
)

rem ---------- 3) 只结束上面校验过的 PID（taskkill /PID，绝不按端口/镜像名批量杀）----------
set "KILLED="
if defined OUR_PIDS call :kill_many "%OUR_PIDS%"
if defined PORT_PIDS call :kill_many "%PORT_PIDS%"
if defined KILLED (
    echo   本目录的服务进程已结束。
) else (
    echo   本目录的服务进程已经不在了。
)

echo.
echo   服务已经停了。下次照常双击桌面「课堂转写」就行。
echo.
pause
exit /b 0

:nothing
echo.
echo   没有找到本程序的服务（安装目录：%APP%）。
echo   端口 %PORT% 上如果跑着别的程序，不会动它；本次没有结束任何进程。
echo.
pause
exit /b 0

:ask_quit
set "PY="
if exist "%APP%\python\python.exe" set "PY=%APP%\python\python.exe"
if not defined PY for %%p in (python.exe) do if not defined PY if exist "%%~$PATH:p" set "PY=%%~$PATH:p"
if defined PY (
    "%PY%" -c "import sys,urllib.request;r=urllib.request.Request(sys.argv[1]+'/api/shutdown',data=b'{}',headers={'Content-Type':'application/json'},method='POST');print(urllib.request.urlopen(r,timeout=3).read().decode('utf-8'))" "%URL%" >nul 2>&1
    if not errorlevel 1 set "ASKED=1"
)
if not defined ASKED (
    curl -s -X POST -H "Content-Type: application/json" -d "{}" "%URL%/api/shutdown" >nul 2>&1
    if not errorlevel 1 set "ASKED=1"
)
goto :eof

:wait_quit
rem 最多等 8 秒；服务在等后台整理任务时会久一点
set "ALIVE="
for /l %%i in (1,1,8) do if not defined ALIVE (
    if defined PY (
        "%PY%" -c "import socket,sys;s=socket.socket();s.settimeout(0.5);sys.exit(0 if s.connect_ex(('127.0.0.1',%PORT%))==0 else 1)" >nul 2>&1
    ) else (
        powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; $t=$c.ConnectAsync('127.0.0.1',%PORT%); if($t.Wait(800) -and $c.Connected){ exit 0 } else { exit 1 }" >nul 2>&1
    )
    if not errorlevel 1 (
        set "ALIVE=1"
        ping -n 2 127.0.0.1 >nul
    )
)
if defined ALIVE call :recheck
if not defined ALIVE echo   服务已退出。
if defined ALIVE echo   服务还在收尾，继续清理进程。
goto :eof

:recheck
rem 循环里第一次连上就 set ALIVE；服务可能在这 1 秒内退出，再确认一次再下结论
if defined PY (
    "%PY%" -c "import socket,sys;s=socket.socket();s.settimeout(0.5);sys.exit(0 if s.connect_ex(('127.0.0.1',%PORT%))==0 else 1)" >nul 2>&1
) else (
    powershell -NoProfile -Command "$c=New-Object Net.Sockets.TcpClient; $t=$c.ConnectAsync('127.0.0.1',%PORT%); if($t.Wait(800) -and $c.Connected){ exit 0 } else { exit 1 }" >nul 2>&1
)
if errorlevel 1 set "ALIVE="
goto :eof

:kill_many
for %%p in (%~1) do call :kill_one %%p
goto :eof

:kill_one
if "%~1"=="" goto :eof
if "%~1"=="0" goto :eof
taskkill /PID %~1 /F >nul 2>&1
if not errorlevel 1 set "KILLED=1"
goto :eof
