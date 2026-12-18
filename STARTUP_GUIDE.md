# QQ Agent 启动指南

## 🚀 快速开始

### 一键启动（推荐）

**Windows 双击运行:**
```
start.bat
```

**或使用 PowerShell:**
```powershell
.\scripts\start-all.ps1
```

启动完成后访问: **http://127.0.0.1:8002**

---

## 📋 启动流程

### 自动启动顺序

1. **检查端口** (8002, 8000)
2. **启动 Agent** (Python 后端)
3. **启动 Gateway** (TypeScript 网关)
4. **健康检查** (等待服务就绪)
5. **启动 NapCat** (QQ 协议端，需要扫码)

### 健康检查端点

- Agent: http://127.0.0.1:8000/health
- Gateway: http://127.0.0.1:3001/health (内部)
- 管理界面: http://127.0.0.1:8002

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

### 一键停止

**Windows 双击运行:**
```
stop.bat
```

**或使用 PowerShell:**
```powershell
.\scripts\stop-all.ps1
```

### 注意事项

- 停止脚本只会停止 Agent 和 Gateway
- **NapCat/QQ 不会被停止**（保留登录状态）
- 如需完全停止，请在任务管理器中结束 QQ.exe

---

## 🔧 分步启动（调试用）

如果自动启动失败，可以分步启动排查问题：

### Step 1: 启动 Agent

```powershell
cd E:\project\python\agent_qq
.\scripts\start-agent.ps1
```

**验证:**
```powershell
Invoke-RestMethod http://127.0.0.1:8000/health
```

---

### Step 2: 启动 Gateway

```powershell
cd E:\project\python\agent_qq
.\scripts\start-gateway.ps1
```

**验证:**
- 访问: http://127.0.0.1:8002
- 应该能看到管理界面

---

### Step 3: 启动 NapCat

```powershell
cd E:\project\python\agent_qq
.\scripts\start-napcat.ps1
```

**需要管理员权限!**

启动后会显示二维码，使用手机 QQ 扫码登录。

---

## ⚙️ 配置文件

### Agent 配置

**默认:** `config/agent.yaml`

**自定义:**
```powershell
.\scripts\start-all.ps1 -AgentConfig "path/to/agent.yaml"
```

---

### Gateway 配置

**默认:** `config/gateway.yaml`

**自定义:**
```powershell
.\scripts\start-all.ps1 -GatewayConfig "path/to/gateway.yaml"
```

---

### 跳过 NapCat

仅启动 Agent 和 Gateway，不启动 NapCat:

```powershell
.\scripts\start-all.ps1 -SkipNapCat
```

**使用场景:**
- 调试后端逻辑
- NapCat 已在其他方式运行
- 只需要管理界面

---

## 🐛 常见问题

### Q1: 端口被占用

**错误提示:**
```
以下端口已被占用，未启动任何进程：
  3001  node.exe (PID 12345)
```

**解决方法:**

**方法1: 停止旧实例**
```powershell
.\scripts\stop-all.ps1
```

**方法2: 手动结束进程**
```powershell
# 查找占用端口的进程
netstat -ano | findstr 8002

# 结束进程（替换 PID）
taskkill /F /PID 12345
```

---

### Q2: Agent 启动失败

**检查步骤:**

1. **查看日志:**
   ```powershell
   Get-Content logs\run-agent.err.log -Tail 20
   ```

2. **检查 Python 环境:**
   ```powershell
   python --version
   # 应该显示 Python 3.10+
   ```

3. **检查依赖:**
   ```powershell
   cd agent
   pip list | findstr openai
   ```

4. **手动测试:**
   ```powershell
   cd agent
   python -m agent_py
   ```

---

### Q3: Gateway 启动失败

**检查步骤:**

1. **查看日志:**
   ```powershell
   Get-Content logs\run-gateway.err.log -Tail 20
   ```

2. **检查 Node.js:**
   ```powershell
   node --version
   # 应该显示 v18.0.0+
   ```

3. **重新编译:**
   ```powershell
   cd gateway-ts
   npm install
   npm run build
   ```

4. **手动测试:**
   ```powershell
   cd gateway-ts
   npm run start
   ```

---

### Q4: NapCat 需要管理员权限

**错误提示:**
```
需要管理员权限，正在提权…
```

**解决方法:**

**方法1: 允许提权（推荐）**
- UAC 弹窗点击「是」
- 脚本会自动以管理员身份重新运行

**方法2: 直接以管理员运行**
```
1. 右键 start.bat
2. 选择「以管理员身份运行」
```

**方法3: PowerShell 管理员模式**
```powershell
# 右键 PowerShell → 以管理员身份运行
cd E:\project\python\agent_qq
.\scripts\start-all.ps1
```

---

### Q5: 二维码不显示

**可能原因:**
- QQ 未安装或版本不兼容
- NapCat 配置错误
- 普通 QQ 仍在运行

