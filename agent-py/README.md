# agent-py

Python Agent 服务。负责 Agent 主循环、LLM 调用、会话上下文、记忆、MCP 客户端。

它是系统的「大脑」：决定用什么工具、读什么记忆、怎么回复。
它不直接接触 QQ —— 收发消息是 gateway-ts 的职责。

## 职责边界

| 做 | 不做 |
|----|------|
| 组装上下文与提示词 | 收发 QQ 消息 |
| 调用 LLM | 加载插件 |
| 决定调用哪些工具 | 执行内置工具、插件工具 |
| 执行 MCP 工具 | 判定 QQ 档位（但会复核） |
| 维护会话窗口 | cron 调度 |
| 存储私人记忆 | |

## 目录

    run.py                进程入口
    app/
      main.py             FastAPI 应用与路由
      config.py           配置加载，环境变量优先
      context.py          会话窗口与滚动摘要
      schemas.py          请求响应模型
      agent/
        loop.py           Agent 主循环
        authorize.py      权限谓词（核心）
        executor.py       回调网关执行工具
        prompts.py        系统提示词
        toolresults.py    超大结果落盘
      llm/
        client.py         OpenAI 兼容客户端
      memory/
        store.py          记忆存储
      mcp/
        client.py         MCP 客户端（stdio 传输）
    tests/                pytest 测试

## 一轮对话的流程

    POST /v1/turn
      -> 计算本轮可执行集合 (authorize.py)
      -> 注入记忆（仅私聊且档位足够）
      -> 组装系统提示词 + 会话窗口 + 用户消息
      -> 循环（最多 4 轮）：
           调用 LLM
           若返回工具调用：
             逐个派发
                - 不在可执行集合里 -> 拒绝并回喂错误
                - 是记忆工具       -> 本进程处理
                - 是 MCP 工具      -> 本进程处理
                - 其他             -> 回调网关执行
             把结果回喂给模型
           否则结束，得到最终文本
      -> 写入会话历史
      -> 返回文本、token 用量、本轮调用过的工具

## 核心模块

### authorize.py — 权限谓词

**这是整个系统安全性的关键位置。**

`build_offered()` 把三类工具来源统一过滤，产出一个 `OfferedSet`：

- 网关传来的内置工具和插件工具
- MCP 客户端发现的 MCP 工具
- 记忆工具（满足条件时才加入）

`OfferedSet` 同时包含能展示给模型的 schema 和可执行的名字集合。
Agent 主循环只认这个集合。

为什么要在执行前再查一次：模型只会看到自己有权使用的工具，但它**可能编造
一个没被提供的工具名**。只过滤「展示给模型的清单」是不够的，必须在派发时
用 `names` 再验一遍。

`tier_allows()` 是唯一的谓词实现，网关工具和 MCP 工具共用，避免两条路径
的判定逻辑漂移。

### loop.py — Agent 主循环

限制最多 4 轮工具调用。超出会停下并提示用户把问题拆小，避免无限循环。

几个细节：

- **第一条用户消息钉住**，因为它是定义任务的那句
- 记忆**每轮重新渲染**而不是钉进会话，这样改写和删除立即生效
- 无意义输入（「你好」「ok」「谢谢」）跳过记忆召回
- 本轮以工具失败结束时，会话标记为「有未完成任务」，不受空闲超时影响
- 超大工具结果落盘，上下文里只留预览和引用

LLM 调用失败不会抛出异常，而是返回一句说明文本，并同样标记未完成任务。

### context.py — 会话窗口

按 token 预算切分而非消息条数。按条数的问题是：一条消息里塞进几 KB 的
工具结果就能吃掉整个上下文，而且滑过去以后最初那句定义任务的话也没了。

- 保留最近 20 条或 6000 token，先到者为准
- 滑出的消息压成滚动摘要（上限 300 token）
- 第一条用户消息永久保留
- 私聊与群聊各自独立
- 空闲超时后回收：私聊 30 分钟，群聊 10 分钟

token 估算用保守近似（中日韩约 1 字 1 token，西文约 4 字符 1 token）。

### memory/store.py — 记忆

每个用户一个 JSON 文件，存在 `data/memory/{QQ号}.json`。

**不引入向量库**：这个规模下整份笔记本来就能塞进提示词，加检索层只会
多一个依赖而不改变行为。

每条记忆带 id、target、content、write_origin、session_id 和时间戳。
id 用于精确修改和删除。

硬规则：

