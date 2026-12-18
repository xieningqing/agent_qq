# scripts

启动与测试脚本。

所有脚本都用 PowerShell 编写，从仓库任意位置执行都可以 —— 它们内部会自己
定位仓库根目录。建议加 `-ExecutionPolicy Bypass` 避免执行策略拦截。

## 一览

| 脚本 | 用途 | 何时用 |
|------|------|--------|
| `setup-napcat.ps1` | 下载并解压 NapCat，写好 OneBot 配置 | 首次，只做一次 |
| `start-all.ps1` | 启动 Agent、网关和 NapCat | 每次，推荐 |
| `stop-all.ps1` | 停止后台的 Agent 与网关 | 每次，需要时 |
| `start-agent.ps1` | 启动 Python Agent | 每次 |
| `start-gateway.ps1` | 启动 TypeScript 网关 | 每次 |
| `start-napcat.ps1` | 拉起 QQ 并注入 NapCat | 每次，需要你扫码 |
| `run-tests.ps1` | 跑全部单元与集成测试 | 改动后 |
| `e2e-check.ps1` | 端到端验证 | 改动后 |

## 一键启动

    powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1

这条命令会先启动 Agent 和网关，确认两个健康检查都通过后，再启动需要管理员
权限和扫码登录的 NapCat。成功时会打印管理台地址：

    http://127.0.0.1:8002/admin/

只想验证后端、不启动 QQ 时：

    powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1 -SkipNapCat

停止由一键脚本启动的后台进程：

    powershell -ExecutionPolicy Bypass -File scripts\stop-all.ps1

该停止脚本不会结束 NapCat/QQ，避免丢失登录状态；需要退出 QQ 时请单独关闭。
日志和 PID 文件写在 `logs\` 与 `logs\run\`。

## 手动启动顺序

三个进程需要同时运行，开三个终端窗口。
一键脚本不可用或需要单独查看某个进程的输出时，按下面的方式手动启动。

**窗口 1**

    powershell -ExecutionPolicy Bypass -File scripts\start-agent.ps1

**窗口 2**

    powershell -ExecutionPolicy Bypass -File scripts\start-gateway.ps1

**窗口 3**

    powershell -ExecutionPolicy Bypass -File scripts\start-napcat.ps1

前两个没有依赖顺序，谁先起都可以。第三个是 NapCat，登录后会自动连到网关，
所以建议先起前两个。

## 各脚本说明

### start-all.ps1

    powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1

后台启动 Agent 与网关，等待 `http://127.0.0.1:8000/health` 和
`http://127.0.0.1:8002/health` 返回正常，然后前台启动 NapCat。

可选参数：

    -SkipNapCat             只启动 Agent 与网关
    -AgentConfig <路径>     Agent 配置文件
    -GatewayConfig <路径>   网关配置文件

### stop-all.ps1

    powershell -ExecutionPolicy Bypass -File scripts\stop-all.ps1

按 `logs\run\*.pid` 停止一键脚本启动的 Agent 和网关。

### setup-napcat.ps1

    powershell -ExecutionPolicy Bypass -File scripts\setup-napcat.ps1

下载约 28 MB 的 `NapCat.Shell.zip` 并解压到 `napcat/shell/`，
同时写入 `napcat/shell/config/onebot11.json`。

三个步骤都有幂等保护，重复运行会跳过已完成的部分。

如果下载中断（网络慢时常见），重新运行会从断点续传。

**为什么用 Shell 版而不是 OneKey 版**：OneKey 包里的安装器会自行下载 QQ，
那条下载线路在部分网络下返回 404；Shell 版挂载本机已装的 QQ，
不依赖那个下载源。

### start-agent.ps1

    powershell -ExecutionPolicy Bypass -File scripts\start-agent.ps1

在 `agent-py/` 目录下执行 `python run.py`，监听 `127.0.0.1:8000`。

未设置 `LLM_API_KEY` 时会给出黄色提示，但仍会启动 —— 方便先验证服务本身，
不过这时候发消息会收到「模型调用失败」。

可以直接传配置文件路径：

    powershell -ExecutionPolicy Bypass -File scripts\start-agent.ps1 config\my-agent.yaml

### start-gateway.ps1

    powershell -ExecutionPolicy Bypass -File scripts\start-gateway.ps1

在 `gateway-ts/` 目录下运行网关。

首次运行会检测到缺少 `node_modules` 并自动执行 `npm install`。

监听两个端口：`8002` 管理接口与页面，`3001` 等待 NapCat 连接。

同样支持传配置文件路径。

### start-napcat.ps1

    powershell -ExecutionPolicy Bypass -File scripts\start-napcat.ps1

**这个脚本需要你本人参与** —— 它会拉起 QQ 并弹出二维码，需要手机扫码登录。

脚本自动处理三件事：

1. **请求管理员权限**。NapCat 要向 QQ 进程注入 DLL，必须提权。
   若当前不是管理员，会用 UAC 提示重新启动自己。
2. **结束普通模式的 QQ**。若 QQ 正以普通模式运行，NapCat 无法接管，
   脚本会先结束它。已经处于 NapCat 模式则跳过。
3. **选择合适的启动器**。优先用 `launcher-win10.bat`，因为它只依赖
   `cmd.exe`；`launcher.bat` 依赖 Windows Terminal（`wt.exe`），
   很多机器没装，直接用会静默失败。

如果脚本没反应，检查是否点了 UAC 的「否」。

### run-tests.ps1

    powershell -ExecutionPolicy Bypass -File scripts\run-tests.ps1

依次执行：

1. 网关类型检查（`tsc --noEmit`）
2. 网关测试（`vitest`）
3. Python 测试（`pytest`）

任何一步失败都会中断。当前共 116 个测试：网关 58 个，Python 58 个。

### e2e-check.ps1

    powershell -ExecutionPolicy Bypass -File scripts\e2e-check.ps1

端到端验证，不需要 API key，也不需要 QQ 登录。

它做的事情：

1. 起一个假 LLM，说 OpenAI 的 `/chat/completions` 协议
2. 起真实的 agent-py 和网关进程，用临时配置，不碰你的 `config/`
3. 起一个假的 NapCat，通过 WebSocket 发消息
4. 跑两个场景：
   - 模型要天气工具 → 网关执行 → 真实调用 Open-Meteo → 结果回喂 → 回复发出
   - 模型要 MCP 文件工具 → Agent 进程内执行 → 真实读文件 → 结果回喂 → 回复发出
5. 结束后清理进程和临时文件

日志写在 `logs/e2e_agent.log` 和 `logs/e2e_gateway.log`。
失败时脚本会把这两份日志的尾部打印出来。

## 常见的坑

**执行策略拦截**

脚本无法运行而报执行策略错误时，加上 `-ExecutionPolicy Bypass`。

**PowerShell 中文乱码**

脚本文件保存为 UTF-8 with BOM，Windows PowerShell 5.1 才能正确显示中文。
如果你自己改脚本，注意保持 BOM。

**端口被占用**

默认端口是 8000（Agent）、8002（网关管理）、3001（OneBot）、
6099（NapCat WebUI）。冲突时改对应的配置文件。

**改完配置没生效**

脚本只是启动器，不负责重载。配置文件里大部分改动立即生效，
MCP server 列表保存后会自动通知重连，其余情况重启对应进程。
