# 下载并解压 NapCat（QQ 协议端）。不启动、不登录。
#
# 用 NapCat.Shell.zip 而不是 OneKey 包：Shell 版挂载本机已装的 QQ，
# OneKey 版会自行下载 QQ，其下载线路在部分网络下返回 404。

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$dir = Join-Path $repo "napcat"
New-Item -ItemType Directory -Force -Path $dir | Out-Null

$version = "v4.18.28"
$zip = Join-Path $dir "NapCat.Shell.zip"
$url = "https://github.com/NapNeko/NapCatQQ/releases/download/$version/NapCat.Shell.zip"

if (-not (Test-Path $zip)) {
    Write-Host "下载 NapCat $version ... (约 28 MB，网络慢时会重试续传)" -ForegroundColor Cyan
    curl.exe -sS -L --retry 5 --retry-delay 3 --retry-all-errors -C - -o $zip $url
}

$dest = Join-Path $dir "shell"
if (-not (Test-Path (Join-Path $dest "launcher.bat"))) {
    Write-Host "解压到 $dest ..." -ForegroundColor Cyan
    Expand-Archive -Path $zip -DestinationPath $dest -Force
}

# OneBot 配置：NapCat 作为客户端连到网关的 WebSocket。
$cfgDir = Join-Path $dest "config"
New-Item -ItemType Directory -Force -Path $cfgDir | Out-Null
$onebotPath = Join-Path $cfgDir "onebot11.json"

if (-not (Test-Path $onebotPath)) {
    $onebot = [ordered]@{
        network = [ordered]@{
            httpServers      = @()
            httpClients      = @()
            websocketServers = @()
            websocketClients = @(
                [ordered]@{
                    name               = "agent-qq-gateway"
                    enable             = $true
                    url                = "ws://127.0.0.1:3001/onebot"
                    messagePostFormat  = "array"
                    reportSelfMessage  = $false
                    reconnectInterval  = 5000
                    token              = ""
                    debug              = $false
                    heartInterval      = 30000
                }
            )
        }
        musicSignUrl       = ""
        enableLocalFile2Url = $false
        parseMultMsg       = $false
    }
    $onebot | ConvertTo-Json -Depth 10 | Set-Content -Path $onebotPath -Encoding utf8
    Write-Host "已写入 OneBot 配置: $onebotPath" -ForegroundColor Green
}

Write-Host ""
Write-Host "NapCat 已就绪: $dest" -ForegroundColor Green
Write-Host "下一步: scripts/start-napcat.ps1 (会拉起 QQ 并弹出扫码登录)" -ForegroundColor Green
