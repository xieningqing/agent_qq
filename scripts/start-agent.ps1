# 启动 Python Agent 服务。
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
Set-Location (Join-Path $repo "agent-py")

if (-not $env:LLM_API_KEY) {
    Write-Host "提示：未设置 LLM_API_KEY，Agent 无法调用模型。" -ForegroundColor Yellow
}

$env:PYTHONIOENCODING = "utf-8"
python run.py @args
