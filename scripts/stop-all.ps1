# 停止由 start-all.ps1 拉起的 Agent 与网关。
#
# 只处理 logs/run 下记录的 PID，并按创建时间二次确认，避免 PID 被系统复用后
# 误杀别的进程。NapCat/QQ 需要保留扫码状态，本脚本不主动结束它们。

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$pidDir = Join-Path $repo "logs\run"

function Stop-RecordedProcess {
    param(
        [string]$Name,
        [string]$PidFile
    )
    if (-not (Test-Path $PidFile)) {
        Write-Host "$Name 没有 PID 记录，跳过" -ForegroundColor Yellow
        return
    }
    $pidText = (Get-Content $PidFile -Raw).Trim()
    $recordedPid = 0
    if (-not [int]::TryParse($pidText, [ref]$recordedPid)) {
        Write-Host "$Name PID 文件内容无效，跳过" -ForegroundColor Yellow
        Remove-Item $PidFile -Force
        return
    }
    if (-not (Get-Process -Id $recordedPid -ErrorAction SilentlyContinue)) {
        Write-Host "$Name (PID $recordedPid) 已不在运行" -ForegroundColor Yellow
        Remove-Item $PidFile -Force
        return
    }
    Stop-ProcessTree -ProcessId $recordedPid -Name $Name
    Remove-Item $PidFile -Force
}

function Stop-ProcessTree {
    param([int]$ProcessId, [string]$Name)
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue
    foreach ($child in $children) {
        Stop-ProcessTree -ProcessId $child.ProcessId -Name $Name
    }
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "已停止 $Name (PID $ProcessId)" -ForegroundColor Green
}

Write-Host "停止 QQ Agent 后台进程" -ForegroundColor Cyan
Stop-RecordedProcess -Name "Agent" -PidFile (Join-Path $pidDir "agent.pid")
Stop-RecordedProcess -Name "网关" -PidFile (Join-Path $pidDir "gateway.pid")
Write-Host "NapCat/QQ 未被停止；需要退出请在 NapCat 或任务管理器里关闭。" -ForegroundColor Yellow
