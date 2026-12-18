# QQ Agent 整体代码审查

日期：2026-12-14。

## 修复进展（2026-12-14）

以下正文保留为审查时的问题记录，不代表仍全部未修复。后续修复已覆盖：NoneBot 显式入口与真实入口冒烟测试、容器探针、Agent 监听及双向令牌、MCP 配置源、Gateway 显式 Node 命令、二维码刷新图片返回和轮询竞争、QQ 登录独立状态、模型/Key 草稿保持、跨页草稿保护、删除取消、权限按钮归位和唯一 ID、密钥迁移与事务、保存失败不改实时配置、Cron 校验与任务去重、调度使用最新配置及时区、群 owner 策略限制、控制镜像改用明确 build target、Docker stderr 日志及错误分类。

本地验证：Gateway 构建及 142 项测试通过；Agent 112 项测试通过（Windows 异步管道清理存在一项警告）；NoneBot 4 项冒烟测试通过；模拟浏览器验证草稿、删除取消、跨页保存、二维码刷新和已登录状态通过。实际 WSL 重建、QQ 扫码授权与工具收发仍待部署验收。更新入口为 `deploy/repair.sh`，它保留数据，重建服务并检查健康与取码接口。

边界：默认 Agent 镜像仍不自带 Node/npx；启用基于 Node 的 stdio MCP 需提供运行时。UI 已禁用尚未实现的 SSE/HTTP 选择。审查中针对分布式磁盘/数据库极端故障的所有情形未做完整故障注入。

范围：当前工作区的部署文件、NoneBot/Gateway/Agent 通信、配置与密钥持久化、权限、调度以及管理台交互。本轮新增报告，未修改业务代码或重启实际容器。

结论：仍存在阻断全新部署、丢失密钥及未保存输入的问题。建议优先修复 P1，再完成 P2，并以真实 WSL 部署验收。此前单元测试通过不能替代以下实际使用流程。

## P1：影响部署及数据可靠性

### 1. NoneBot 镜像的默认入口不能执行

- 位置：`deploy/nonebot/Dockerfile:11`、`deploy/nonebot/pyproject.toml:18`。
- 镜像执行 `python -m nonebot run`。使用项目已有 NoneBot 虚拟环境执行，得到 `No module named nonebot.__main__`。
- 仓库缺少负责初始化 NoneBot、注册 OneBot V11 Adapter、加载 bridge 插件并启动服务的明确入口。pyproject 中的插件声明不能代替进程入口。
- 影响：按仓库默认配置新建的桥接服务不能正常启动，NapCat 无法接入。现有冒烟测试自行初始化 NoneBot，没有覆盖真实启动命令。
- 同时，Compose 健康检查访问 `/health`，实际 bridge 路由为 `/onebot/health`（`deploy/docker-compose.yml:34`）。入口修好后该探针仍需修正。

### 2. Agent 在 Docker 中只绑定自身回环地址

- 位置：`agent-py/app/config.py:168`、`agent-py/run.py:13`、`deploy/docker-compose.yml:43`。
- 默认配置和当前 agent.yaml 均绑定 `127.0.0.1:8000`；Compose 没有覆盖监听地址。
- 本容器健康检查可以通过，但 Gateway 从另一容器访问 `http://agent-py:8000` 无法连接。
- 影响：容器 healthy 不等于消息处理及模型管理可用。
- 建议：容器部署绑定 `0.0.0.0`，从 Gateway 所在网络验证 Agent 接口；本地部署仍保留回环默认值。

### 3. Agent 回调 Gateway 缺少令牌

- 位置：`deploy/docker-compose.yml:49`、`agent-py/app/config.py:307`、`agent-py/app/agent/executor.py:29`。
- Agent 容器获得 `AGENT_AUTH_TOKEN`，但没有获得 `GATEWAY_AUTH_TOKEN`。前者验证进入 Agent 的请求，后者配置发往 Gateway 的工具回调。
- 隔离配置加载确认，按 Compose 环境初始化后 `settings.gateway.auth_token` 为空。
- 影响：即使模型回答恢复，天气等 Gateway 工具回调仍会返回 401。
- 建议：明确配置两个通信方向的令牌，并验收一次真正经过工具回调的对话。

### 4. 修改无关设置会删除尚未迁移的 API Key

- 位置：`agent-py/app/configadmin.py:420`。
- `_persist()` 在存在加密存储时清除本地覆盖 YAML 中的默认及渠道 Key，但只在本次更新包含相关字段时将 Key 写入 SQLite。
- 临时目录复现：覆盖文件原本保存默认和渠道 Key，仅更新 `context.max_messages`，Key 被删除，SQLite 中没有对应记录。
- 影响：当前进程仍持有 Key，页面看似成功；重启后模型无法认证。
- 建议：删除旧字段前先确认已经安全迁移，并验证修改无关设置后重新启动的结果。

