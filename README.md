# QQ 个人 AI Agent

一个跑在自己机器上的私人 AI 助手，通过个人 QQ 小号接入。

## Linux Docker 部署（正式路径）

Linux 服务器使用 `deploy/` 下的 Docker Compose，运行 NapCat、NoneBot2、Gateway 和 Agent：

```text
NapCat → OneBot 11 → NoneBot2 → Gateway → agent-py
```

不需要在宿主机安装 QQ，也不需要 Windows 管理员权限。Docker 版 NapCat 仍在容器内运行 Linux QQ。

```bash
cd deploy
bash setup.sh
# 编辑 .env，填写 LLM_API_KEY；GATEWAY_AUTH_TOKEN 已由 setup.sh 自动生成
docker compose up -d --build
```

启动后打开 `http://127.0.0.1:8002/admin/`。首次进入会引导创建管理员用户名和密码，之后用该账号登录。完整部署、扫码、升级、备份和恢复步骤见 [deploy/README.md](deploy/README.md)。

日常运维：

```bash
cd deploy
bash repair.sh              # 更新代码后重建 Agent、Gateway、NoneBot
docker compose ps           # 查看容器状态
docker compose logs --tail=100 gateway agent-py nonebot
bash reset-admin-password.sh # 仅忘记管理员密码时使用
```

在 QQ 里跟它说话，它会理解需求、按需调用工具、记住该记的事，再把结果发回来。
能力以插件形式增减，也可以挂载 MCP 扩展。

## 目录

