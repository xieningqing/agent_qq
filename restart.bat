@echo off
chcp 65001 >nul
setlocal
title QQ Agent - 重启服务

cd /d "%~dp0"

echo.
echo ====================================
echo    QQ Agent 重启
echo ====================================
echo.

echo [1/2] 停止现有服务 ...
call stop.bat

echo.
echo [2/2] 重新启动 ...
call start.bat
