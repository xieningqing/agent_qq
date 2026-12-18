# QQ Agent 启动指南 (Linux/macOS)

## 🚀 快速开始

### 一键启动

```bash
# 1. 添加执行权限（首次运行）
chmod +x start.sh stop.sh

# 2. 启动服务
./start.sh
```

启动完成后访问: **http://127.0.0.1:8002**

---

## 📋 启动流程

### 自动启动顺序

1. **检查必要命令** (python3, node, npm)
2. **检查端口** (8002, 8000)
3. **启动 Agent** (Python 后端)
4. **启动 Gateway** (TypeScript 网关)
5. **健康检查** (等待服务就绪)

### 健康检查端点

- Agent: http://127.0.0.1:8000/health
- Gateway: http://127.0.0.1:8002

---

## 📂 日志文件位置

所有日志保存在 `logs/` 目录：

```
logs/
├── run/
│   ├── agent.pid       # Agent 进程 ID
│   └── gateway.pid     # Gateway 进程 ID
├── run-agent.out.log   # Agent 标准输出
├── run-agent.err.log   # Agent 错误输出
├── run-gateway.out.log # Gateway 标准输出
└── run-gateway.err.log # Gateway 错误输出
```

---

## 🛑 停止服务

```bash
./stop.sh
```

### 注意事项

- 停止脚本只会停止 Agent 和 Gateway
- **NapCat/QQ 不会被停止**（保留登录状态）

---

## 🔧 分步启动（调试用）

### Step 1: 启动 Agent

```bash
cd agent
python3 -m agent_py
```

**验证:**
```bash
curl http://127.0.0.1:8000/health
```

---

### Step 2: 启动 Gateway

```bash
cd gateway-ts
npm run start
```

**验证:**
- 访问: http://127.0.0.1:8002
- 应该能看到管理界面

---

## ⚙️ 命令行参数

### 跳过 NapCat

```bash
./start.sh --skip-napcat
```

仅启动 Agent 和 Gateway，不显示 NapCat 提示。

---

## 🐛 常见问题

### Q1: 权限被拒绝

**错误提示:**
```
bash: ./start.sh: Permission denied
```

**解决方法:**
```bash
chmod +x start.sh stop.sh
```

---

### Q2: 端口被占用

**错误提示:**
```
[警告] 端口 8002 已被占用
```

**解决方法:**

**方法1: 停止旧实例**
```bash
./stop.sh
```

**方法2: 查找并结束进程**
```bash
# macOS/Linux
lsof -i :8002

# 结束进程（替换 PID）
kill -9 <PID>
```

---

### Q3: Python/Node.js 未安装

**Ubuntu/Debian:**
```bash
sudo apt update
sudo apt install python3 python3-pip nodejs npm
```

**macOS (Homebrew):**
```bash
brew install python@3.10 node
```

**验证安装:**
```bash
python3 --version  # 应显示 3.10+
node --version     # 应显示 v18.0.0+
npm --version      # 应显示 8.0.0+
```

---

### Q4: Agent 启动失败

**检查步骤:**

1. **查看错误日志:**
   ```bash
   tail -n 20 logs/run-agent.err.log
   ```

2. **检查 Python 依赖:**
   ```bash
   cd agent
   pip3 list | grep openai
   ```

3. **安装依赖:**
   ```bash
   cd agent
   pip3 install -r requirements.txt
   ```

4. **手动测试:**
   ```bash
   cd agent
   python3 -m agent_py
   ```

---

### Q5: Gateway 启动失败

**检查步骤:**

1. **查看错误日志:**
   ```bash
   tail -n 20 logs/run-gateway.err.log
   ```

2. **安装依赖:**
   ```bash
   cd gateway-ts
   npm install
   ```

3. **编译 TypeScript:**
   ```bash
   cd gateway-ts
   npm run build
   ```

4. **手动测试:**
   ```bash
   cd gateway-ts
   npm run start
   ```

---

### Q6: 在 Linux/macOS 上运行 NapCat

**问题:**
NapCat 主要为 Windows 设计，依赖 QQ Windows 客户端。

**解决方案:**

**方案1: Docker (推荐)**

使用第三方 Docker 镜像运行 NapCat:

```bash
# 拉取镜像
docker pull mlikiowa/napcat-docker:latest

# 运行容器
docker run -d \
  --name napcat \
  -p 3001:3001 \
  -p 6099:6099 \
  -v $(pwd)/napcat-data:/app/napcat \
  mlikiowa/napcat-docker:latest
```

**方案2: Wine (复杂)**

在 Linux 上使用 Wine 运行 Windows 版本。

