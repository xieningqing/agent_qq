@echo off
chcp 65001 >nul
setlocal
title QQ Agent - 一键启动

REM 如果端口被占用，尝试以管理员权限重启本脚本（以便结束旧进程）
fltmc >nul 2>&1
if errorlevel 1 set "IS_ADMIN=0"
if not errorlevel 1 set "IS_ADMIN=1"

cd /d "%~dp0"

REM 协议端（NapCat）要注入 QQ.exe，必须管理员权限；同时也能干净地停止旧进程。
if "%IS_ADMIN%"=="0" (
    echo 正在以管理员权限重新启动...
    powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process -FilePath '%~f0' -Verb RunAs" 2>nul
    if errorlevel 1 (
        echo [提示] 提权失败或已取消。将以普通权限继续，协议端可能无法启动。
        echo.
    ) else (
        exit /b 0
    )
)

echo.
echo ====================================
echo    QQ Agent 一键启动
echo ====================================
echo.

set "FAILED=0"

echo [检查] Python / Node.js / npm / curl ...
where python >nul 2>&1 || (echo   [错误] 未找到 python & set "FAILED=1")
where node   >nul 2>&1 || (echo   [错误] 未找到 node   & set "FAILED=1")
where npm    >nul 2>&1 || (echo   [错误] 未找到 npm    & set "FAILED=1")
where curl   >nul 2>&1 || (echo   [错误] 未找到 curl   & set "FAILED=1")
if "%FAILED%"=="1" (
    echo.
    echo 请先安装缺少的依赖，并确保它们在 PATH 中。
    pause
    exit /b 1
)

for /f "delims=" %%v in ('python --version 2^>^&1') do echo   Python: %%v
for /f "delims=" %%v in ('node --version 2^>^&1') do echo   Node.js: %%v
echo.

if not exist "logs" mkdir "logs"

echo [检查] 端口占用 ...
call :port_busy 8002 && (echo   [错误] 端口 8002 被占用 & echo   请先运行 stop.bat & set "FAILED=1")
call :port_busy 8000 && (echo   [错误] 端口 8000 被占用 & echo   请先运行 stop.bat & set "FAILED=1")
if "%FAILED%"=="1" (
    if not "%IS_ADMIN%"=="1" (
        echo.
        echo [提示] 占用端口的进程可能以管理员权限启动，stop.bat 无法结束它。
        echo        请右键本脚本 -^> "以管理员身份运行"，或运行 stop.bat 时选择管理员身份。
    )
    echo.
    pause
    exit /b 1
)
echo   端口 8002 / 8000 可用
echo.

if not exist "agent-py\run.py" (
    echo [错误] 未找到 agent-py\run.py
    pause
    exit /b 1
)
if not exist "gateway-ts\package.json" (
    echo [错误] 未找到 gateway-ts\package.json
    pause
    exit /b 1
)
if not exist "gateway-ts\node_modules" (
    echo [提示] 首次运行，正在安装 Gateway 依赖 ...
    pushd "gateway-ts"
    call npm install
    if errorlevel 1 (
        popd
        echo [错误] npm install 失败
        pause
        exit /b 1
    )
    popd
)

echo [1/2] 启动 Agent (python run.py) ...
pushd "agent-py"
start "QQ-Agent" /MIN cmd /c "python run.py > ..\logs\run-agent.out.log 2>&1"
popd

echo [2/2] 启动 Gateway (npm run start) ...
pushd "gateway-ts"
start "QQ-Gateway" /MIN cmd /c "npm run start > ..\logs\run-gateway.out.log 2>&1"
popd

echo.
echo 等待服务就绪（首次启动可能需要 20-60 秒）...
echo.

call :wait_http "Agent" "http://127.0.0.1:8000/health" 90
if errorlevel 1 (
    echo.
    echo [失败] Agent 未能在 90 秒内就绪。日志：logs\run-agent.out.log
    echo ----- 日志尾部 -----
    powershell -NoProfile -Command "if (Test-Path 'logs\run-agent.out.log') { Get-Content 'logs\run-agent.out.log' -Tail 25 }"
    echo --------------------
    pause
    exit /b 1
)

call :wait_http "Gateway" "http://127.0.0.1:8002/health" 90
if errorlevel 1 (
    echo.
    echo [失败] Gateway 未能在 90 秒内就绪。日志：logs\run-gateway.out.log
    echo ----- 日志尾部 -----
    powershell -NoProfile -Command "if (Test-Path 'logs\run-gateway.out.log') { Get-Content 'logs\run-gateway.out.log' -Tail 25 }"
    echo --------------------
    pause
    exit /b 1
)

echo.
echo ====================================
echo    启动成功
echo ====================================
echo.
echo   管理界面:  http://127.0.0.1:8002/admin/
echo   NapCat UI: http://localhost:6099
echo.
echo   日志目录:  logs\
echo   停止服务:  stop.bat
echo.
echo 下一步：打开管理界面 ->「总览」-> 点击「登录指南」完成 QQ 扫码登录。
echo.
start "" "http://127.0.0.1:8002/admin/"
echo 按任意键关闭此窗口（服务继续在后台运行）...
pause >nul
exit /b 0

:port_busy
netstat -ano | findstr /C:":%~1" | findstr "LISTENING" >nul 2>&1
exit /b %errorlevel%

:wait_http
set "W_NAME=%~1"
set "W_URL=%~2"
set /a W_MAX=%~3
set /a W_N=0
:wait_http_loop
set /a W_N+=1
if %W_N% gtr %W_MAX% exit /b 1
curl -s -o nul --max-time 2 "%W_URL%" >nul 2>&1
if not errorlevel 1 (
    echo   [OK] %W_NAME% 已就绪
    exit /b 0
)
if %W_N% equ 1 echo   [..] 等待 %W_NAME% ...
timeout /t 1 /nobreak >nul
goto wait_http_loop