### 5. 模型和渠道重绘会丢弃未保存输入

- 位置：`gateway-ts/public/index.html:2418`、`:2479`、`:2494`、`:2585`。
- 输入值留在 DOM 中，添加渠道、添加模型、切换默认模型等操作却使用旧 state 重建整个表单。
- 浏览器复现：修改渠道名称而不保存，点击添加渠道，名称恢复为原值。Key 输入及清除标记也保存在 DOM 中，具有同类丢失路径。
- 影响：正常的连续配置操作会无提示清空用户工作。
- 建议：统一维护草稿状态，结构操作前同步表单，避免重建其他正在编辑的卡片。

### 6. 保存失败后实时配置已经改变

- 位置：`gateway-ts/src/admin/server.ts:527`、`agent-py/app/configadmin.py:181`、`:204`。
- 两端均先更新实时配置再写磁盘；持久化失败不恢复原值。
- Gateway 隔离复现：不可写目标导致 PUT 返回 500，后续 GET 仍能读到新权限名单。
- Agent 隔离复现：模拟 `_persist` 抛出 PermissionError，实时上下文值仍变化。
- 影响：用户看到保存失败时权限或模型实际已经变化，重启后又恢复。
- 建议：验证候选配置、完成持久化后再提交运行状态，并处理数据库和 YAML 部分成功的恢复。

## P2：功能生效及日常操作

### 7. Docker MCP 保存和读取使用不同配置文件

- 位置：`agent-py/app/config.py:319`、`deploy/gateway.Dockerfile:34`、`gateway-ts/public/index.html:2899`。
- 配置目录确实已经共享挂载，但 Gateway 使用 gateway.docker.yaml，Agent 回退读取固定为 gateway.yaml。
- 临时目录确认：仅在 Docker 配置里添加 MCP server，Agent 加载不到该项。真实部署中还可能误读本地模式配置。
- 页面保存并重连只等待固定时间后显示成功，不验证异步重载结果。
- 建议：两端使用明确一致的配置源，返回真实重连及各 server 状态。
- 相关可用性缺口：页面提供 sse/http 选项，但 `agent-py/app/mcp/client.py:269` 只实现 stdio；默认 Agent 镜像没有安装示例中的 Node/npx。应补能力或明确禁用不支持的选项。

### 8. 非法 Cron 被接受后会执行

- 位置：`gateway-ts/src/configschema.ts:35`、`gateway-ts/src/scheduler.ts:92`、`:121`。
- schedule 仅校验非空，非法表达式使 nextRun 返回 null，tick 将其当作无需等待。
- 隔离复现：`not-a-cron` 通过校验，下一次 tick 调用了 runner。
- 影响：用户输错时间后，任务可能立即执行，错误任务可能在后续分钟继续执行。
- 建议：保存前校验完整 Cron 语义；无法计算下一次执行时间的任务必须拒绝或暂停，并在页面显示下次运行时间。

### 9. 定时任务读取旧权限配置，时区也未统一

- 位置：`gateway-ts/src/index.ts:38`、`:87`、`deploy/docker-compose.yml:74`。
- runner 闭包读取启动时的 const config。管理页保存后更新 Pipeline 和任务列表，没有替换闭包配置。
- 影响：定时任务使用旧主人及旧全局禁用列表；Agent 内执行的 MCP 权限可能与普通消息不同。
- Compose 仅给 NapCat 设置 Asia/Shanghai，调度使用 Gateway 进程本地时间。Gateway 镜像若为 UTC，每天 9 点会偏离中国用户的预期。
- 建议：runner 读取最新配置，为调度设置显式时区并在页面显示。

### 10. 新任务删除确认中的取消无效

- 位置：`gateway-ts/public/index.html:2934`。
- 同一按钮先注册无条件删除，再注册确认删除。
- 浏览器确认：确认框出现时行数已变成 0，取消无法恢复。
- 已保存任务又只有执行按钮，缺少对应删除入口。
- 建议：确认后才修改草稿，新建和已保存条目保持一致操作。

### 11. 未保存保护和 Ctrl+S 不符合当前页面结构

- 位置：`gateway-ts/public/admin-enhanced.js:224`、`gateway-ts/public/index.html:666`、`:692`。
- 监听器匹配不存在的 #llm 和 #context，而实际控件都位于 #model。默认模型切换、应用预设、点击添加或移除也未必触发 input。
- 影响：用户不能依赖离页提醒保护模型、上下文和结构修改。
- Ctrl+S 选择活动 section 中第一个保存按钮；上下文和模型同页，编辑上下文时可能只保存模型。
- 建议：按表单划分草稿和保存范围，覆盖结构操作，并让快捷键匹配当前编辑区。

