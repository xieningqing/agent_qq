# 一键启动 Agent、网关和 NapCat。
#
# Agent 与网关先在后台启动并写入 PID；两者健康检查通过后，再启动需要管理员
# 权限和扫码的 NapCat。这样任何一步失败都能提前暴露，而不是等到扫码后才发现
# 后端并没有起来。

param(
    [string]$AgentConfig = "",
    [string]$GatewayConfig = "",
    [switch]$SkipNapCat
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $repo "logs"
$pidDir = Join-Path $logDir "run"
New-Item -ItemType Directory -Force -Path $logDir, $pidDir | Out-Null

function Wait-Health {
    param(
        [string]$Name,
        [string]$Url,
        [int]$TimeoutSeconds = 60
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-RestMethod -Uri $Url -TimeoutSec 2
            if ($response.ok) {
                Write-Host "  $Name 已就绪" -ForegroundColor Green
                return $true
            }
        } catch {
            Start-Sleep -Milliseconds 800
        }
    }
    return $false
}

function Start-Background {
    param(
        [string]$Name,
        [string]$ScriptPath,
        [string]$ConfigPath,
        [string]$OutLog,
        [string]$ErrLog
    )
    $arguments = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $ScriptPath)
    if ($ConfigPath) { $arguments += $ConfigPath }
    $process = Start-Process powershell `
        -ArgumentList $arguments `
        -WorkingDirectory $repo `
        -WindowStyle Hidden `
        -RedirectStandardOutput $OutLog `
        -RedirectStandardError $ErrLog `
        -PassThru
    Write-Host "已启动 $Name (PID $($process.Id))" -ForegroundColor Cyan
    return $process
}

function Stop-RecordedProcess {
    param([string]$Name, [string]$PidFile)
    if (-not (Test-Path $PidFile)) { return }
    $recordedPid = 0
    if (-not [int]::TryParse((Get-Content $PidFile -Raw).Trim(), [ref]$recordedPid)) {
        Remove-Item $PidFile -Force
        return
    }
    Stop-ProcessTree -ProcessId $recordedPid -Name $Name
    Remove-Item $PidFile -Force
}

function Stop-ProcessTree {
    param([int]$ProcessId, [string]$Name)
    if (-not (Get-Process -Id $ProcessId -ErrorAction SilentlyContinue)) { return }
    $children = Get-CimInstance Win32_Process -Filter "ParentProcessId=$ProcessId" -ErrorAction SilentlyContinue
    foreach ($child in $children) {
        Stop-ProcessTree -ProcessId $child.ProcessId -Name $Name
    }
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
    Write-Host "已回滚 $Name (PID $ProcessId)" -ForegroundColor Yellow
}

function Assert-PortsFree {
    param([int[]]$Ports)
    $busy = @()
    foreach ($port in $Ports) {
        $listeners = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
        foreach ($listener in $listeners) {
            $busy += $listener
        }
    }
    if ($busy.Count -eq 0) { return }
    Write-Host "以下端口已被占用，未启动任何进程：" -ForegroundColor Red
    foreach ($item in $busy) {
        $proc = Get-Process -Id $item.OwningProcess -ErrorAction SilentlyContinue
        $name = if ($proc) { $proc.ProcessName } else { "PID $($item.OwningProcess)" }
        Write-Host ("  {0}  {1} (PID {2})" -f $item.LocalPort, $name, $item.OwningProcess)
    }
    Write-Host "先停止旧实例，或先用 scripts\stop-all.ps1 清理。" -ForegroundColor Yellow
    exit 1
}

Write-Host "QQ Agent 一键启动" -ForegroundColor Cyan
Write-Host "仓库：$repo"
Write-Host ""

Assert-PortsFree -Ports @(8002, 8000)

$agentOut = Join-Path $logDir "run-agent.out.log"
$agentErr = Join-Path $logDir "run-agent.err.log"
$gatewayOut = Join-Path $logDir "run-gateway.out.log"
$gatewayErr = Join-Path $logDir "run-gateway.err.log"

$agent = Start-Background `
    -Name "Agent" `
    -ScriptPath (Join-Path $PSScriptRoot "start-agent.ps1") `
    -ConfigPath $AgentConfig `
    -OutLog $agentOut `
    -ErrLog $agentErr
$agent.Id | Set-Content (Join-Path $pidDir "agent.pid")

$gateway = Start-Background `
    -Name "网关" `
    -ScriptPath (Join-Path $PSScriptRoot "start-gateway.ps1") `
    -ConfigPath $GatewayConfig `
    -OutLog $gatewayOut `
    -ErrLog $gatewayErr
$gateway.Id | Set-Content (Join-Path $pidDir "gateway.pid")

if (-not (Wait-Health -Name "Agent" -Url "http://127.0.0.1:8000/health" -TimeoutSeconds 60)) {
    Write-Host "Agent 启动失败，请查看 $agentOut 和 $agentErr" -ForegroundColor Red
    Stop-RecordedProcess -Name "网关" -PidFile (Join-Path $pidDir "gateway.pid")
    exit 1
}

if (-not (Wait-Health -Name "网关" -Url "http://127.0.0.1:8002/health" -TimeoutSeconds 60)) {
    Write-Host "网关启动失败，请查看 $gatewayOut 和 $gatewayErr" -ForegroundColor Red
    Stop-RecordedProcess -Name "Agent" -PidFile (Join-Path $pidDir "agent.pid")
    exit 1
}

Write-Host ""
Write-Host "管理台：http://127.0.0.1:8002/admin/" -ForegroundColor Green
Write-Host "网关与 Agent 正在后台运行。停止请执行 scripts\stop-all.ps1" -ForegroundColor Cyan

if ($SkipNapCat) {
    Write-Host "已跳过 NapCat（-SkipNapCat）" -ForegroundColor Yellow
    exit 0
}

Write-Host ""
Write-Host "接下来启动 NapCat，需要二维码登录和管理员权限。" -ForegroundColor Yellow
& (Join-Path $PSScriptRoot "start-napcat.ps1")
