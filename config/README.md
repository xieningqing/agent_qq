# config

两个服务的配置文件。环境变量优先级高于这里的值。

| 文件 | 服务 |
|------|------|
| `gateway.yaml` | TypeScript 网关 |
| `agent.yaml` | Python Agent |

## 注意事项

**保存会重写文件。** 通过管理页或 `PUT /v1/config` 保存配置时，
网关会用 YAML 序列化整份配置写回文件，**注释不会保留**。
若你在意注释，改文件后不要再用管理页保存。

**改动大多立即生效。** 权限、限流、工具名单改完即生效。
MCP server 列表在保存后会自动通知 Agent 重连。手工改文件则需要重启对应进程。

**环境变量优先。** 想让密钥不进配置文件，用环境变量。

## gateway.yaml

最少需要改的是 `permission.owner_qq`，填你自己的 QQ 号。
留空时所有人都是 public 档，只能用基础工具 —— 这是安全默认值。

### agent

agent:
  base_url: http://127.0.0.1:8000
  timeout_ms: 60000
  auth_token: ""
  heartbeat:
    interval_seconds: 5
    failure_threshold: 3

网关如何访问 Agent 服务。`auth_token` 需与 `agent.yaml` 里的
`service.auth_token` 一致，留空表示不校验。

网关每 `interval_seconds` 秒探测一次 Agent 的 `/health`。连续失败达到
`failure_threshold` 次后判定为失联，并在网关 `/health` 的
`agent_heartbeat` 字段和管理页中显示异常。

### onebot

    onebot:
      ws_port: 3001
      ws_path: /onebot
      access_token: ""

网关监听的 WebSocket 端口，等 NapCat 连入。`access_token` 是连接鉴权，
留空则不校验。

注意方向：网关是服务端，NapCat 是客户端。两边端口要对应 ——
NapCat 的 `onebot11.json` 里要写 `ws://127.0.0.1:3001/onebot`。

### server

    server:
      http_port: 8002
      host: 127.0.0.1
      auth_token: ""

管理 API 与页面的监听地址。`auth_token` 保护 `/v1/*` 接口，
`/health` 和 `/admin/` 始终开放。留空表示不校验。

### permission

    permission:
      owner_qq: []
      whitelist: []
      base_tools:
        - get_weather
        - get_time
      group_policy: {}

| 字段 | 说明 |
|------|------|
| `owner_qq` | 主人 QQ 号列表，拥有全部工具与配置权限 |
| `whitelist` | 授权用户列表，可用基础工具加 MCP，有私人记忆 |
| `base_tools` | public 档能用的工具名单 |
| `group_policy` | 按群号覆盖档位 |

群策略写法：

    group_policy:
      "123456789":
        tier: authorized
        tools: [get_weather]     # 可选，进一步收窄

判定依据只有 QQ 号，昵称和群名片不参与 —— 后两者用户随时可改。

`owner_qq` 留空意味着没人能管理配置，是刻意的安全默认值。

### rate_limit

    rate_limit:
      window_seconds: 60
      max_requests: 20

私聊按人计数，群聊按群计数。按群计数的理由是：若按人算，群里 20 个人
各有一份额度，等于 20 倍敞口。

### daily_token_budget

    daily_token_budget: 200000

每个会话每天的 token 上限，按**本地日期**计算，跨天自动重置。

用 UTC 日期会让重置点落在北京时间早上 8 点，不是用户理解的「一天」。

调低它会更快触发限流提示，public 档被打时这是主要的成本闸门。

### session_idle_timeout

    session_idle_timeout:
      private_seconds: 1800
      group_seconds: 600

会话空闲多久后回收。群聊给得短是因为话题切换快，公开上下文留久了
既是噪声也是风险。

若某轮以工具失败结束，会话会被标记为有未完成任务，此时不受此超时影响。

### mcp_servers

    mcp_servers:
      - name: sysfile
        transport: stdio
        endpoint: mcp-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js
        args:
          - data/sandbox
        allowed_tiers: [owner]
        group_visibility: private_reply
        enabled: true

字段说明见 [mcp-servers/README.md](../mcp-servers/README.md)。

`endpoint` 和 `args` 里的相对路径按仓库根目录解析。

用 `npx` 这类命令启动时改用 `command`（与 `endpoint` 二选一），参数逐项写在
`args` 里：

    mcp_servers:
      - name: filesystem
        transport: stdio
        command: npx
        args: ["-y", "@modelcontextprotocol/server-filesystem", "data/sandbox"]

