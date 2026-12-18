@echo off
chcp 65001 >nul
setlocal enabledelayedexpansion
title QQ Agent - 停止服务

cd /d "%~dp0"

echo.
echo ====================================
echo    QQ Agent 停止服务
echo ====================================
echo.

set /a STOPPED=0
set "NEED_ADMIN=0"

echo 停止 Gateway (端口 8002) ...
call :kill_port 8002

echo 停止 Agent (端口 8000) ...
call :kill_port 8000

echo.
if exist "logs\run\agent.pid" del /q "logs\run\agent.pid" >nul 2>&1
if exist "logs\run\gateway.pid" del /q "logs\run\gateway.pid" >nul 2>&1

ping -n 2 127.0.0.1 >nul
netstat -ano | findstr /C:":8002" | findstr "LISTENING" >nul 2>&1 && set "NEED_ADMIN=1"
netstat -ano | findstr /C:":8000" | findstr "LISTENING" >nul 2>&1 && set "NEED_ADMIN=1"

echo ====================================
echo    已停止 %STOPPED% 个进程
echo ====================================
echo.
if "%NEED_ADMIN%"=="1" (
    echo [未完成] 仍有进程占用 8002/8000，通常是因为它们以管理员权限启动。
    echo          请右键 stop.bat -^> "以管理员身份运行"。
    echo.
)
echo 注意：NapCat / QQ 未被停止，需要时请在任务管理器结束 QQ.exe。
echo.
pause
exit /b 0

:kill_port
for /f "tokens=5" %%a in ('netstat -ano ^| findstr /C:":%~1" ^| findstr "LISTENING"') do (
    taskkill /F /PID %%a >nul 2>&1
    if !errorlevel! equ 0 (
        echo   [OK] 已结束 PID %%a
        set /a STOPPED+=1
    ) else (
        echo   [失败] 无法结束 PID %%a（可能权限不足）
    )
)
exit /b 0