### 12. 保存一个页面会覆盖其他页面草稿

- 位置：`gateway-ts/public/index.html:1282`、`:2799`、`:2853`、`:2975`、`:3120`。
- loadConfig 同时覆盖权限 state、MCP 行和任务行；保存权限/任务、重新扫描插件和加载任务均调用它。
- loadModelConfig 同时重置模型和上下文，任一组保存会影响另一组草稿。
- 影响：用户切换页面处理别的设置后，未保存内容被无关刷新覆盖。
- 建议：各页独立刷新；存在草稿时不得隐式重建。

### 13. 权限按钮错放在记忆页，DOM ID 重复

- 位置：`gateway-ts/public/index.html:850`、`:949`。
- reloadPermission 重复出现，权限导入/导出入口放在记忆查询区。
- 浏览器确认重复 ID；getElementById 只会给第一项绑定重新加载监听器。
- 影响：权限页缺少应有入口，记忆页出现不相关或无效操作。
- 建议：权限操作归回权限页，ID 保持唯一，记忆页只保留记忆操作。

### 14. 群策略的 owner 档存在明显误配置风险

- 位置：`gateway-ts/public/index.html:1815`、`gateway-ts/src/configschema.ts:8`、`gateway-ts/src/permission.ts:67`。
- UI、校验和解析均允许群策略 owner；隔离解析确认非主人群成员会获得该档位。
- 这是管理员主动配置产生的权限扩展，并非任意未授权用户可以自行提权。但与主要文档描述的全群提升至 authorized 不同，也会开放仅主人可用的插件/MCP 工具。
- 建议：根据产品策略限制群档位，或明确告知对全体成员的影响并确认；后端执行相同策略。

### 15. 密钥迁移、删除和测试语义不完整

- 位置：`agent-py/app/secrets.py:144`、`agent-py/app/configadmin.py:438`、`:375`。
- 迁移未处理旧 models[].api_key。临时复现确认迁移后明文仍留在 YAML。
- 删除渠道不会清除 SQLite 项；临时复现确认相同 ID 重建后会恢复旧 Key。
- 测试连接的渠道载荷即使 clear_key 为真，空 Key 仍被解释成沿用旧 Key，测试通过不代表清除并保存后可用。
- 建议：覆盖所有支持的旧格式，定义渠道删除规则，让测试与保存共享密钥解析逻辑。

### 16. 可选 Docker 控制镜像构建不可靠

- 位置：`deploy/gateway.control.Dockerfile:3`、`:12`、`.dockerignore:3`。
- 基础镜像写死 deploy-gateway:latest，依赖 Compose 项目名及此前构建。
- 从构建上下文复制 gateway-ts/dist，但 .dockerignore 排除 dist；干净环境构建存在明确阻断。
- `gateway-ts/src/admin/system.ts:67` 只返回日志 stdout，遗漏 stderr；容器检查的所有异常又被归为 not_found，不能区分 Docker 不可用和容器不存在。
- 建议：用明确多阶段构建复用 Gateway，完善日志和错误分类，使用文档完整命令验收。

## 验证与限制

- 本轮：Python 配置/密钥定向测试 17 项通过；项目独立虚拟环境的 NoneBot bridge 冒烟测试 3 项通过；Gateway TypeScript 类型检查通过。
- 之前 136 项 Gateway 测试通过属于既有基线，不代表本报告问题已修复。
- 临时目录复现确认：无关保存删除旧 Key、负上下文预算被接受、保存失败仍变更运行状态、渠道 ID 重用恢复 Key、非法 Cron 执行及群 owner 权限扩展。
- 浏览器模拟接口确认：添加渠道丢弃名称草稿、删除先于确认发生、存在重复 ID。未调用真实 LLM 或修改真实服务配置。
- 未完成 WSL Docker 整体启动、容器间通信、实际 QQ 收发、外部 MCP 和控制镜像的端到端验收。

## 建议修复顺序

1. NoneBot 入口和探针、Agent 监听和双向鉴权，验收一次完整工具调用。
2. 密钥迁移、保存失败回滚和配置源统一，覆盖保存后重启。
3. 表单草稿、确认取消、唯一 ID、快捷键与各页独立刷新。
4. Cron 校验、时区、最新权限生效及真实 MCP 重连反馈。
5. 核定群策略，修复可选控制镜像与日志，完成 WSL 全链路验收。
