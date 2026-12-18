# 跑全部测试：网关类型检查 + 单元/集成测试 + Agent 测试。
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot

Write-Host "== gateway typecheck ==" -ForegroundColor Cyan
Push-Location (Join-Path $repo "gateway-ts")
npx tsc -p tsconfig.json --noEmit
npx vitest run --reporter=basic
Pop-Location

Write-Host "== agent tests ==" -ForegroundColor Cyan
Push-Location (Join-Path $repo "agent-py")
$env:PYTHONIOENCODING = "utf-8"
python -m pytest tests -q
Pop-Location

Write-Host "全部通过" -ForegroundColor Green
