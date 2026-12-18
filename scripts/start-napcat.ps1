# 启动 NapCat（QQ 协议端）。
#
# 两个发布的包启动方式不同：
#   NapCat.Shell.zip          挂载本机已安装的 QQ。就是当前使用的方式。
#   NapCat.Shell.Windows.OneKey.zip
#                            自带 QQ 的安装器，但安装器会自行下载 QQ，
#                             在部分网络下返回 404，故不采用。
#
# NapCat 需要管理员权限，因为它要往 QQ 进程里注入 DLL。
# 会拉起 QQ 并显示扫码窗口，登录只能由你本人完成。

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$shell = Join-Path $repo "napcat\shell"

if (-not (Test-Path (Join-Path $shell "launcher.bat"))) {
    Write-Host "NapCat 尚未就绪，请先运行 scripts/setup-napcat.ps1" -ForegroundColor Red
    exit 1
}

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Write-Host "需要管理员权限，正在提权…" -ForegroundColor Yellow
    Start-Process powershell -Verb RunAs -ArgumentList "-ExecutionPolicy Bypass -File `"$PSCommandPath`""
    exit
}

# 普通模式下运行的 QQ 必须结束，否则 NapCat 无法接管它的进程。
$qq = Get-Process QQ -ErrorAction SilentlyContinue
if ($qq) {
    $isNapCat = Get-CimInstance Win32_Process -Filter "Name='QQ.exe'" |
        Where-Object { $_.CommandLine -like "*NapCatWinBoot*" }
    if (-not $isNapCat) {
        Write-Host "检测到普通模式的 QQ，正在结束它…" -ForegroundColor Yellow
        & (Join-Path $shell "KillQQ.bat")
        Start-Sleep -Seconds 2
    }
}

Write-Host "启动 NapCat…" -ForegroundColor Cyan
Write-Host "首次登录会弹出二维码，请在手机上扫码。" -ForegroundColor Yellow
Write-Host "登录后 NapCat 会自动连到 ws://127.0.0.1:3001/onebot（配置见 shell/config/onebot11.json）。" -ForegroundColor Yellow
Write-Host ""

# launcher.bat 依赖 Windows Terminal (wt.exe) 提权，未安装时会失败；
# launcher-win10.bat 用 cmd.exe，依赖更少，这里优先使用它。
$launcher = if (Test-Path (Join-Path $shell "launcher-win10.bat")) {
    "launcher-win10.bat"
} else {
    "launcher.bat"
}

Push-Location $shell
try {
    & ".\$launcher"
} finally {
    Pop-Location
}