- [功能概览](#功能概览)
- [架构](#架构)
- [目录结构](#目录结构)
- [环境要求](#环境要求)
- [快速开始](#快速开始)
  - [Windows 本地开发](#windows-本地开发)
  - [第 1 步：安装依赖](#第-1-步安装依赖)
  - [第 2 步：配置](#第-2-步配置)
  - [第 3 步：准备 QQ 协议端](#第-3-步准备-qq-协议端)
  - [第 4 步：启动服务](#第-4-步启动服务)
  - [第 5 步：验证](#第-5-步验证)
- [配置参考](#配置参考)
- [分步验证](#分步验证)
- [测试](#测试)
- [故障排查](#故障排查)
- [已知边界](#已知边界)
- [核心模块详解](#核心模块详解)
  - [QQ 接入层](#qq-接入层)
  - [消息处理流水线](#消息处理流水线)
  - [权限模型](#权限模型)
  - [会话窗口](#会话窗口)
  - [记忆系统](#记忆系统)
  - [工具系统](#工具系统)
  - [插件系统](#插件系统)
  - [MCP 集成](#mcp-集成)
  - [定时任务](#定时任务)
  - [限流与成本控制](#限流与成本控制)
  - [管理页面](#管理页面)
- [API 接口](#api-接口)
- [数据落盘](#数据落盘)
- [相关文档](#相关文档)

## 功能概览

| 能力 | 说明 |
|------|------|
| 私聊对话 | 直接发消息即可，支持多轮 |
| 群聊 | 只有被 @ 机器人才响应，其他消息不消耗模型调用 |
| 权限分档 | owner / authorized / public 三档，代码判定而非提示词 |
| Function tools | 内置天气、时间，可扩展 |
| 插件热插拔 | 放入目录即生效，改动自动重载，卸载前排空在飞调用 |
| MCP | 支持 stdio 传输，工具自动带前缀，掉线可恢复 |
| 记忆 | 私人长期记忆，仅私聊，按 QQ 号隔离，可增删改查 |
| 会话窗口 | 按 token 预算滑动，滑出内容压成滚动摘要 |
| 定时任务 | cron 调度，产物发送到指定会话 |
| 限流与预算 | 按会话限速，每日 token 硬上限 |
| 管理页面 | 配置、工具、任务、记忆、会话的图形界面 |
| 服务间鉴权 | 可选的共享口令，默认只绑回环地址 |
| V2 扩展 | 模型路由与故障切换、会话队列/去重/取消、网页总结、价格监控、群角色、文件处理、快捷指令、持久化用量与调试台 |

## 架构

两个独立进程，职责分开。

    +-------------------+          +--------------------+
    |   gateway-ts      |  HTTP    |    agent-py        |
    |   TypeScript      | -------> |    Python          |
    |                   |          |                    |
    |  OneBot 接入      | <------- |    Agent loop      |
    |  权限判定         |  工具调用 |    LLM 调用        |
    |  插件加载         |          |    会话窗口        |
    |  工具执行         |          |    记忆            |
    |  定时任务         |          |    MCP client      |
    |  管理页与 API     |          |                    |
    +-------------------+          +--------------------+
             ^                              |
             | WebSocket (OneBot 11)        | stdio (JSON-RPC)
             |                              v
    +-------------------+          +--------------------+
    |  NapCat + QQNT    |          |   MCP servers      |
    +-------------------+          +--------------------+

    完整数据流：

    QQ 消息
      -> NapCat (协议端)
      -> 网关 (OneBot 11 解析、判档、限流)
      -> Agent (组装上下文、调模型)
      -> 工具执行 (内置/插件走网关，MCP 走 Agent 本进程)
      -> Agent (回喂结果、生成回复)
      -> 网关 -> NapCat -> QQ

### 为什么是两个进程

Python 那边的模型生态最完整，所以 Agent loop、LLM 调用、记忆、MCP 都在 Python。
QQ 对接和插件运行时用 TypeScript，因为 OneBot 生态和 MCP 的 Node 实现都在那边。
两者通过 HTTP 通信，接口很窄：一次对话请求，加一次工具执行回调。

### 权限判定的位置

这是这套设计里最容易被做错的地方。所有工具的可见性和可调用性由**同一个谓词**
决定，位于 `agent-py/app/agent/authorize.py`。

内置工具、插件工具、MCP 工具都经过它过滤。模型只会看到自己有权使用的工具，
即使它编造一个没被提供的工具名，派发层也会拒绝执行。

## 目录结构

    agent_qq/
      README.md                      本文档
      PRD_v1_QQ_Agent.md             需求文档
      Personal_AI_Agent_开发手册_v4_定案版.md
      .env.example                   环境变量样例

      config/
        gateway.yaml                 网关配置
        agent.yaml                   Agent 配置

      gateway-ts/                    TypeScript 网关
        src/
          index.ts                   进程入口与装配
          config.ts                  配置加载与深合并
          configschema.ts            配置校验（zod）
          permission.ts              档位判定
          pipeline.ts                消息流水线
          registry.ts                工具注册表
          ratelimit.ts               限流与预算
          scheduler.ts               cron 调度器
          agentclient.ts             调用 Agent 的 HTTP 客户端
          logger.ts                  结构化日志
          onebot/
            client.ts                OneBot WebSocket 服务端
            parse.ts                 事件解析
            types.ts                 OneBot 类型
          tools/builtin.ts           内置工具
          plugins/loader.ts          插件加载与热重载
          admin/server.ts            管理 API 与静态页
        public/index.html            管理页面（单文件，无构建）
        plugins/hello/               示例插件
        tests/                       网关测试

      agent-py/                      Python Agent
        run.py                       进程入口
        app/
          main.py                    FastAPI 应用与路由
          config.py                  配置加载
          context.py                 会话窗口
          schemas.py                 请求响应模型
          agent/
            loop.py                  Agent 主循环
            authorize.py             权限谓词（核心）
            executor.py              回调网关执行工具
            prompts.py               系统提示词
            toolresults.py           大结果落盘
          llm/client.py              OpenAI 兼容客户端
          memory/store.py            记忆存储
          mcp/client.py              MCP 客户端
        tests/                       Agent 测试

      mcp-servers/                   MCP server 本地安装
      napcat/                        QQ 协议端
      data/                          运行期数据
      scripts/                       启动与测试脚本

## 环境要求

| 项目 | 要求 | 检查方式 |
|------|------|----------|
| 操作系统 | Windows | NapCat 依赖本机 QQNT 客户端 |
| Python | 3.11 或更高 | `python --version` |
| Node.js | 20 或更高 | `node --version` |
| QQNT | 已安装，build ≥ 40768 | 见下方说明 |
| 网络 | 能访问 LLM 服务 | 内置天气工具还需访问 Open-Meteo |

确认 QQ 版本是否满足要求：

    type "C:\Program Files\Tencent\QQNT\versions\config.json"

看 `curVersion` 字段，例如 `9.9.28-46928`，其中 `46928` 就是 build 号，
需要 ≥ 40768。

若缺少 Python 或 Node.js，先装好再继续。Python 依赖里包含 FastAPI 和
uvicorn，Node 依赖里包含 fastify 和 ws。

## 快速开始

### Windows 本地开发

下面的三窗口和 PowerShell 启动脚本只用于 Windows 本机开发与调试。正式 Linux 部署请使用本文开头的 Docker 路径和 [deploy/README.md](deploy/README.md)，不要混用两套启动方式。

从零到能用一共五步。前四步可以照着做，第五步需要你本人扫码。

整条流程的产物是三个同时运行的进程：

    agent-py     监听 8000     负责思考、记忆、工具调度
    gateway-ts   监听 8002     管理接口与页面
                 监听 3001     等 NapCat 连入
    NapCat       监听 6099     管理界面（连上后作客户端连 3001）

### 第 1 步：安装依赖

三个目录分别安装。只做一次，之后跳过。

    cd gateway-ts
    npm install --no-audit --no-fund

    cd ..\agent-py
    pip install -r requirements.txt

    cd ..\mcp-servers
    npm install --no-audit --no-fund

第三个目录是可选的，只在你要用 MCP 工具时需要。已装好的
`server-filesystem` 就是通过它接入的。

装完可以验证一下：

    cd ..\agent-py
    python -c "import fastapi, uvicorn, httpx, yaml, mcp; print('ok')"

打印 `ok` 说明依赖齐全。若提示某个模块找不到，重跑 `pip install -r requirements.txt`。

### 第 2 步：配置

分三件事，都在这一步做完。

#### 2.1 模型密钥

模型是必须配置的，否则 Agent 无法工作。

    copy .env.example .env

用编辑器打开 `.env`，至少填 `LLM_API_KEY`：

    LLM_BASE_URL=https://api.openai.com/v1
    LLM_API_KEY=sk-你的密钥
    LLM_MODEL=gpt-4o-mini

任何兼容 OpenAI `/chat/completions` 的服务都可以。用第三方服务时改
`LLM_BASE_URL` 和 `LLM_MODEL` 即可，不用动代码。

`.env` 已经在 `.gitignore` 里，不会被提交。

#### 2.2 权限

打开 `config\gateway.yaml`，把你的 QQ 号填进 `owner_qq`：

    permission:
      owner_qq: ["你的QQ号"]
      whitelist: []
      base_tools:
        - get_weather
        - get_time
      group_policy: {}

**这一步不能省。** 留空时所有人都会被当作 public 档，只能用两个基础工具，
插件工具和 MCP 都用不了，配置管理页也改不动权限。

想给某个群开更高权限，加进 `group_policy`：

    group_policy:
      "123456789":
        tier: authorized

#### 2.3 服务间口令（可选）

两个服务默认只监听 `127.0.0.1`，本机可信时可以不设。

若机器上还跑着其他不可信程序，给两边配上同一个口令：

    # config/agent.yaml
    service:
      auth_token: "换成随机串"

    # config/gateway.yaml
    agent:
      auth_token: "与上面一致"
      heartbeat:
        interval_seconds: 5
        failure_threshold: 3

配好后 `/v1/*` 接口需要 `Authorization: Bearer <口令>`，
`/health` 始终开放供探活。网关会按上述心跳设置周期检查 Agent，
连续失败达到阈值后标记为失联。

字段的完整说明见后面的[配置参考](#配置参考)。

### 第 3 步：准备 QQ 协议端

    powershell -ExecutionPolicy Bypass -File scripts\setup-napcat.ps1

这条命令下载约 28 MB 的 NapCat 并解压到 `napcat\shell\`，
同时写好 OneBot 连接配置。三步都有幂等保护，重复运行会跳过已完成的部分；
下载中断的话重跑会断点续传。

跑完应该看到：

    NapCat 已就绪: ...\napcat\shell
    下一步: scripts/start-napcat.ps1 (会拉起 QQ 并弹出扫码登录)

脚本用的是 `NapCat.Shell.zip`，它挂载本机已装的 QQ，不改动 QQ 本体。
另一个 OneKey 包会自行下载 QQ，那条线路当前返回 404，所以没用它。

### 第 4 步：启动服务

推荐用一键脚本：

    powershell -ExecutionPolicy Bypass -File scripts\start-all.ps1

它会先启动 Agent 和网关，确认健康检查通过后，再启动需要扫码的 NapCat。
成功后会输出管理台地址：

    http://127.0.0.1:8002/admin/

需要停止时：

    powershell -ExecutionPolicy Bypass -File scripts\stop-all.ps1

下面保留手动三窗口方式，便于单独排查某个进程。

需要三个终端窗口同时运行。**先起前两个，再起第三个**，这样 NapCat
登录后能直接连上。

#### 窗口 1 — Agent

    powershell -ExecutionPolicy Bypass -File scripts\start-agent.ps1

正常输出类似：

    INFO:     Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)
    ... [INFO] agent: agent ready model=gpt-4o-mini
    ... [INFO] app.mcp.client: mcp server sysfile contributed 14 tools

若看到黄色提示说未设置 `LLM_API_KEY`，说明第 2.1 步没做完。

`contributed 14 tools` 那行是正常的 —— filesystem MCP 提供了 14 个文件工具。

#### 窗口 2 — 网关

    powershell -ExecutionPolicy Bypass -File scripts\start-gateway.ps1

首次运行会自动执行 `npm install`。正常输出类似：

    [INFO] onebot ws listening {"port":3001,"path":"/onebot"}
    [INFO] admin api listening {"url":"http://127.0.0.1:8002"}
    [INFO] ready {"registry_version":"...","tools":3}

**这时可以先去验证前两个服务**，浏览器打开 <http://127.0.0.1:8002/admin/>，
顶部「网关」和「Agent」两个指示灯应该是绿的，「QQ」是红的。红的正常，
因为 NapCat 还没起。

#### 窗口 3 — NapCat

    powershell -ExecutionPolicy Bypass -File scripts\start-napcat.ps1

**这一步需要你本人操作。** QQ 会启动并弹出登录二维码，用手机扫码。

脚本自动处理三件事：

- 请求管理员权限（NapCat 要往 QQ 进程注入 DLL，必须提权）
- 结束以普通模式运行的 QQ，否则 NapCat 无法接管
- 优先使用 `launcher-win10.bat`，因为 `launcher.bat` 依赖
  Windows Terminal，很多机器没装，直接用会静默失败

扫码成功后，NapCat 会自动连到网关的 3001 端口，不需要额外操作。

### 第 5 步：验证

回到管理页 <http://127.0.0.1:8002/admin/>，三个指示灯应该都是绿的。

| 指示灯 | 绿色含义 | 红了怎么办 |
|--------|----------|-----------|
| 网关 | 管理接口正常 | 看窗口 2 的报错 |
| Agent | Agent 可达，会显示模型名 | 看窗口 1 的报错，确认 8000 端口在听 |
| QQ | OneBot 已连上 | 看窗口 3，确认扫码成功 |

命令行也能查：

    curl http://127.0.0.1:8002/health

    {"ok":true,"uptime_s":12,"tools":3,"registry_version":"...","onebot_connected":true}

`onebot_connected` 为 `true` 就说明整条链路通了。

然后实际试一下：私聊机器人发句话，或在群里 @ 它。第一次可以让它查天气，
这个工具不需要额外配置。

### 启动顺序小结

    start-all.ps1        每次，一键启动（推荐）
    stop-all.ps1         停止后台的 Agent 与网关
    setup-napcat.ps1     只做一次
    start-agent.ps1      每次，窗口 1
    start-gateway.ps1    每次，窗口 2
    start-napcat.ps1     每次，窗口 3，需要扫码

三个进程都关掉后重启，顺序不变。NapCat 的登录状态通常会保持，
不一定每次都扫码。

## 配置参考

这一节是字段的完整清单。首次配置只需要看
[快速开始](#第-2-步配置)里的三步。

两个文件分别对应两个服务，环境变量优先级高于文件里的值。

### 环境变量

复制 `.env.example` 为 `.env`，或直接设为系统环境变量。

| 变量 | 作用 | 默认 |
|------|------|------|
| `LLM_API_KEY` | 模型密钥，必填 | 空 |
| `LLM_BASE_URL` | 模型服务地址 | `https://api.openai.com/v1` |
| `LLM_MODEL` | 模型名 | `gpt-4o-mini` |
| `GATEWAY_BASE_URL` | Agent 回调网关的地址 | `http://127.0.0.1:8002` |
| `AGENT_AUTH_TOKEN` | Agent 的共享口令 | 空 |
| `LOG_LEVEL` | 日志级别 `debug`/`info`/`warn`/`error` | `info` |

### 网关配置 `config/gateway.yaml`

`agent` — 如何访问 Agent 服务

| 字段 | 说明 | 默认 |
|------|------|------|
| `base_url` | Agent 地址 | `http://127.0.0.1:8000` |
| `timeout_ms` | 单次对话超时 | `60000` |
| `auth_token` | 调用 Agent 时携带的口令 | 空 |

`onebot` — QQ 协议端接入

| 字段 | 说明 | 默认 |
|------|------|------|
| `ws_port` | 网关监听的 WebSocket 端口 | `3001` |
| `ws_path` | 监听路径 | `/onebot` |
| `access_token` | 连接鉴权，留空不校验 | 空 |

`server` — 管理接口

| 字段 | 说明 | 默认 |
|------|------|------|
| `http_port` | 管理 API 端口 | `8002` |
| `host` | 监听地址 | `127.0.0.1` |
| `auth_token` | 管理 API 口令，留空不校验 | 空 |

`permission` — 权限

| 字段 | 说明 |
|------|------|
| `owner_qq` | 主人 QQ 号列表，拥有全部权限 |
| `whitelist` | 授权用户 QQ 号列表 |
| `base_tools` | public 档可用的工具名单 |
| `group_policy` | 按群号覆盖档位，形如 `"123456": { tier: authorized }` |

`rate_limit` — 频率限制

| 字段 | 说明 | 默认 |
|------|------|------|
| `window_seconds` | 限流窗口长度 | `60` |
| `max_requests` | 窗口内最大请求数 | `20` |

`daily_token_budget` — 每个会话每天可用的 token 上限，默认 `200000`。
按本地日期计算，跨天重置。

`session_idle_timeout` — 会话空闲多久后回收。私聊 `1800` 秒，群聊 `600` 秒。

`mcp_servers` — MCP server 列表，字段见 [MCP 集成](#mcp-集成)。

`scheduled_tasks` — 定时任务列表，字段见 [定时任务](#定时任务)。

`plugins_dir` — 插件目录，相对 `gateway-ts/`，默认 `plugins`。

管理台「工具与插件」页支持上传插件 ZIP、启停、重新加载和删除。插件目录在 Docker 部署中挂载到 `gateway-plugins` 卷，重启容器后仍保留。

### Skills

管理台「Skills」页维护写给 Agent 的工作方法。Skill 保存为 `data/skills/<id>/SKILL.md`，启用的 Skill 会在每轮对话中注入系统提示词，无需重启。支持新建、编辑、启停、搜索，以及导入单个 `SKILL.md` 或包含多个 `SKILL.md` 的 ZIP。Docker 部署中目录位于 `agent-data` 卷的 `/app/data/skills`。

### Agent 配置 `config/agent.yaml`

`service` — 服务本身

| 字段 | 说明 | 默认 |
|------|------|------|
| `host` | 监听地址 | `127.0.0.1` |
| `port` | 端口 | `8000` |
| `log_level` | 日志级别 | `info` |
| `auth_token` | `/v1/*` 的访问口令 | 空 |

`llm` — 模型

| 字段 | 说明 | 默认 |
|------|------|------|
| `base_url` | 接口地址 | OpenAI 官方 |
| `api_key` | 密钥 | 空 |
| `model` | 模型名 | `gpt-4o-mini` |
| `temperature` | 采样温度 | `0.3` |
| `max_tokens` | 单次生成上限 | `1024` |

管理页「模型与渠道」页签把连接和模型分开：渠道保存服务地址、密钥和启停状态，
模型保存模型名、采样参数并引用一个渠道。可以配置多个渠道和多个模型，再选择
默认模型；运行时始终使用默认模型中选中的渠道。旧版单模型和早期多模型配置会
自动迁移。环境变量 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 继续覆盖
当前默认模型。

`memory` — 记忆

| 字段 | 说明 | 默认 |
|------|------|------|
| `enabled` | 是否启用 | `true` |
| `max_entries` | 单用户最多条目数 | `200` |
| `max_inject_tokens` | 注入上下文的上限 | `4000` |
| `store_path` | 存储目录 | `data/memory` |

`context` — 会话窗口

| 字段 | 说明 | 默认 |
|------|------|------|
| `max_messages` | 窗口内最多消息数 | `20` |
| `max_tokens` | 窗口 token 预算 | `6000` |
| `summary_target_tokens` | 滚动摘要的长度上限 | `300` |
| `private_idle_seconds` | 私聊空闲回收 | `1800` |
| `group_idle_seconds` | 群聊空闲回收 | `600` |

### 改配置的注意事项

**保存会重写文件。** 通过管理页或 `PUT /v1/config` 保存时，网关会用
YAML 序列化整份配置写回，**注释不会保留**。若你在意注释，改完文件后
不要再用管理页保存。

**改动大多立即生效。** 权限、限流、工具名单改完即生效。
MCP server 列表保存后会自动通知 Agent 重连。手工改文件则需要重启对应进程。

## 分步验证

如果启动后有问题，可以从下往上逐层检查。

**第一层：Agent 进程**

    curl http://127.0.0.1:8000/health

应该返回 `{"ok":true,"model":"...","llm_configured":true,...}`。
`llm_configured` 为 `false` 说明没配密钥。

**第二层：网关进程**

    curl http://127.0.0.1:8002/health

应该返回含 `"tools":3`、`"registry_version"` 和 `"agent_heartbeat"` 的 JSON。
当 `agent_heartbeat.status` 为 `"unhealthy"` 时，说明 Agent 已连续探测失败。

**第三层：两个进程之间的连接**

    curl http://127.0.0.1:8002/v1/agent/status

这个接口会代理到 Agent。能返回内容说明网关到 Agent 的链路正常。
若返回 502，说明网关连不上 Agent。

**第四层：QQ 接入**

    curl http://127.0.0.1:8002/health

看 `onebot_connected`。为 `false` 说明 NapCat 还没连上。

**第五层：工具清单**

    curl http://127.0.0.1:8002/v1/tools

应该能看到 `get_weather`、`get_time`、`hello_echo`。
MCP 工具不在这里 —— 它们在 Agent 侧，用下面这条查：

    curl http://127.0.0.1:8002/v1/agent/status

返回里的 `mcp.tools` 能看到全部 MCP 工具及其可用状态。

## 测试

    powershell -ExecutionPolicy Bypass -File scripts\run-tests.ps1
    powershell -ExecutionPolicy Bypass -File scripts\e2e-check.ps1

第一个脚本跑网关的类型检查、单元与集成测试，以及全部 Python 测试。
当前共 116 个测试：网关 58 个，Python 58 个，不需要任何外部服务。

第二个脚本做端到端验证。它会拉起真实的两端进程，配一个假 LLM，
跑完整链路，包括两个场景：

- 消息进入 → 模型要天气工具 → 网关执行 → 真实天气 API → 结果回喂 → 回复发出
- 模型要 MCP 文件工具 → Agent 进程内执行 → 真实文件读取 → 结果回喂 → 回复发出

不需要 API key，也不需要 QQ 登录。适合在没配好模型时先验证代码本身。

单独跑某一侧：

    cd gateway-ts; npx vitest run
    cd agent-py;    python -m pytest tests -q

## 故障排查

按启动步骤对应，常见的几类问题。

**第 1 步：依赖装不上**

npm 慢的话换镜像源：`npm config set registry https://registry.npmmirror.com`。
pip 慢的话加 `-i` 参数指定镜像。若某些包需要编译工具，确认 Python 版本
不低于 3.11。

**第 2 步：改了配置没生效**

配置在进程启动时读取。改了 `config/` 下的文件后要重启对应进程。
用管理页保存的除外 —— 那条路径会立即生效。

**第 3 步：setup 脚本下载中断**

重跑同一条命令即可，会从断点续传。若反复失败，检查网络能否访问 GitHub。

**第 4 步：Agent 起不来**

端口 8000 被占用，改 `config/agent.yaml` 的 `service.port`。
或者依赖没装全，重跑 `pip install -r requirements.txt`。

**第 4 步：网关起不来**

端口 8002 或 3001 被占用。`netstat -ano | findstr :8002` 查到进程后
改 `config/gateway.yaml` 里对应的端口。

**第 4 步：NapCat 双击没反应**

`launcher.bat` 依赖 Windows Terminal（`wt.exe`），没装就会静默失败。
用 `launcher-win10.bat`，或走 `scripts\start-napcat.ps1`，后者会自动选择。

**第 4 步：NapCat 报 provided QQ path is invalid**

注册表里找不到 QQ 安装路径。确认 QQ 已正常安装，且装的是 QQNT 版本
（不是旧版 QQ）。

**第 4 步：QQ 以普通模式开着，NapCat 起不来**

NapCat 需要接管 QQ 进程。先运行 `napcat\shell\KillQQ.bat`，
或直接用启动脚本，它会自动处理。

**第 5 步：QQ 指示灯一直红的**

依次确认：NapCat 窗口是否还开着、QQ 是否扫码成功、
`napcat\shell\config\onebot11.json` 里的地址是不是
`ws://127.0.0.1:3001/onebot`、网关窗口 2 是否在运行。

特别注意方向：**网关是 WebSocket 服务端，NapCat 是客户端**。
若 NapCat 配置里填到了 `websocketServers`，会变成两个服务端抢 3001 端口，
永远连不上。正确的字段是 `websocketClients`。

**手机端想发图片但 @ 不了**

先单独发送图片，再发一条 @ 机器人的消息。网关会暂存同一用户两分钟内
发送的图片，并把它接到下一次 @ 触发的对话里。
详见[群聊怎么触发](#群聊怎么触发)。

**发消息没反应**

先看管理页的「会话」页签有没有新建会话，有的话说明消息进来了。
再看「工具与插件」页签确认工具正常。

**回复「模型调用失败」**

`LLM_API_KEY` 没配或无效。到管理页总览看「模型密钥」是否显示已配置。

**工具调用报权限拒绝**

档位判定没过。检查 `config/gateway.yaml` 里的 `owner_qq` 是否填了你自己的号。

**MCP 工具显示离线**

server 进程退出了。到管理页 MCP 页签点「仅重连」，
或调 `POST /v1/agent/mcp/reload`。

## 已知边界

- 个人 QQ 走第三方协议端，账号存在被封风险，建议用小号。
- QQ 客户端需要保持登录，这台机器要长期在线。
- 群聊不做持久记忆，只有会话窗口。窗口过期后对群就是失忆的，
  连「这个群是做什么的」都不记得。这是有意设计，不是缺陷。
- 情景记忆只预留了钩子，没有接写入逻辑。
- 管理页可以编辑 MCP 的 `allowed_tiers`、`group_visibility` 和 `cwd`；
  `command` 与 `endpoint` 仍共用同一个入口，复杂参数建议直接编辑配置文件。
- MCP 目前只实现了 stdio 传输，SSE 和 HTTP 会在连接时明确报未实现。

## 核心模块详解

### 群聊怎么触发

群聊只认一种触发方式：**@ 机器人自己**。@ 群里其他成员、回复机器人消息、
直接聊天都不会触发，也不会消耗模型调用。

手机 QQ 里一进入 @ 选择界面，输入框旁边的附件按钮会消失，因此没法在 @ 的
同时发图片或文件。需要发图时，先单独发送图片，再发一条 @ 机器人的消息。
网关会暂存同一用户两分钟内发送的图片，并把它接到下一次 @ 触发的对话里。

### QQ 接入层

QQ 消息通过 NapCat 接入。NapCat 是一个协议端，它把本机 QQNT 客户端
hook 起来，对外提供 OneBot 11 协议。

通信方向是**反向 WebSocket**：NapCat 作为客户端，主动连到网关监听的
`ws://127.0.0.1:3001/onebot`。

网关侧由 `gateway-ts/src/onebot/client.ts` 实现，它同时负责：

- 接受连接，校验 `access_token`
- 解析事件，区分私聊和群聊
- 发送消息，按 echo id 关联响应
- 长消息自动分片，单条上限 1500 字符

事件解析在 `parse.ts`。它把 OneBot 的消息段数组渲染成纯文本，识别其中的
@ 段，并判断是否 @ 了机器人自己。`stripLeadingMention` 会把开头的 @ 去掉，
免得模型看到协议噪声。

配置写在 `napcat/shell/config/onebot11.json`。需要注意 NapCat 读取顺序是
`onebot11_{QQ号}.json` 优先，找不到才用 `onebot11.json` 作兜底。

### 消息处理流水线

`gateway-ts/src/pipeline.ts` 是消息进入后的主干。一条消息要经过这些判断：

1. **解析事件**。非消息事件、缺少发送者的直接丢弃。
2. **群聊过滤**。群消息若没 @ 机器人，直接返回，不消耗任何模型调用。
3. **判定档位**。私聊按人判定，群聊按群判定。见[权限模型](#权限模型)。
4. **限流检查**。私聊按人计数，群聊按群计数。超限直接回一句提示，不调模型。
5. **组装请求**。算出这个调用者能用的工具清单，连同消息一起发给 Agent。
6. **调用 Agent**。超时或失败会回一句兜底话术，不会把原始错误抛给用户。
7. **发送回复**。群聊回复会 @ 提问者；若这轮用了 `private_reply` 的 MCP 工具，
   正文改走私聊，群里只回一句确认。

### 权限模型

三档，判定依据只有 QQ 号。昵称和群名片都被排除在外，因为用户可以随时修改。

| 档位 | 判定依据 | 可用工具 | 记忆 |
|------|----------|----------|------|
| owner | 在 `owner_qq` 里 | 所有声明了 owner 的工具 | 自己的私人笔记 |
| authorized | 在 `whitelist` 里 | 所有声明了 authorized 的工具 | 自己的私人笔记 |
| public | 其他所有人 | 仅 `base_tools` 白名单 | 无 |

三种来源的工具（内置、插件、MCP）走**同一条**判定：工具自己声明支持哪些档位，
调用者的档位在声明里就可用。owner 和 authorized 都是不设白名单的，所以差别
只在于各工具声明了谁。public 则额外受 `base_tools` 限制，是一份固定名单。

群聊里有两条额外规则：

- **owner 身份是全局的**。群策略不会降级 owner：owner 在群里仍然是 owner。
- **群策略只能给非 owner 用**。`group_policy` 可把某个群整体提到 authorized，
  `tools` 字段还能在该档位基础上进一步收窄。

另外有一条与档位无关的轴：`group_visibility`。它不决定谁能调，只决定
**在群里调用的结果发到哪里**。`private_reply`（默认）会把结果改走私聊，
群里只留一句确认；`public` 才把结果直接发进群。内置工具不声明这个字段，
因此群聊结果正常留在群里。

### 工具开关

档位之外还有两层开关，都是**减法**：档位决定“这类人能拿到什么”，开关决定
“其中哪些不给他”。

| 字段 | 作用范围 | 语义 |
|------|----------|------|
| `disabled_tools` | 所有人 | 全局关闭，优先级最高 |
| `user_policy.<QQ>.disabled_tools` | 单个 QQ 号 | 个人关闭，叠加在全局之上 |

两者都是禁用列表而不是允许列表，因为 owner 和 authorized 默认“全部工具”，
而工具会随插件和 MCP 动态增加——允许列表没法表达“全部，除了这几个”。

个人开关**会跟随本人进入群聊**：私聊里关掉 `send_file`，在群里说话同样用不了。
这与 owner 身份全局有效是一致的设计。

`memory` 是运行时合成的工具，不在注册表里，但同样受这两层开关约束。

实现分两处配合。

**网关侧** `permission.ts` 负责首次判定：谁是哪个档位、这个档位能用哪些工具。
群聊时 `group_policy` 可以把某个群整体提到 authorized，`tools` 字段还能在
该档位基础上进一步收窄。

**Agent 侧** `authorize.py` 负责最终把关。它的 `build_offered` 把内置工具、
插件工具、MCP 工具统一过滤一遍，产出一个「本轮可执行集合」。Agent 主循环
只认这个集合：

- 模型看到的工具清单由它决定
- 派发时若工具名不在集合里，直接拒绝并返回错误给模型
- 记忆工具也走同一套逻辑，只有私聊且档位足够时才加入

这样处理的原因是模型可能编造工具名。只过滤「提供给模型的清单」是不够的，
必须在执行前再查一次。这条规则有专门的测试覆盖，见
`agent-py/tests/test_authorize.py`。

**网关不信任调用方自称的档位。** `/v1/tool-call` 收到请求时，会用
`requester_qq` 从自己的配置重新推导档位，请求里带的 `tier` 只用于比对告警。

### 会话窗口

实现在 `agent-py/app/context.py`。

窗口按 **token 预算**切分，不是按消息条数。按条数切的问题是：一条消息里塞进
几 KB 的工具结果就能吃掉整个上下文；而且滑过去以后，最初那句定义任务的请求
也一起丢了，对话会开始漂移。

规则如下：

- 保留最近 20 条或 6000 token，先到者为准
- 滑出窗口的消息压成滚动摘要（上限 300 token），不直接丢弃
- **第一条用户消息永久钉住**，因为它是定义任务的那句
- 私聊和群聊各自独立，互不可见
- 空闲超时后回收：私聊 30 分钟，群聊 10 分钟

另有一个「未完成任务」标记。若某轮以工具失败结束，会话会被标记为有未完成任务，
此时**不受空闲超时影响**，避免长任务跑到一半被回收。

token 估算用的是一个保守的近似值（中日韩字符约 1 字 1 token，西文约 4 字符 1 token），
宁可高估也不低估。

### 记忆系统

实现在 `agent-py/app/memory/store.py`，存储为每个用户一个 JSON 文件。

设计取舍：**不引入向量库**。这个规模下整份笔记本来就能塞进提示词，
加一层检索只会多一个依赖而不改变行为。等条目数真的上千再考虑。

结构上每条记忆包含：

| 字段 | 说明 |
|------|------|
| `id` | 唯一标识，用于精确修改和删除 |
| `user_id` | 归属用户 |
| `target` | `user` 表示关于用户的稳定事实，`memory` 表示助手自己的工作备忘 |
| `content` | 内容 |
| `write_origin` | 来源，如 `chat` |
| `session_id` | 哪次会话写入的 |
| `created_at` / `updated_at` | 时间戳 |

模型通过一个 `memory` 工具操作它，支持 `add` / `replace` / `remove` / `list`。

几条硬规则：

- **只在私聊产生**。群里说的话永远不写进用户记忆，这从写入端堵死了
  「机器人在群里复述某人私事」的事故，而不是靠提示词兜底。
- **按 QQ 号隔离**。每个授权用户各有一份，互不可见。
- **public 档不写不读**。
- **每轮重新渲染**，而不是钉进会话。这样改写和删除立即生效，不会累积重复内容。
- **无意义输入跳过注入**。「你好」「ok」「谢谢」这类不触发召回，省一次查找，
  也免得过时笔记干扰一句短回复。

超过 1200 字符的工具结果会被写进 `data/tool_results/`，上下文里只保留
600 字符预览和一个文件引用。

### 工具系统

三类来源，统一的接口。

**内置工具**（`gateway-ts/src/tools/builtin.ts`）

| 工具 | 参数 | 返回 | 可用档位 |
|------|------|------|----------|
| `get_weather` | `city` | 天气状况、温度、体感、湿度、风速、当日高低温 | 全部 |
| `get_time` | `timezone`（可选） | 日期时间 | 全部 |
| `send_file` | `path`、`name`（可选） | 把文件上传到 QQ | owner、authorized |

天气走 Open-Meteo 的地理编码加预报接口，不需要 API key。

`send_file` 只能发送 `data/` 和 `output/` 下的文件，路径按仓库根目录解析，
越界会明确报错。私聊触发时文件发给对话者；群里触发时文件发到该群。

**插件工具** — 由插件在加载时注册，见下一节。

**MCP 工具** — 来自外部 MCP server，见 [MCP 集成](#mcp-集成)。

所有工具的执行遵循同一约定：入参是模型给的参数加上调用上下文，返回 JSON。
调用上下文包含 `session_key`、`surface`、`requester_qq`、`tier`、
`allowed_tools`、`group_id`、`message_id`、`request_id`。

Agent 主循环最多允许 4 轮工具调用。超出会停下并告诉用户把问题拆小，
避免模型陷入无限循环。

### 插件系统

实现在 `gateway-ts/src/plugins/loader.ts`。

一个插件就是一个目录，含两个文件：

    plugins/hello/
      plugin.yaml     name / version / entry
      index.mjs       导出 register(api) 和可选的 unregister()

`register` 收到一个 `api` 对象，通过 `api.registerTool()` 注册工具。
完整示例见 `gateway-ts/plugins/hello/`。

热插拔行为：

- 每 5 秒扫描一次插件目录
- 新增目录会自动加载
- 文件变化（比对 manifest 内容与入口 mtime）会重新加载
- **目录被删除会卸载**，工具一并释放
- 卸载顺序：拒绝新调用 → 等在飞的调用排空 → 真正释放

最后一条是关键。热重载和正在执行中的调用会打架，直接释放会让调用方拿到
一个悬空结果。`registry.ts` 用引用计数处理这件事，并有对应测试。

### MCP 集成

实现在 `agent-py/app/mcp/client.py`，传输层用的是 stdio。

**为什么放在 Python 侧**：LLM 和工具循环都在 Python，MCP 的 schema 消费者是
模型，就近实现可以省掉一次跨语言转发。

配置示例：

    mcp_servers:
      - name: sysfile
        transport: stdio
        endpoint: mcp-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js
        args:
          - data/sandbox
        allowed_tiers: [owner]
        group_visibility: private_reply
        enabled: true

| 字段 | 说明 |
|------|------|
| `name` | server 标识，同时作为工具名前缀 |
| `transport` | 目前支持 `stdio` |
| `endpoint` | 入口脚本路径，相对仓库根目录，与 `command` 二选一 |
| `command` | 直接启动的命令（`npx`、`uvx`、`python` 等），与 `endpoint` 二选一 |
| `args` | 传给 server 的参数，对 filesystem 来说就是允许访问的目录 |
| `allowed_tiers` | 哪些档位可以用这些工具 |
| `group_visibility` | `private_reply` 时，群里触发的正文只走私聊 |
| `enabled` | 是否启用 |

`command` 是市面上最常见的挂载方式，比如用 `npx` 拉官方 server：

    mcp_servers:
      - name: filesystem
        transport: stdio
        command: npx
        args:
          - "-y"
          - "@modelcontextprotocol/server-filesystem"
          - "data/sandbox"
        allowed_tiers: [owner]

每个参数在 `args` 里单独一项，客户端不会拼接成一条字符串。Windows 上写裸
`npx` 即可，Agent 启动时会解析成实际的 `npx.cmd`。

管理页 MCP 页签也能配：启动方式选「命令」，命令框可整条粘贴
`npx -y @scope/server data/sandbox`，参数框每行一个参数。

实现细节：

- 走 JSON-RPC 2.0，换行分隔，自己管理 initialize 握手和 id 关联
- 工具名加 `{server}__` 前缀，避免多个 server 撞名
- schema 原样透传给模型，不压成单一签名，因为 MCP 带鉴权、动态 schema
  和会话生命周期，这些塞不进一个 `execute(params)` 里
- **工具级错误会被识别**。MCP 用响应内的 `isError` 表示工具失败，而 JSON-RPC
  层面仍是成功响应。若不检查这个字段，一次越权访问会被当成读取成功
- server 掉线时工具仍保留在清单里但标记为不可用，调用明确返回失败，
  模型看到的是「能力离线」而不是幻觉出一个断掉的调用
- 掉线后可重连，不是终态

工具调用前会按 `tier` 和 `allowed_tiers` 复查一遍，即使调用方绕过了
Agent 主循环也不能直接调到工具。

### 定时任务

实现在 `gateway-ts/src/scheduler.ts`，是一个自研的五字段 cron 解析器。

支持 `*`、列表（`1,2`）、区间（`1-5`）、步长（`*/15`），按本地时间匹配。

配置示例：

    scheduled_tasks:
      - name: morning_news
        schedule: "0 9 * * *"
        target_session: "dm:10000"
        prompt: "总结今天的科技新闻"
        enabled: true

`target_session` 形如 `dm:{QQ号}` 或 `group:{群号}`。

行为：到点后走一遍完整的 Agent 流程，产物发到目标会话。失败会记进
`last_run_status` 并保留任务，可以在管理页或通过
`POST /v1/tasks/{name}/run` 手动重跑。

调度器每 20 秒 tick 一次并按分钟去重，所以即使某次 tick 迟到，
任务仍只会执行一次。

定时任务不使用 QQ 消息触发，因此不受「群聊需 @」的限制。

### 限流与成本控制

实现在 `gateway-ts/src/ratelimit.ts`。

两条独立的限制：

1. **频率限制**。默认 60 秒内最多 20 次。私聊按人计数，群聊按群计数。
   按群计数的理由是：若按人算，群里 20 个人各有一份额度，等于 20 倍敞口。
2. **每日 token 预算**。默认 20 万 token。按本地日期计算，跨天自动重置。
   用 UTC 日期会导致重置点落在北京时间早上 8 点，这不是用户理解的「一天」。

超限时直接回一句提示，不调用模型。public 档会打到模型上，没有上限就是
一张敞开的账单。

### 管理页面

地址 <http://127.0.0.1:8002/admin/>。

单文件实现（`gateway-ts/public/index.html`），与 API 同源，
不需要单独的开发服务器或构建步骤。

| 页签 | 内容 |
|------|------|
| 总览 | 网关、Agent、QQ、MCP 的实时状态，10 秒自动刷新 |
| 权限 | 主人、白名单、public 工具名单、群策略 |
| 工具与插件 | 工具清单、插件列表、重新扫描 |
| MCP | 已连接的 server 与工具、server 配置编辑与重连 |
| 定时任务 | 任务的编辑、启停、立即执行、上次结果 |
| 记忆 | 按 QQ 号查询和删除记忆条目 |
| 会话 | Agent 进程内的活跃会话窗口 |

保存 MCP 配置后，网关会自动通知 Agent 重连，不需要重启。

## API 接口

### 网关

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查与 `agent_heartbeat` 状态，始终开放 |
| GET | `/admin/` | 管理页面 |
| GET | `/v1/tools` | 工具清单与版本哈希 |
| POST | `/v1/tool-call` | 执行工具，档位由网关重新推导 |
| GET | `/v1/plugins` | 已加载插件 |
| POST | `/v1/plugins/reload` | 重新扫描插件目录 |
| GET | `/v1/config` | 读取配置 |
| PUT | `/v1/config` | 合并式更新配置 |
| GET | `/v1/tasks` | 任务列表及上次执行结果 |
| POST | `/v1/tasks/{name}/run` | 立即执行一次 |
| POST | `/v1/deliver` | 向指定会话推送文本 |
| GET | `/v1/agent/status` | 代理 Agent 的健康与 MCP 状态 |
| POST | `/v1/agent/mcp/reload` | 通知 Agent 重连 MCP |
| GET | `/v1/agent/memory` | 分页查询全部代理记忆，支持 `user_id` 筛选 |
| GET | `/v1/agent/memory/{qq}` | 代理记忆查询 |
| DELETE | `/v1/agent/memory/{qq}/{id}` | 代理记忆删除 |
| GET | `/v1/agent/sessions` | 代理会话列表 |

`PUT /v1/config` 是递归合并，只传要改的字段即可。未知字段和非法档位会被
schema 校验拒绝，不会写进配置。这一点很重要：浅合并会静默删掉同一层里
没提到的字段。

### Agent

Agent 的 `/v1/*` 全部要求口令（若配置了）。这些接口主要由网关调用，
一般不需要手工访问。

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查，始终开放 |
| POST | `/v1/turn` | 执行一轮对话 |
| GET | `/v1/memory` | 分页查询全部记忆，支持 `user_id` 筛选 |
| GET | `/v1/memory/{user_id}` | 查询某个用户的记忆 |
| DELETE | `/v1/memory/{user_id}/{entry_id}` | 删除某条记忆 |
| GET | `/v1/mcp` | MCP server 与工具状态 |
| POST | `/v1/mcp/reload` | 重新读取配置并重连 |
| GET | `/v1/sessions` | 活跃会话列表 |

## 数据落盘

| 路径 | 内容 |
|------|------|
| `data/memory/{QQ号}.json` | 私人记忆 |
| `data/tool_results/{request_id}/` | 超大的工具结果原文 |
| `data/sandbox/` | filesystem MCP 允许访问的目录 |
| `logs/` | 运行日志 |

`data/` 和 `logs/` 都在 `.gitignore` 里。

## 相关文档

各模块的详细说明：

| 文档 | 内容 |
|------|------|
| [gateway-ts/README.md](gateway-ts/README.md) | 网关各模块的设计与实现 |
| [agent-py/README.md](agent-py/README.md) | Agent 主循环、权限谓词、记忆、MCP |
| [config/README.md](config/README.md) | 逐字段配置说明 |
| [scripts/README.md](scripts/README.md) | 六个脚本的用途与常见坑 |
| [napcat/README.md](napcat/README.md) | QQ 协议端的工作原理与排查 |
| [mcp-servers/README.md](mcp-servers/README.md) | 如何挂载新的 MCP server |
| [gateway-ts/plugins/README.md](gateway-ts/plugins/README.md) | 插件开发指南 |

设计文档：

| 文档 | 内容 |
|------|------|
| [PRD_v1_QQ_Agent.md](PRD_v1_QQ_Agent.md) | 需求与验收标准 |
| [Personal_AI_Agent_开发手册_v4_定案版.md](Personal_AI_Agent_开发手册_v4_定案版.md) | 架构定案 |
