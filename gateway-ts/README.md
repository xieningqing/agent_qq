# gateway-ts

TypeScript 网关。负责 QQ 接入、权限判定、插件加载、工具执行、定时任务，
对外提供管理页面和 HTTP API。

它是系统的「操作系统层」：所有外部输入先到这里，所有本地工具在这里执行。
它自己不调用 LLM —— 那是 agent-py 的职责。

## 职责边界

| 做 | 不做 |
|----|------|
| 接受 NapCat 的 OneBot 连接 | 调用 LLM |
| 判定调用者档位 | 维护会话上下文 |
| 加载与热重载插件 | 存储记忆 |
| 执行内置工具、插件工具 | 执行 MCP 工具（在 agent-py 侧） |
| cron 调度 | 生成回复文本 |
| 提供管理页面与 API | |

## 目录

    src/
      index.ts            进程入口，装配所有组件
      types.ts            共享类型定义
      config.ts           配置加载与递归深合并
      configschema.ts     配置校验（zod）
      logger.ts           结构化日志，级别由 LOG_LEVEL 控制
      permission.ts       三档判定，唯一的权限入口
      pipeline.ts         消息处理流水线
      registry.ts         工具注册表，含热卸载的引用计数
      ratelimit.ts        频率限制与每日 token 预算
      scheduler.ts        cron 解析与任务调度
      agentclient.ts      调用 agent-py 的 HTTP 客户端
      heartbeat.ts        周期探测 Agent，记录失联与恢复
      onebot/
        client.ts         OneBot WebSocket 服务端
        parse.ts          事件解析与消息段渲染
        types.ts          OneBot 事件类型
      tools/
        builtin.ts        内置工具：get_weather、get_time
      plugins/
        loader.ts         插件发现、加载、热重载、卸载
      admin/
        server.ts         管理 API 与静态页托管
    public/
      index.html          管理页面，单文件无构建
    plugins/
      hello/              示例插件
    tests/                vitest 测试

## 数据流

    接受连接 (onebot/client.ts)
      -> 解析事件 (onebot/parse.ts)
      -> 流水线处理 (pipeline.ts)
           - 群消息未 @ 则返回
           - 判定档位 (permission.ts)
           - 限流检查 (ratelimit.ts)
           - 取出可用工具 (registry.ts)
           - 调用 Agent (agentclient.ts)
      -> 发送回复 (onebot/client.ts)

    Agent 回调执行工具：
    POST /v1/tool-call (admin/server.ts)
      -> 重新推导档位 (permission.ts)
      -> 执行并返回 (registry.ts)

## 核心模块

### permission.ts — 权限判定

三档，依据只有 QQ 号。昵称和群名片被排除，因为用户随时可改。

`resolvePrivatePrincipal(qq, config)` 判定私聊身份。
`resolveGroupPrincipalFor(groupId, requesterQq, config)` 判定群聊档位：

- owner 身份是全局的，群策略不会把 owner 降级。
- 非 owner 按该群的 `group_policy` 判定；无策略时退回 public。
- `tools` 字段可在档位基础上进一步收窄，且不能放宽档位本身允许的范围。
`isToolAllowed(name, toolTiers, principal)` 是最终谓词。

关键点：`allowed_tools` 为 `null` 表示「该档位内不设限」，为数组时表示
「只能使用其中列出的工具」。public 档拿到的永远是数组。

### registry.ts — 工具注册表

持有所有可执行工具，并提供版本哈希。

热卸载是这里最需要注意的地方：卸载和正在执行中的调用会打架。
`drainAndUnregister` 的顺序是「标记为排空中 → 拒绝新调用 → 轮询等待在飞调用
归零 → 释放」。没有这个机制，热重载会让调用方拿到悬空结果。

`version()` 对工具名、可用状态、参数 schema 取哈希，任何变化都会改变它。

### pipeline.ts — 消息流水线

一条消息的完整处理路径，每一步都有明确的拒绝条件和用户可见的反馈。

群消息未 @ 时直接返回，不产生任何模型调用 —— 这是成本控制的第一道闸。

限流的计量单位按场景不同：私聊按人，群聊按群。按人算的问题是群里
N 个人就有 N 份额度。

群聊回复会 @ 提问者。若本轮使用了 `group_visibility` 为 `private_reply`
的工具，正文改走私聊，群里只回一句确认。

