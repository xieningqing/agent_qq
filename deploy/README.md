# Linux Docker 部署

## 架构

```text
NapCat 容器（Linux QQ，扫码登录）
  └─ OneBot 11 反向 WebSocket → NoneBot2
       ├─ POST /v1/nonebot/event → Gateway → Agent
       └─ POST /onebot/action ← Gateway（回发消息/文件）
```

- 管理台：`http://127.0.0.1:8002/admin/`
- NapCat WebUI：`http://127.0.0.1:6099`
- 不需要宿主机安装 QQ，也不需要 Windows 管理员权限。
- Docker 版仍然运行 Linux QQ；扫码登录与账号风控风险仍然存在。

## 1. 准备 Docker

Linux 主机安装 Docker Engine 和 Compose 插件：

```bash
sudo apt update
sudo apt install -y docker.io docker-compose-v2 curl
sudo usermod -aG docker "$USER"
```

重新登录后确认：

```bash
docker run --rm hello-world
```

如果通过 Windows WSL2 部署，可先执行 `wsl --install -d Ubuntu-22.04`，再在 Ubuntu 中运行上述 Docker 安装命令。项目应放在 WSL 的 Linux 文件系统中，例如 `~/project/agent_qq`。

## 2. 放置项目

```bash
mkdir -p ~/project
cd ~/project
git clone <你的仓库地址> agent_qq
cd agent_qq
```

WSL 中也可以通过 `/mnt/...` 访问 Windows 现有项目，但 Docker Bind Mount 的性能和权限不如 Linux 原生目录。

## 3. 配置环境变量

```bash
cd deploy
bash setup.sh
```

初始化脚本会创建缺失的本地配置、补齐内部口令并检查 Docker：

```bash
bash setup.sh
```

编辑 `.env`：

- `GATEWAY_AUTH_TOKEN` 是容器内部服务鉴权口令，由 `setup.sh` 自动生成，不需要在管理台输入，也不等同于管理员密码。
- 填写 `LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL`。
- 如果 NapCat WebUI 已设置 token，填写 `NAPCAT_WEBUI_TOKEN`；管理台通过它读取登录二维码。
- 建议设置 `SECRET_ENCRYPTION_KEY` 为 base64 编码的 32 字节随机值；不设置时会在数据目录创建仅当前用户可读的主密钥文件。
- `ENABLE_DOCKER_CONTROLS` 默认为 `false`，管理台只能查看状态和日志；改为 `true` 后才允许启停容器。
- 如需代理，在 `.env` 中增加 `HTTP_PROXY` / `HTTPS_PROXY`，并在 Compose 服务中显式传入。
- 可选联网搜索增强：设置 `TAVILY_API_KEY` 或 `SERPER_API_KEY`，并用 `SEARCH_PROVIDER`（`auto` / `tavily` / `serper` / `free`）控制优先级；API 失败会自动回退到免费搜索源。
- 可选高德地图：设置 `AMAP_KEY`（高德开放平台 Web 服务 Key），启用内置 `map_search` 和 `map_route` 工具。

如需手动生成随机口令：

```bash
openssl rand -hex 32
```

## 4. 启动服务

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f nonebot gateway
```

在已安装项目 Python 依赖的环境中，可运行 NoneBot 插件冒烟测试：

```bash
python -m unittest discover -s deploy/nonebot/tests -p "test_*.py" -v
```

健康检查：

```bash
curl http://127.0.0.1:8002/health
curl http://127.0.0.1:8080/onebot/health
```

Gateway 的管理台只要求 Agent 容器已启动，不等待 Agent 健康。即使模型密钥错误或 Agent 启动异常，仍可进入管理台查看状态并修正配置。

修复旧镜像或更新代码后，在本目录运行 `bash repair.sh`。脚本重新构建并创建容器，保留数据卷和 NapCat 配置，显示健康检查结果及管理台地址。仅重启旧容器不会更新代码。

首次打开管理台会引导创建管理员用户名和密码，之后用同一账号登录；登录状态由浏览器 Cookie 保留 30 天。管理员密码不会写入 `.env`，浏览器也不会保存 `GATEWAY_AUTH_TOKEN`。

`GATEWAY_AUTH_TOKEN` 仅用于 Gateway、Agent、NoneBot 之间的内部鉴权。管理员账号保存在 Gateway 的 `gateway-data` 数据卷中，重新构建容器不会丢失。

忘记管理员密码时，在本目录运行：

```bash
bash reset-admin-password.sh
```

该命令会先备份现有管理员文件，再删除账号记录。随后刷新管理台，即可重新创建管理员。它不会删除 QQ 登录、Agent 记忆、定时任务或其他配置。

## 备份与恢复

部署前建议备份以下内容：

```bash
cd deploy
tar -czf agent-qq-backup-$(date +%F).tar.gz \
  .env data/napcat ../config
docker run --rm -v deploy_gateway-data:/data -v "$PWD":/backup alpine \
  tar -czf /backup/gateway-data-$(date +%F).tar.gz -C /data .
docker run --rm -v deploy_agent-data:/data -v "$PWD":/backup alpine \
  tar -czf /backup/agent-data-$(date +%F).tar.gz -C /data .
