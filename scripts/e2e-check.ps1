# 端到端检查：假 NapCat + 真网关 + 真 Agent + 假 LLM，验证工具调用闭环。
$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$env:PYTHONIOENCODING = "utf-8"
python (Join-Path $PSScriptRoot "e2e_check.py")
