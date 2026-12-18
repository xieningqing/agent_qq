#!/usr/bin/env bash
#
# QQ Agent 一键启动（Linux / macOS / Git Bash）
# 用法：./start.sh [--skip-napcat]
#
# 端口约定（与 config/gateway.yaml 一致）：
#   Agent   : 8000
#   Gateway : 8002  -> 管理界面 http://127.0.0.1:8002/admin/
#   OneBot  : 3001  (由 NapCat 主动连入)

set -u

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; CYAN='\033[0;36m'; NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# Git Bash / MSYS 环境标记
IS_MSYS=0
case "$(uname -s 2>/dev/null)" in
    MINGW*|MSYS*|CYGWIN*) IS_MSYS=1 ;;
esac

LOG_DIR="$SCRIPT_DIR/logs"
PID_DIR="$LOG_DIR/run"
mkdir -p "$LOG_DIR" "$PID_DIR"

AGENT_PORT=8000
GATEWAY_PORT=8002
ADMIN_URL="http://127.0.0.1:${GATEWAY_PORT}/admin/"

echo ""
echo "===================================="
echo "   QQ Agent 一键启动"
echo "===================================="
echo ""

# ---------- 依赖检查 ----------
missing=0
if command -v python3 >/dev/null 2>&1; then
    PY=python3
elif command -v python >/dev/null 2>&1; then
    PY=python
else
    echo -e "${RED}[错误] 未找到 python3 / python${NC}"
    missing=1
fi

for cmd in node npm; do
    if ! command -v "$cmd" >/dev/null 2>&1; then
        echo -e "${RED}[错误] 未找到命令: $cmd${NC}"
        missing=1
    fi
done

if [ "$missing" -eq 1 ]; then
    echo "请先安装缺少的依赖后重试。"
    exit 1
fi

echo -e "  Python : $($PY --version 2>&1)"
echo -e "  Node.js: $(node --version 2>&1)"
echo ""

# ---------- 端口检查 ----------
port_busy() {
    local port=$1
    if [ "$IS_MSYS" -eq 1 ]; then
        netstat -ano 2>/dev/null | grep -E "[:.]$port[[:space:]]" | grep -q "LISTENING"
        return $?
    fi
    if command -v lsof >/dev/null 2>&1; then
        lsof -Pi :"$port" -sTCP:LISTEN -t >/dev/null 2>&1 && return 0
        return 1
    fi
    if command -v ss >/dev/null 2>&1; then
        ss -ltn 2>/dev/null | awk '{print $4}' | grep -qE "[:.]$port$" && return 0
        return 1
    fi
    return 1
}

echo "[检查] 端口占用 ..."
busy=0
for port in "$AGENT_PORT" "$GATEWAY_PORT"; do
    if port_busy "$port"; then
        echo -e "${RED}  [错误] 端口 $port 已被占用${NC}"
        busy=1
    fi
done
if [ "$busy" -eq 1 ]; then
    echo "请先运行 ./stop.sh 停止旧实例。"
    exit 1
fi
echo "  端口 $AGENT_PORT / $GATEWAY_PORT 可用"
echo ""

# ---------- 目录检查 ----------
if [ ! -f "$SCRIPT_DIR/agent-py/run.py" ]; then
    echo -e "${RED}[错误] 未找到 agent-py/run.py${NC}"
    exit 1
fi
if [ ! -f "$SCRIPT_DIR/gateway-ts/package.json" ]; then
    echo -e "${RED}[错误] 未找到 gateway-ts/package.json${NC}"
    exit 1
fi
if [ ! -d "$SCRIPT_DIR/gateway-ts/node_modules" ]; then
    echo -e "${CYAN}首次运行，安装 Gateway 依赖 ...${NC}"
    ( cd "$SCRIPT_DIR/gateway-ts" && npm install ) || { echo -e "${RED}npm install 失败${NC}"; exit 1; }
fi

# ---------- 启动 ----------
echo -e "${CYAN}[1/2] 启动 Agent (python run.py) ...${NC}"
(
    cd "$SCRIPT_DIR/agent-py" || exit 1
    PYTHONIOENCODING=utf-8 nohup "$PY" run.py > "$LOG_DIR/run-agent.out.log" 2>&1 &
    echo $! > "$PID_DIR/agent.pid"
)
echo -e "${GREEN}  已启动 Agent (PID $(cat "$PID_DIR/agent.pid" 2>/dev/null))${NC}"

echo -e "${CYAN}[2/2] 启动 Gateway (npm run start) ...${NC}"
(
    cd "$SCRIPT_DIR/gateway-ts" || exit 1
    nohup npm run start > "$LOG_DIR/run-gateway.out.log" 2>&1 &
    echo $! > "$PID_DIR/gateway.pid"
)
echo -e "${GREEN}  已启动 Gateway (PID $(cat "$PID_DIR/gateway.pid" 2>/dev/null))${NC}"
echo ""

# ---------- 健康检查 ----------
wait_http() {
    local name=$1 url=$2 max=${3:-90}
    local i=0
    echo -e "${CYAN}[..] 等待 $name 就绪 ...${NC}"
    while [ "$i" -lt "$max" ]; do
        if curl -s -o /dev/null --max-time 2 "$url" 2>/dev/null; then
            echo -e "${GREEN}  [OK] $name 已就绪${NC}"
            return 0
        fi
        i=$((i + 1))
        sleep 1
    done
    return 1
}

rollback() {
    echo ""
    echo -e "${YELLOW}启动失败，正在回滚 ...${NC}"
    for name in agent gateway; do
        f="$PID_DIR/$name.pid"
        [ -f "$f" ] || continue
        p=$(cat "$f" 2>/dev/null)
        [ -n "$p" ] && kill "$p" 2>/dev/null
        rm -f "$f"
    done
}

if ! wait_http "Agent" "http://127.0.0.1:${AGENT_PORT}/health" 90; then
    echo -e "${RED}Agent 启动失败，日志尾部：${NC}"
    tail -n 25 "$LOG_DIR/run-agent.out.log" 2>/dev/null
    rollback
    exit 1
fi

if ! wait_http "Gateway" "http://127.0.0.1:${GATEWAY_PORT}/health" 90; then
    echo -e "${RED}Gateway 启动失败，日志尾部：${NC}"
    tail -n 25 "$LOG_DIR/run-gateway.out.log" 2>/dev/null
    rollback
    exit 1
fi

echo ""
echo "===================================="
echo -e "${GREEN}  启动成功${NC}"
echo "===================================="
echo ""
echo -e "  管理界面 : ${GREEN}${ADMIN_URL}${NC}"
echo "  日志目录 : $LOG_DIR"
echo "  停止服务 : ./stop.sh"
echo ""
echo "下一步：打开管理界面 ->「总览」-> 点击「登录指南」完成 QQ 扫码登录。"
echo ""

if [ "${1:-}" = "--skip-napcat" ]; then
    exit 0
fi

echo -e "${YELLOW}提示：NapCat 需要 Windows 环境运行。${NC}"
echo "  Unix 上可用 Docker，或让 Windows 上的 NapCat 连接 ws://<本机IP>:3001/onebot"
echo ""
