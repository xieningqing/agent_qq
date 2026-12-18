# 启动 TypeScript 网关。
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $repo "gateway-ts")

if (-not (Test-Path "node_modules")) {
    Write-Host "首次运行，安装依赖..." -ForegroundColor Cyan
    npm install --no-audit --no-fund
}

npx tsx src/index.ts @args