**方案3: 远程 Windows 服务器**

在 Windows 机器上运行 NapCat，配置 WebSocket 连接到本机。

---

## 🔄 完整重启流程

```bash
# 1. 停止所有服务
./stop.sh

# 2. 确认进程已结束
ps aux | grep -E 'python|node' | grep -v grep

# 3. 清理 PID 文件
rm -f logs/run/*.pid

# 4. 重新启动
./start.sh
```

---

## 📊 服务架构图

```
┌─────────────────────────────────────────┐
│         用户 (浏览器)                    │
│      http://127.0.0.1:8002              │
└──────────────┬──────────────────────────┘
               │
               ▼
┌─────────────────────────────────────────┐
│      Gateway (TypeScript)               │
│      • 端口: 8002 (管理界面)            │
│      • 端口: 3001 (OneBot 接收)         │
│      • 工具注册和权限控制                │
└───────┬──────────────────┬──────────────┘
        │                  │
        │                  │
        ▼                  ▼
┌──────────────┐    ┌────────────────────┐
│ Agent (Python)│    │ NapCat (Docker)   │
│ 端口: 8000    │    │ OneBot WebSocket  │
│ LLM 对话处理  │    │ ws://127.0.0.1:3001│
└──────────────┘    └────────────────────┘
```

---

## 💡 高级用法

### 后台运行

**使用 nohup:**
```bash
nohup ./start.sh > /dev/null 2>&1 &
```

**使用 screen:**
```bash
screen -S agent
./start.sh
# Ctrl+A, D 分离会话

# 重新连接
screen -r agent
```

**使用 tmux:**
```bash
tmux new -s agent
./start.sh
# Ctrl+B, D 分离会话

# 重新连接
tmux attach -t agent
```

---

### Systemd 服务 (Linux)

创建系统服务，开机自启：

```bash
# 创建服务文件
sudo nano /etc/systemd/system/qq-agent.service
```

**服务内容:**
```ini
[Unit]
Description=QQ Agent Service
After=network.target

[Service]
Type=forking
User=your-username
WorkingDirectory=/path/to/agent_qq
ExecStart=/path/to/agent_qq/start.sh --skip-napcat
ExecStop=/path/to/agent_qq/stop.sh
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

**启用服务:**
```bash
sudo systemctl daemon-reload
sudo systemctl enable qq-agent
sudo systemctl start qq-agent

# 查看状态
sudo systemctl status qq-agent
```

---

### 开发模式

**Agent 热重载:**
```bash
cd agent
python3 -m agent_py --reload
```

**Gateway 开发模式:**
```bash
cd gateway-ts
npm run dev
```

---

## 🔐 生产环境建议

### 1. 使用非 root 用户

```bash
# 创建专用用户
sudo useradd -m -s /bin/bash agent
sudo -u agent bash
cd ~
git clone <repo>
```

---

### 2. 配置防火墙

**UFW (Ubuntu):**
```bash
sudo ufw allow from 127.0.0.1 to any port 8002
sudo ufw allow from 127.0.0.1 to any port 8000
sudo ufw enable
```

**iptables:**
```bash
sudo iptables -A INPUT -p tcp -s 127.0.0.1 --dport 8002 -j ACCEPT
sudo iptables -A INPUT -p tcp --dport 8002 -j DROP
```

---

### 3. 配置日志轮转

创建 `/etc/logrotate.d/qq-agent`:

```
/path/to/agent_qq/logs/*.log {
    daily
    rotate 7
    compress
    delaycompress
    missingok
    notifempty
    create 0644 agent agent
}
```

---

### 4. 监控脚本

```bash
#!/bin/bash
# monitor.sh

while true; do
    if ! curl -s http://127.0.0.1:8000/health > /dev/null; then
        echo "Agent down, restarting..."
        ./stop.sh
        sleep 2
        ./start.sh --skip-napcat
    fi
    sleep 30
done
```

---

## 📞 获取帮助

如果以上方法都无法解决问题:

1. **查看完整日志:**
   ```bash
   cat logs/run-*.log
   ```

2. **收集诊断信息:**
   ```bash
   # 系统信息
   uname -a
   
   # 进程状态
   ps aux | grep -E 'python|node'
   
   # 端口占用
   lsof -i :8002 -i :8000 -i :3001
   ```

3. **提交 Issue 时附上:**
   - 错误日志
   - 系统版本 (uname -a)
   - Python/Node.js 版本
   - 配置文件（隐藏敏感信息）

---

**更新时间**: 2026-12-13  
**维护者**: Kiro AI Assistant