### ratelimit.ts — 限流与预算

两个独立维度：频率（默认 60 秒 20 次）和每日 token 预算（默认 20 万）。

日期用本地时区计算。用 UTC 会让重置点落在北京时间早上 8 点。

### scheduler.ts — 定时任务

自研五字段 cron 解析，支持 `*`、列表、区间、步长，按本地时间匹配。

每 20 秒 tick 一次并按分钟去重，因此即使某次 tick 迟到，任务仍只执行一次。
任务失败会记进 `last_run_status` 并保留，可手动重跑。

### plugins/loader.ts — 插件系统

插件是目录，含 `plugin.yaml` 与入口模块。入口导出 `register(api)` 和
可选的 `unregister()`。

每 5 秒扫描一次，处理三种变化：

- 新目录 → 加载
- 文件变化（比对 manifest 内容与入口 mtime）→ 卸载后重新加载
- 目录消失 → 卸载

第三种最容易被漏掉。若只处理新增和修改，删掉的插件会永久留在注册表里
继续可调用。

### admin/server.ts — 管理 API

托管 `public/` 静态页，并暴露 `/v1/*` 接口。

**不信任调用方自称的档位。** `/v1/tool-call` 收到请求时用 `requester_qq`
从自己的配置重新推导档位，请求里带的 `tier` 只用于比对告警。

配置更新用递归合并。浅合并会静默删掉同一层里没提到的字段 —— 比如只传
`permission.owner_qq` 就会把 `base_tools` 和 `group_policy` 一起抹掉。

### agentclient.ts — 调用 Agent

窄接口：一轮对话、MCP 重连、记忆读写、状态查询。

若配置了 `agent.auth_token`，所有请求都会带 `Authorization: Bearer`。

### heartbeat.ts — Agent 心跳

按 `agent.heartbeat.interval_seconds` 周期请求 Agent 的 `/health`。
连续失败达到 `failure_threshold` 次后标记为失联，成功一次即恢复。
状态通过网关 `/health` 的 `agent_heartbeat` 字段和管理页暴露。

## 配置

配置从 `../config/gateway.yaml` 读取，不存在时用内置默认值。
环境变量 `LOG_LEVEL` 控制日志级别。

字段清单见根目录 README 的「配置详解」。

注意：通过 API 保存配置会重写 YAML 文件，注释不会保留。

## 运行

    npm install --no-audit --no-fund
    npx tsx src/index.ts                    # 用默认配置
    npx tsx src/index.ts path/to/gateway.yaml

监听两个端口：

- `8002` — 管理 API 与页面
- `3001` — OneBot WebSocket，等 NapCat 连入

## 测试

    npm test                    # 全部
    npx vitest run tests/permission.test.ts
    npm run typecheck           # 类型检查

覆盖范围：

| 文件 | 覆盖内容 |
|------|----------|
| `parse.test.ts` | OneBot 事件解析、@ 识别、CQ 码兜底 |
| `permission.test.ts` | 三档判定、群策略、白名单收窄 |
| `registry.test.ts` | 档位过滤、权限拒绝、热卸载引用计数、版本哈希 |
| `ratelimit.test.ts` | 频率限制、每日预算、按用户隔离 |
| `config.test.ts` | 递归合并不丢字段、数组替换、空值忽略 |
| `configschema.test.ts` | 非法档位拒绝、MCP 的 args 不丢失 |
| `plugins.test.ts` | 加载、卸载、释放、目录删除后释放工具 |
| `scheduler.test.ts` | cron 各语法、下次执行时间、任务执行与失败记录 |
| `pipeline.test.ts` | 端到端消息处理、群 @ 过滤、档位下发、群内隐私策略 |
| `admin-server.test.ts` | 管理接口路由，包含记忆分页与参数校验 |

`pipeline.test.ts` 会起真实的 WebSocket 服务和一个假的 Agent HTTP 服务，
所以覆盖的是真实的连接与序列化路径。

## 依赖

| 包 | 用途 |
|----|------|
| `fastify` | 管理 API |
| `@fastify/static` | 托管管理页面 |
| `ws` | OneBot WebSocket |
| `yaml` | 配置文件读写 |
| `zod` | 配置校验 |
| `vitest` | 测试 |
| `tsx` | 开发期直接运行 TypeScript |