- 只在私聊产生，群聊内容永不写入用户记忆
- 按 QQ 号隔离
- public 档不写不读
- 超过上限时按更新时间裁剪

### mcp/client.py — MCP 客户端

stdio 传输，JSON-RPC 2.0，换行分隔。

自己管理 initialize 握手和请求 id 关联，不依赖第三方封装，
这样可以控制超时、错误提取和进程生命周期。

几个必须处理的点：

- **工具级错误**。MCP 用响应内的 `isError` 表示工具失败，而 JSON-RPC 层面
  仍是成功响应。不检查这个字段，一次越权访问会被当成读取成功。
- **掉线标记而非摘除**。server 掉线时工具仍在清单里但标记为不可用，
  模型看到的是「能力离线」，而不是幻觉出一个断掉的调用。
- **可恢复**。`reconnect()` 能重新建立会话，掉线不是终态。
- **调用前复查档位**。即使有人绕过主循环直接调用，也会被 `authorize()` 拦下。

工具名加 `{server}__` 前缀，避免多个 server 撞名。schema 原样透传给模型。

### executor.py — 工具执行回调

网关工具的执行不在本进程，通过 HTTP 回调 `/v1/tool-call`。

网关会用它自己的配置重新推导档位，不信任请求里带的 `tier`。

### toolresults.py — 大结果落盘

超过 1200 字符的工具结果写入 `data/tool_results/{request_id}/`，
上下文里只保留 600 字符预览和一个文件引用。

没有这一层，一次冗长的返回就能挤掉整段对话。

## 配置

从 `../config/agent.yaml` 读取。环境变量优先：

| 变量 | 覆盖 |
|------|------|
| `LLM_API_KEY` / `OPENAI_API_KEY` | `llm.api_key` |
| `LLM_BASE_URL` | `llm.base_url` |
| `LLM_MODEL` | `llm.model` |
| `GATEWAY_BASE_URL` | `gateway.base_url` |
| `AGENT_AUTH_TOKEN` | `service.auth_token` |

`mcp_servers` 若未在本文件定义，会从 `config/gateway.yaml` 读取 —— 
网关配置是 MCP server 列表的单一来源。

字段清单见根目录 README 的「配置详解」。

## 运行

    pip install -r requirements.txt
    python run.py                     # 用默认配置
    python run.py path/to/agent.yaml

监听 `127.0.0.1:8000`。

若配置了 `service.auth_token`，所有 `/v1/*` 接口都要求
`Authorization: Bearer <口令>`，`/health` 保持开放。

## 接口

| 方法 | 路径 | 说明 |
|------|------|------|
| GET | `/health` | 健康检查，开放 |
| POST | `/v1/turn` | 执行一轮对话 |
| GET | `/v1/memory` | 分页查询全部记忆，支持 `user_id` 筛选 |
| GET | `/v1/memory/{user_id}` | 查询记忆 |
| DELETE | `/v1/memory/{user_id}/{entry_id}` | 删除单条记忆 |
| GET | `/v1/mcp` | MCP server 与工具状态 |
| POST | `/v1/mcp/reload` | 重新读配置并重连 |
| GET | `/v1/sessions` | 活跃会话列表 |

这些接口主要由网关调用，一般不需要手工访问。

## 测试

    python -m pytest tests -q

| 文件 | 覆盖内容 |
|------|----------|
| `test_authorize.py` | 权限谓词、MCP 与内置工具同一套过滤、记忆条件 |
| `test_agent_loop.py` | 工具派发、拒绝越权、记忆写入与注入、大结果落盘、轮次上限 |
| `test_context.py` | token 预算、首条钉住、滚动摘要、会话隔离、超时与未完成任务 |
| `test_memory.py` | 增删改查、按用户隔离、注入预算、无意义输入识别 |
| `test_mcp.py` | 真实 filesystem server 的握手、工具发现、调用、越权拒绝、重连 |

`test_mcp.py` 里的测试需要 `mcp-servers/node_modules` 已安装，
未安装时会自动跳过。

`test_agent_loop.py` 里有一组回归测试专门针对「模型编造工具名」的场景，
这是权限设计里最容易被做错的地方。

## 依赖

| 包 | 用途 |
|----|------|
| `fastapi` | HTTP 服务 |
| `uvicorn` | ASGI 服务器 |
| `httpx` | 调用 LLM 与网关 |
| `pydantic` | 配置与请求模型 |
| `pyyaml` | 配置读取 |
| `mcp` | MCP 客户端（可选，缺失时该功能降级） |
