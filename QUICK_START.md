# QQ Agent 快速启动

## 🚀 一键启动

### Windows

**双击运行:**
```
start.bat
```

**或 PowerShell:**
```powershell
.\scripts\start-all.ps1
```

### Linux/macOS

```bash
# 首次运行添加执行权限
chmod +x start.sh stop.sh

# 启动服务
./start.sh
```

---

## 🌐 访问地址

启动成功后访问:

- **管理界面**: http://127.0.0.1:8002
- **NapCat UI**: http://localhost:6099
- **Agent API**: http://127.0.0.1:8000/health

---

## 🛑 停止服务

### Windows

**双击运行:**
```
stop.bat
```

**或 PowerShell:**
```powershell
.\scripts\stop-all.ps1
```

### Linux/macOS

```bash
./stop.sh
```

---

## 📋 启动流程

1. ✅ 检查端口 (8002, 8000)
2. ✅ 启动 Agent (Python 后端)
3. ✅ 启动 Gateway (TypeScript 网关)
4. ✅ 健康检查 (等待服务就绪)
5. ✅ 启动 NapCat (QQ 协议端，需要扫码)

---

## 🔧 首次使用步骤

### 1. 安装依赖

**Python 依赖:**
```bash
cd agent
pip install -r requirements.txt
```

**Node.js 依赖:**
```bash
cd gateway-ts
npm install
npm run build
```

### 2. 配置文件

复制示例配置:
```bash
# Windows
copy config\agent.example.yaml config\agent.yaml
copy config\gateway.example.yaml config\gateway.yaml

# Linux/macOS
cp config/agent.example.yaml config/agent.yaml
cp config/gateway.example.yaml config/gateway.yaml
```

编辑配置文件，填入 API 密钥等信息。

### 3. 启动服务

```bash
# Windows
start.bat

# Linux/macOS
./start.sh
```

### 4. 登录 QQ

1. 打开管理界面: http://127.0.0.1:8002
2. 进入「总览」页面
3. 点击「登录指南」
4. 使用手机 QQ 扫码登录

---

## 🐛 常见问题

### Q: 端口被占用

**Windows:**
```powershell
# 查看占用进程
netstat -ano | findstr 8002

# 结束进程
taskkill /F /PID <PID>
```

**Linux/macOS:**
```bash
# 查看占用进程
lsof -i :8002

# 结束进程
kill -9 <PID>
```

---

### Q: 启动失败

查看日志文件:

```
logs/
├── run-agent.err.log     # Agent 错误日志
└── run-gateway.err.log   # Gateway 错误日志
```

---

### Q: 二维码不显示

访问 NapCat WebUI: http://localhost:6099

或在管理界面点击「打开 NapCat 控制台」

---

## 📚 详细文档

- **Windows 启动指南**: [STARTUP_GUIDE.md](STARTUP_GUIDE.md)
- **Linux/macOS 指南**: [STARTUP_GUIDE_UNIX.md](STARTUP_GUIDE_UNIX.md)
- **账号管理**: [gateway-ts/ACCOUNT_MANAGER.md](gateway-ts/ACCOUNT_MANAGER.md)
- **管理界面**: [gateway-ts/ADMIN_IMPROVEMENTS.md](gateway-ts/ADMIN_IMPROVEMENTS.md)
- **用户手册**: [gateway-ts/public/USAGE.md](gateway-ts/public/USAGE.md)

---

## 📊 项目结构

```
agent_qq/
├── start.bat              # Windows 一键启动
├── stop.bat               # Windows 一键停止
├── start.sh               # Linux/macOS 启动
├── stop.sh                # Linux/macOS 停止
├── agent/                 # Python Agent
├── gateway-ts/            # TypeScript Gateway
├── napcat/                # NapCat QQ 协议端
├── config/                # 配置文件
├── logs/                  # 日志文件
└── scripts/               # PowerShell 脚本
```

---

## 🎯 下一步

1. ✅ 启动服务
2. ✅ 登录 QQ
3. ✅ 打开管理界面
4. ✅ 配置权限和工具
5. ✅ 开始使用！

---

**快速帮助**: 有问题请查看对应平台的详细启动指南

- Windows: [STARTUP_GUIDE.md](STARTUP_GUIDE.md)
- Linux/macOS: [STARTUP_GUIDE_UNIX.md](STARTUP_GUIDE_UNIX.md)
