# napcat

QQ 协议端。把本机 QQNT 客户端 hook 起来，对外提供 OneBot 11 协议，
让程序能收发 QQ 消息。

没有它，整个系统接不到 QQ —— 它是唯一与腾讯服务器通信的部分。

## 目录内容

    napcat/
      NapCat.Shell.zip                  发布包（约 28 MB）
      shell/                            解压后的运行目录
        launcher.bat                    启动器（依赖 Windows Terminal）
        launcher-win10.bat              启动器（只依赖 cmd.exe）
        KillQQ.bat                      结束 QQ 进程
        napcat.mjs                      主程序
        NapCatWinBootMain.exe           注入器
        NapCatWinBootHook.dll           注入用的 DLL
        loadNapCat.js                   加载入口，启动时会被重写
        qqnt.json                       QQ 包描述
        config/
          onebot11.json                 OneBot 连接配置
          napcat.json                   日志等基础配置

这两个 zip 是历史产物，当前使用的是 `NapCat.Shell.zip`：

| 文件 | 说明 |
|------|------|
| `NapCat.Shell.zip` | 挂载本机已装的 QQ，**当前使用** |
| `NapCat.Shell.Windows.OneKey.zip` | 自带 QQ 下载器，其下载线路返回 404，未使用 |

## 工作原理

NapCat 不能独立运行，它需要一个真实的 QQ 客户端。

    启动器读注册表找到 QQ 路径
      -> 注入 NapCatWinBootHook.dll 到 QQ 进程
      -> QQ 启动后加载 loadNapCat.js
      -> 进而加载 napcat.mjs
      -> NapCat 建立 OneBot 连接

所以机器上必须装有 QQNT，且启动时需要管理员权限（要往别的进程注入）。

启动器会从注册表读 QQ 安装路径：

    HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\QQ

读不到会报 "provided QQ path is invalid"。

## 通信方向

**NapCat 是客户端，网关是服务端。**

    napcat (客户端)  ---ws--->  网关 (服务端，监听 3001)

配置写在 `shell/config/onebot11.json` 的 `websocketClients` 里：

    {
      "network": {
        "websocketServers": [],
        "websocketClients": [
          {
            "name": "agent-qq-gateway",
            "enable": true,
            "url": "ws://127.0.0.1:3001/onebot",
            "messagePostFormat": "array",
            "reconnectInterval": 5000,
            "token": "",
            "heartInterval": 30000
          }
        ]
      }
    }

**方向搞反会怎样**：如果填到 `websocketServers`，NapCat 会去监听 3001，
而网关也在监听 3001，两个服务端抢同一个端口，永远连不上。
`websocketClients` 才是「NapCat 主动连出去」。

`messagePostFormat` 用 `array`（消息段数组），解析起来更可靠。

## 配置文件读取顺序

NapCat 优先读 `onebot11_{QQ号}.json`，找不到才用 `onebot11.json` 兜底。

所以登录后 NapCat 的 WebUI 可能按 QQ 号另存一份配置，届时以 WebUI 里
显示的为准。排查连接问题时先确认没有 `onebot11_xxx.json` 覆盖了你的配置。

## 启动

    powershell -ExecutionPolicy Bypass -File scripts\start-napcat.ps1

**需要你本人扫码登录** —— 登录的是你的 QQ 账号。

脚本会自动提权、结束普通模式的 QQ、并优先使用 `launcher-win10.bat`。

手动启动也可以，但要注意：

- 必须用管理员权限运行
- Windows 10 或未装 Windows Terminal 的机器用 `launcher-win10.bat`
- QQ 若以普通模式开着，先跑 `KillQQ.bat`

**首次登录后建议在 NapCat WebUI 登录并修改默认密码。** WebUI 地址和 token
会在启动日志里打印，形如：

    [info] [NapCat] [WebUi] WebUi User Panel Url: http://127.0.0.1:6099/webui?token=xxxxx

## 常见问题

**启动了没反应**

`launcher.bat` 用 Windows Terminal（`wt.exe`）提权，没装的话会静默失败。
改用 `launcher-win10.bat`。

**报 provided QQ path is invalid**

注册表里找不到 QQ 安装路径。确认 QQ 已正常安装。

**QQ 以普通模式在跑，NapCat 起不来**

NapCat 要接管 QQ 进程。先 `KillQQ.bat` 结束它。

**启动日志里没有 WebUI 地址**

WebUI 端口是 6099，被占用时会自动 +1，最多尝试 100 次。
看日志里的实际端口。

**QQ 提示需要更新**

不要急着更新。NapCat 需要 QQ build ≥ 40768，但过新的版本可能改动
内部结构导致注入失效。发布说明里会标注适配到哪个版本。
若要更新，先确认 NapCat 有新版本支持它。

**账号被冻结**

这是使用第三方协议端的固有风险，与 NapCat 本身无关。
用小号接入，不要用主号。

## 版本要求

| 项目 | 要求 |
|------|------|
| 操作系统 | Windows |
| QQNT | build ≥ 40768 |
| NapCat | v4.18.28（当前使用） |

QQ build 号可在 `C:\Program Files\Tencent\QQNT\versions\config.json`
的 `curVersion` 里看到，例如 `9.9.28-46928` 表示 build 46928。

这是官方发布说明里写的门槛（"QQ版本推荐使用 40768+ 版本 最低可以使用40768版本"）。
`qqnt.json` 里的 `version` 字段是打包时的基准版本，不是兼容性要求。

## 更新 NapCat

    Remove-Item -Recurse -Force napcat\shell
    powershell -ExecutionPolicy Bypass -File scripts\setup-napcat.ps1

会重新下载最新版本并解压。配置文件也要留意是否被覆盖 ——
需要的话先把 `shell/config/` 备份出来。

## 注意

这是一个独立于本项目的第三方工具。它与本项目的接口只有一处：
`shell/config/onebot11.json` 里那个 WebSocket 地址。
其余部分本项目不依赖，也不应改动。