### scheduled_tasks

    scheduled_tasks:
      - name: morning_news
        schedule: "0 9 * * *"
        target_session: "dm:10000"
        prompt: "总结今天的科技新闻"
        enabled: true

`schedule` 是五段式 cron：分 时 日 月 周，按本地时间。
支持 `*`、列表（`1,2`）、区间（`1-5`）、步长（`*/15`）。

`target_session` 形如 `dm:{QQ号}` 或 `group:{群号}`。

### plugins_dir

    plugins_dir: plugins

插件目录，相对 `gateway-ts/`。默认 `plugins`。

## agent.yaml

### service

    service:
      host: 127.0.0.1
      port: 8000
      log_level: info
      auth_token: ""

`auth_token` 保护所有 `/v1/*` 接口，`/health` 开放。需与
`gateway.yaml` 里 `agent.auth_token` 一致。

日志级别可选 `debug` / `info` / `warn` / `error`。

### llm

    llm:
      provider: openai
      base_url: https://api.openai.com/v1
      api_key: ""
      model: gpt-4o-mini
      temperature: 0.3
      max_tokens: 1024
      default_model: ""
      channels: []
      models: []

任何兼容 OpenAI `/chat/completions` 的服务都能用。改 `base_url` 和
`model` 即可切换，不需要改代码。

`api_key` 建议用环境变量 `LLM_API_KEY` 提供，避免明文写进文件。

管理页的「模型与渠道」页签使用两层结构。`channels` 保存连接信息
（服务地址、密钥、是否启用），`models` 保存模型名和生成参数，并通过
`channel_id` 引用渠道；`default_model` 指向当前生效模型。运行时会把默认
模型及其渠道同步到上面的单模型字段，因此旧配置和扩展方式继续兼容。

已有单模型或早期多模型配置会在打开管理页时自动迁移为渠道加模型的组合。
页面保存的模型、渠道、上下文和记忆设置写入 `data/secrets.db` 的 `config`
表（密钥仍加密在 `secrets` 表），重启后保留。环境变量 `LLM_API_KEY` 仍优先
于已保存的密钥；`LLM_BASE_URL`、`LLM_MODEL` 只在数据库没有保存配置时作为
初始值，不会覆盖管理页保存的模型。

### gateway

    gateway:
      base_url: http://127.0.0.1:8002
      timeout_ms: 30000

Agent 回调网关执行工具时的地址。可用环境变量 `GATEWAY_BASE_URL` 覆盖 ——
端到端测试脚本就是这么做的。

### memory

    memory:
      enabled: true
      max_entries: 200
      max_inject_tokens: 4000
      store_path: data/memory

| 字段 | 说明 |
|------|------|
| `enabled` | 是否启用记忆功能 |
| `max_entries` | 单用户最多保留的条目数 |
| `max_inject_tokens` | 注入上下文的上限，超出的按更新时间裁剪 |
| `store_path` | 存储目录，相对仓库根目录 |

关掉 `enabled` 后记忆工具不会被提供给模型。

### context

    context:
      max_messages: 20
      max_tokens: 6000
      summary_target_tokens: 300
      private_idle_seconds: 1800
      group_idle_seconds: 600

会话窗口参数。窗口按 token 预算切分，`max_messages` 是并行的条数上限，
两者先到者为准。

`summary_target_tokens` 控制滑出内容的滚动摘要长度上限。

注意 `session_idle_timeout`（网关）和这里的两个 `idle_seconds`（Agent）
是两套独立配置，都影响会话生命周期。

## 环境变量一览

| 变量 | 覆盖 | 服务 |
|------|------|------|
| `LLM_API_KEY` | `llm.api_key` | Agent |
| `OPENAI_API_KEY` | 同上，二选一 | Agent |
| `LLM_BASE_URL` | 仅在未保存模型配置时作为初始值 | Agent |
| `LLM_MODEL` | 仅在未保存模型配置时作为初始值 | Agent |
| `GATEWAY_BASE_URL` | `gateway.base_url` | Agent |
| `AGENT_AUTH_TOKEN` | `service.auth_token` | Agent |
| `LOG_LEVEL` | 日志级别 | 网关 |

## 安全建议

两个服务默认只监听 `127.0.0.1`，本机可信时可以不设口令。

若机器上还跑着其他不可信程序，建议配置服务间口令：

    # agent.yaml
    service:
      auth_token: "换成一个随机串"

    # gateway.yaml
    agent:
      auth_token: "与上面一致"

配好后 `/v1/*` 需要 `Authorization: Bearer <口令>`。

另外把 `owner_qq` 填上自己的号 —— 留空时虽然安全（没人有特权），
但你也用不了插件工具和 MCP。