**解决步骤:**

1. **结束普通 QQ:**
   ```batch
   cd napcat\shell
   KillQQ.bat
   ```

2. **重新启动 NapCat:**
   ```powershell
   .\scripts\start-napcat.ps1
   ```

3. **检查日志:**
   - 在 NapCat 窗口查看输出
   - 寻找错误信息

4. **使用 NapCat WebUI:**
   - 访问: http://localhost:6099
   - 在浏览器中查看二维码

---

### Q6: 启动后无法访问管理界面

**检查清单:**

1. **确认 Gateway 已启动:**
   ```powershell
   Get-Process | Where-Object { $_.ProcessName -eq "node" }
   ```

2. **确认端口监听:**
   ```powershell
netstat -ano | findstr 8002
   ```

3. **检查防火墙:**
   - Windows 防火墙可能阻止访问
   - 添加例外规则或临时关闭测试

4. **尝试其他浏览器:**
   - 有时浏览器缓存会导致问题
   - 使用无痕模式访问

5. **检查配置文件:**
   ```yaml
   # config/gateway.yaml
   server:
     host: "127.0.0.1"
   http_port: 8002
   ```

---

## 🔄 完整重启流程

如果遇到奇怪问题，尝试完整重启：

```powershell
# 1. 停止所有服务
.\scripts\stop-all.ps1

# 2. 确认进程已结束
Get-Process | Where-Object { 
    $_.ProcessName -eq "python" -or 
    $_.ProcessName -eq "node" -or 
    $_.ProcessName -eq "QQ" 
}

# 3. 如有残留，手动结束
taskkill /F /IM python.exe
taskkill /F /IM node.exe

# 4. 清理 PID 文件
Remove-Item logs\run\*.pid -Force

# 5. 重新启动
.\scripts\start-all.ps1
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
│ Agent (Python)│    │ NapCat (QQ)       │
│ 端口: 8000    │    │ OneBot WebSocket  │
│ LLM 对话处理  │    │ ws://127.0.0.1:3001│
└──────────────┘    └────────────────────┘
```

---

## 💡 高级用法

### 开发模式

**Agent 热重载:**
```powershell
cd agent
python -m agent_py --reload
```

**Gateway 开发模式:**
```powershell
cd gateway-ts
npm run dev
```

---

### 多实例运行

修改配置文件使用不同端口:

**实例1 (主):**
```yaml
# config/gateway.yaml
server:
   http_port: 8002
onebot:
  ws_port: 3001
```

**实例2 (副):**
```yaml
# config/gateway-2.yaml
server:
  http_port: 8082
onebot:
  ws_port: 3002
```

启动:
```powershell
.\scripts\start-all.ps1 -GatewayConfig "config\gateway-2.yaml" -SkipNapCat
```

---

## 🔐 生产环境建议

### 1. 使用配置文件

不要修改默认配置，创建自定义配置:

```powershell
Copy-Item config\gateway.yaml config\gateway.prod.yaml
# 编辑 gateway.prod.yaml
.\scripts\start-all.ps1 -GatewayConfig "config\gateway.prod.yaml"
```

---

### 2. 配置日志轮转

防止日志文件过大:

```powershell
# 定期清理旧日志
Get-ChildItem logs\*.log | Where-Object { 
    $_.LastWriteTime -lt (Get-Date).AddDays(-7) 
} | Remove-Item
```

---

### 3. 监控进程

创建监控脚本:

```powershell
# monitor.ps1
while ($true) {
    $agent = Get-Content logs\run\agent.pid -ErrorAction SilentlyContinue
    if ($agent -and -not (Get-Process -Id $agent -ErrorAction SilentlyContinue)) {
        Write-Host "Agent 已停止，重启中..."
        .\scripts\start-all.ps1 -SkipNapCat
    }
    Start-Sleep -Seconds 30
}
```

---

### 4. 定时备份配置

```powershell
# backup-config.ps1
$date = Get-Date -Format "yyyy-MM-dd"
$backup = "backups\config-$date.zip"
Compress-Archive -Path config\* -DestinationPath $backup
```

---

## 📞 获取帮助

如果以上方法都无法解决问题:

1. **查看完整日志:**
   ```powershell
   Get-Content logs\run-*.log
   ```

2. **收集诊断信息:**
   ```powershell
   # 系统信息
   systeminfo
   
   # 进程状态
   Get-Process | Where-Object { 
       $_.ProcessName -match "python|node|QQ" 
   }
   
   # 端口占用
   netstat -ano | findstr "8002 8000"
   ```

3. **提交 Issue 时附上:**
   - 错误日志
   - 系统版本
   - Python/Node.js 版本
   - 配置文件（隐藏敏感信息）

---

**更新时间**: 2026-12-13  
**维护者**: Kiro AI Assistant