```

备份包含管理员密码哈希、QQ 登录状态、Agent 记忆、Skills 和内部密钥，应保存在仅管理员可访问的位置，不要提交到 Git。

恢复时先停止应用容器，保留数据卷，再覆盖对应数据：

```bash
docker compose stop gateway agent-py nonebot
tar -xzf agent-qq-backup-YYYY-MM-DD.tar.gz
docker run --rm -v deploy_gateway-data:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar -xzf /backup/gateway-data-YYYY-MM-DD.tar.gz -C /data'
docker run --rm -v deploy_agent-data:/data -v "$PWD":/backup alpine \
  sh -c 'rm -rf /data/* && tar -xzf /backup/agent-data-YYYY-MM-DD.tar.gz -C /data'
docker compose up -d
```

恢复完成后打开管理台，检查管理员登录、QQ 连接、Agent 心跳和工具数量。`docker compose down -v` 会删除持久数据，只用于确认不再需要恢复的场景。

## 5. 首次扫码配置

Compose 已通过 `MODE=reverse_ws` 自动写入 OneBot 反向 WebSocket 配置（`ws://nonebot:8080/onebot/v11/ws`），无需手动添加网络配置。

1. 打开管理台 `http://127.0.0.1:8002/admin/`。首次部署会引导创建管理员账号，已有账号时直接登录。
2. 在「总览 → QQ 接入」扫码登录 QQ；刷新二维码会直接更新图片。需要排查时可打开 `http://127.0.0.1:6099/webui/`，使用实际 `webui.json` 中的 Token；首次创建后的值可能和后来修改的 `.env` 不同。
3. 在 NoneBot 日志确认出现 OneBot 连接成功信息。
4. 打开管理台 `http://127.0.0.1:8002/admin/`，在权限配置中填写主人 QQ。
5. 私聊机器人发送消息测试。

配置与登录态持久化在 `deploy/data/napcat/` 下。删除该目录会同时清除登录状态和 OneBot 配置。

## 6. 配置权限与工具

管理台的「API 密钥」页展示加密存储状态。修改渠道密钥仍在「模型」页进行，留空表示保持原密钥，点击「清除」才会删除。旧 YAML 密钥可用该页的一次性迁移按钮转入 SQLite。

「系统状态」页独立检测 Gateway、Agent、NoneBot 和 OneBot。NoneBot 进程可达不等于 QQ 已登录，页面会分别显示。

> 安全提示：默认 Compose 不挂载 Docker socket。需要容器启停时，显式使用 `-f docker-compose.yml -f docker-compose.control.yml`；该覆盖配置会挂载 `/var/run/docker.sock`，并额外安装 Docker CLI，相当于授予 Gateway 容器较高的宿主机权限。请仅在可信主机上启用，不要将管理台暴露到公网。

```bash
docker compose -f docker-compose.yml -f docker-compose.control.yml up -d
```

`config/gateway.docker.yaml` 是 Gateway 的真实配置。管理台保存后写回该文件。

- `permission.owner_qq`：主人 QQ。模板默认为空，必须在管理台「权限」页添加自己的 QQ；留空时没有任何账号拥有管理权限。
- `permission.whitelist`：授权用户。
- `permission.group_policy`：群策略。
- `permission.disabled_tools`：全局禁用的工具。

默认已启用联网搜索：`config/gateway.docker.yaml` 里的 `duckduckgo` MCP 会在 `agent-py` 容器内通过
`duckduckgo-mcp-server` 提供 `search` 和 `fetch_content` 工具，首次启动时会自动在「Skills」页预置一条已启用的
「联网搜索」Skill。可在 MCP 页调整允许档位或群内可见性；如换用其他 stdio MCP，记得在 Compose 中为 `agent-py`
挂载对应工具目录并填写容器内路径。

## 7. 常用命令

```bash
docker compose restart nonebot gateway
docker compose logs --tail=100 napcat
docker compose down
docker compose down -v   # 危险：删除登录状态、记忆和配置卷
```

## 8. 从 Windows 开发环境访问

WSL2 的 localhost 通常会自动转发到 Windows。如果无法访问：

```bash
ip addr show eth0
```

当前 Compose 将管理端口绑定到 `127.0.0.1`；直接访问 WSL IP 不会绕过此绑定。先在 WSL 验证 localhost 健康检查，再检查 Windows 到 WSL 的 localhost 转发。不要直接将管理端口暴露到公网。

若 Windows 曾启动本地 Gateway，它可能占用同一个 8002 端口，出现“新页面文件配旧后端”的情况。可在 Windows PowerShell 用 `Get-NetTCPConnection -LocalPort 8002 -State Listen` 核对进程，确认属于旧项目后再停止。Linux 正式部署不需要额外打开脚本，浏览器直接访问 `http://127.0.0.1:8002/admin/` 即可。

## 已知限制

- 启动入口、桥接探针和管理台已通过本地测试；完整 Docker/QQ 收发仍需在部署的 WSL 环境验收。
- NoneBot 插件已通过真实运行环境冒烟测试：健康检查、动作鉴权、动作白名单、私聊事件序列化与转发。
- NapCat Docker 镜像和环境变量应以镜像官方说明为准；首次配置 WebUI 是必要步骤。
- NoneBot 插件只做事件与动作转发，不实现第二套权限、记忆或工具逻辑。
- Agent 与 NapCat 共享 `/app/output` 卷；自定义工具生成文件时应放在该目录，否则 OneBot 无法读取。
- 图片消息中的 `url` 若指向容器内地址，Agent 可能无法直接读取；当前应使用可被 Agent 容器访问的公网或内网 URL。
- 个人 QQ Unofficial 协议存在账号风控和平台合规风险。
