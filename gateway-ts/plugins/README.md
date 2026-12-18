# 插件开发

插件给网关增加工具能力。放一个目录进来即可生效，不需要重启，也不需要改核心代码。

管理台「工具与插件」页可以上传插件 ZIP 包，安装后立即加载；也可以停用、重新加载或删除。停用的插件保留文件，只是不再注册工具；删除会移除目录。ZIP 包内需要有一个 `plugin.yaml`，入口文件与它同级或在同一个包根目录下。

## 最小插件

一个插件是一个目录，含两个文件：

    plugins/my-plugin/
      plugin.yaml
      index.mjs

`plugin.yaml`：

    name: my-plugin
    version: 0.1.0
    entry: index.mjs
    description: 一句话说明这个插件做什么

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | 是 | 唯一标识，重复会导致加载失败 |
| `version` | 是 | 版本号，仅用于展示 |
| `entry` | 是 | 入口文件，相对插件目录 |
| `description` | 否 | 说明文本 |

`index.mjs`：

```javascript
export function register(api) {
  api.registerTool({
    name: "my_tool",
    description: "这个工具做什么，模型会读这句话来决定是否调用",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "查询内容" },
      },
      required: ["query"],
    },
    tiers: ["owner", "authorized"],
    available: true,
    async handler(args, ctx) {
      return { result: `你查询了 ${args.query}` };
    },
  });
}

export function unregister() {
  // 释放插件持有的资源，可以不导出
}
```

参考实现见 `hello/`。

## 注册 API

`register(api)` 收到的 `api` 对象有三个成员：

| 成员 | 说明 |
|------|------|
| `registerTool(tool)` | 注册一个工具 |
| `logger` | 结构化日志，用法同网关内部 |
| `repoRoot` | 仓库根目录的绝对路径 |

`unregister()` 在插件卸载前调用，用来释放资源。

## 工具定义

| 字段 | 必填 | 说明 |
|------|------|------|
| `name` | 是 | 工具名，全局唯一。与内置工具或别的插件重名会导致注册失败 |
| `description` | 是 | 模型读这句话决定要不要调用，写清楚用途和使用场景 |
| `parameters` | 是 | JSON Schema，描述入参 |
| `tiers` | 是 | 哪些档位可以使用，取值 `owner` / `authorized` / `public` |
| `available` | 否 | 默认 `true`。设为 `false` 会保留在清单里但不可调用 |
| `handler` | 是 | `async (args, ctx) => result` |

`handler` 的返回值会被序列化成 JSON 回喂给模型，所以返回结构化对象
比返回自然语言更好。

### 入参 `args`

模型按 `parameters` 里声明的 schema 生成的参数对象。
即使 schema 标了 `required`，也建议在 handler 里再做一次校验 ——
模型偶尔会漏字段。

### 上下文 `ctx`

每次调用都会带上调用上下文：

| 字段 | 说明 |
|------|------|
| `session_key` | `dm:{QQ号}` 或 `group:{群号}` |
| `surface` | `private` 或 `group` |
| `requester_qq` | 触发这次调用的 QQ 号 |
| `tier` | 调用者档位 |
| `allowed_tools` | 调用者的工具白名单，`null` 表示不限制 |
| `group_id` | 群号，私聊时为 `null` |
| `message_id` | 消息 id |
| `request_id` | 本轮请求 id，可用于关联日志 |

需要按用户区分行为时读 `requester_qq`。需要知道在群里还是私聊时读 `surface`。

## 权限

`tiers` 决定哪些档位能调用这个工具。除此之外，调用者若携带
`allowed_tools` 白名单（public 档总是如此），工具还必须出现在白名单里。

两道判断都由网关执行，插件不需要自己实现权限逻辑。

需要注意的是：**工具名会出现在模型可见的清单里**。不要把敏感信息
写进 `description`，因为 description 会随 schema 一起发给模型。

## 热插拔行为

网关每 5 秒扫描一次插件目录：

| 变化 | 行为 |
|------|------|
| 新目录 | 加载并注册工具 |
| `plugin.yaml` 或入口文件变化 | 卸载后重新加载 |
| 目录被删除 | 卸载并释放工具 |

卸载顺序是：拒绝新调用 → 等在飞的调用排空 → 真正释放。
所以正在执行中的工具调用不会被突然掐断。

改动一般 5 秒内生效。管理页的「工具与插件」页签可以立刻看到结果，
也可以点「重新扫描插件目录」手动触发。

## 调试

日志会带上插件名：

    2026-09-23T07:09:18.459Z [INFO] hello plugin registered
    2026-09-23T07:09:18.460Z [INFO] plugin loaded {"plugin":"hello","version":"0.1.0","tools":1}

加载失败会记在日志里，原因通常是：缺 `plugin.yaml`、`entry` 指向的文件不存在、
`register` 没有导出、工具名与已有工具冲突。

在管理页「工具与插件」页签能看到当前已加载的插件及其工具清单。

## 约定

- 插件目录名和 `name` 保持一致，便于排查。
- 工具名加插件前缀，例如 `github_`、`calendar_`，避免与内置工具撞名。
- 入口用 `.mjs` 后缀，会被当作 ES 模块加载。
- 不要在模块顶层做耗时操作，会拖慢网关启动。
- 需要跨调用保持状态时存在模块作用域变量里，并在 `unregister()` 里清理。
