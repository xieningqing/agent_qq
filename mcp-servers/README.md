# mcp-servers

MCP server 的本地安装目录。

MCP（Model Context Protocol）让 Agent 挂载外部能力。每个 server 是一个
独立进程，通过 JSON-RPC 提供若干工具，Agent 把它们当作普通工具使用。

## 安装

    cd mcp-servers
    npm install --no-audit --no-fund

已装好的内容：

    node_modules/@modelcontextprotocol/server-filesystem

这是官方的文件系统 server，作为参考实现接入，用来验证整条 MCP 链路。

## 已接入的 server

### filesystem

提供 14 个文件操作工具，包括读取、写入、编辑、目录列举、搜索、移动等。

它有一个重要的安全特性：**启动时传入的目录就是访问边界**，由 server 自己
强制。客户端绕不过去 —— 越界访问会返回 `Access denied`，而不是静默成功。

配置在 `config/gateway.yaml` 的 `mcp_servers`：

    mcp_servers:
      - name: sysfile
        transport: stdio
        endpoint: mcp-servers/node_modules/@modelcontextprotocol/server-filesystem/dist/index.js
        args:
          - data/sandbox
        allowed_tiers: [owner]
        group_visibility: private_reply
        enabled: true

`args` 里的 `data/sandbox` 就是边界。可以传多个目录。

工具名会加上 server 前缀，所以实际暴露为 `sysfile__read_file`、
`sysfile__write_file` 等。

## 配置字段

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | 是 | server 标识，同时作为工具名前缀 |
| `transport` | 是 | 目前只支持 `stdio` |
| `endpoint` | 二选一 | 入口脚本路径，相对仓库根目录 |
| `args` | 否 | 传给 server 的参数 |
| `command` | 二选一 | 直接用命令启动时指定，与 `endpoint` 二选一 |
| `cwd` | 否 | 工作目录 |
| `allowed_tiers` | 否 | 哪些档位可用，默认 `[owner, authorized]` |
| `group_visibility` | 否 | `private_reply`（默认）或 `public` |
| `enabled` | 否 | 默认 `true` |

### endpoint 与 command 的区别

- `endpoint` 是脚本路径，客户端用 `node <endpoint>` 启动，适合已经装进
  `mcp-servers/node_modules` 的 server。
- `command` 是完整可执行命令，客户端直接启动它，适合 `npx`、`uvx`、
  `python` 这类市面上最常见的分发方式。

管理页的「启动方式」下拉里选「入口脚本」对应 `endpoint`，选「命令」对应
`command`。

### 用 npx 挂载 server

    mcp_servers:
      - name: filesystem
        transport: stdio
        command: npx
        args:
          - "-y"
          - "@modelcontextprotocol/server-filesystem"
          - "data/sandbox"
        allowed_tiers: [owner]
        group_visibility: private_reply
        enabled: true

每个参数在 `args` 里占一项，客户端会原样透传，不做字符串拼接。
Windows 上写裸 `npx` 即可，Agent 启动时会用 `shutil.which()` 解析成
`npx.cmd`；Linux 和 macOS 解析到 `npx`。

带空格的参数用 YAML 引号包住，仍然是一整项：

    args:
      - "--header"
      - "Authorization: Bearer xxx"

### allowed_tiers

决定哪些档位可以使用这个 server 的全部工具。上面那份配置只有 owner 能用，
也就是 authorized 和 public 都调用不到。

这个限制在 Agent 侧执行，且在工具派发前生效 —— 模型看不到无权的工具，
即使它编造工具名也会被拒绝。

### group_visibility

控制群聊里触发时的可见性：

- `private_reply`（默认）— 结果走私聊，群里只回一句确认。适合文件读写这类
  可能涉及私人内容的操作。
- `public` — 结果直接发在群里，全群可见。

默认值取保守的那个，因为选错的方向是隐私事故，而不是体验下降。

## 增加一个 server

以官方的 memory server 为例：

    cd mcp-servers
    npm install @modelcontextprotocol/server-memory

然后在 `config/gateway.yaml` 加一段：

    mcp_servers:
      - name: sysfile
        # ... 原有配置 ...
      - name: memory
        transport: stdio
        endpoint: mcp-servers/node_modules/@modelcontextprotocol/server-memory/dist/index.js
        allowed_tiers: [owner]
        group_visibility: private_reply
        enabled: true

保存后网关会通知 Agent 重新连接，不需要重启。也可以用管理页的 MCP 页签
编辑，或点「仅重连」手动触发。

## 行为说明

**工具发现**：连接时调用 `tools/list`，把发现的工具注册进来，名字加上
`{server}__` 前缀。

**掉线处理**：server 进程退出或调用失败时，它的工具仍保留在清单里，
但标记为不可用。调用会明确返回失败，而不是让模型以为工具还能用。

**重连**：掉线不是终态。Agent 的 `/v1/mcp/reload` 会重新读取配置、
断开旧会话、建立新会话。

**工具级错误**：MCP 协议用响应内的 `isError` 字段表示工具执行失败，
而 JSON-RPC 层面仍是成功响应。客户端会检查这个字段并转成失败结果，
否则一次越权访问会被误认为读取成功。

**schema 透传**：参数 schema 原样交给模型，不做二次封装。MCP 带鉴权信息、
动态 schema 和会话生命周期，这些装不进一个统一的 `execute(params)` 签名。

## 排查

**工具没出现**

检查 Agent 日志里有没有 `mcp server <名字> contributed N tools`。
没有的话看 `mcp connect failed` 的原因，通常是 `endpoint` 路径不对或
依赖没装。

**状态显示离线**

server 进程退出了。到管理页 MCP 页签点「仅重连」，
或调 `POST /v1/mcp/reload`。

**调用返回 Access denied**

filesystem server 的边界限制，说明目标路径不在 `args` 声明的目录里。
这是预期行为。

**工具调用被拒绝**

档位不够。检查 `allowed_tiers` 是否包含调用者的档位。
