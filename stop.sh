#!/usr/bin/env bash
#
# QQ Agent 停止服务（Linux / macOS / Git Bash）

set -u

GREEN='\033[0;32m'; YELLOW='\033[1;33m'; NC='\033[0m'

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_DIR="$SCRIPT_DIR/logs/run"

echo ""
echo "===================================="
echo "   QQ Agent 停止服务"
echo "===================================="
echo ""

stopped=0

kill_pid() {
    local pid=$1 name=$2
    [ -n "$pid" ] || return
    if kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null
        for _ in 1 2 3 4 5; do
            kill -0 "$pid" 2>/dev/null || break
            sleep 0.5
        done
        kill -9 "$pid" 2>/dev/null
        echo -e "${GREEN}  已停止 $name (PID $pid)${NC}"
        stopped=$((stopped + 1))
    else
        echo -e "${YELLOW}  $name (PID $pid) 已不在运行${NC}"
    fi
}

if [ -d "$PID_DIR" ]; then
    for name in agent gateway; do
        f="$PID_DIR/$name.pid"
        if [ -f "$f" ]; then
            kill_pid "$(cat "$f" 2>/dev/null)" "$name"
            rm -f "$f"
        else
            echo -e "${YELLOW}  $name 没有 PID 记录，跳过${NC}"
        fi
    done
else
    echo -e "${YELLOW}  没有找到运行记录${NC}"
fi

# 兜底：PID 记录可能只指向 shell 父进程，按端口再清理一次
port_listeners() {
    local port=$1
    case "$(uname -s 2>/dev/null)" in
        MINGW*|MSYS*|CYGWIN*)
            netstat -ano 2>/dev/null | grep -E "[:.]$port[[:space:]]" | grep "LISTENING" | awk '{print $NF}' | sort -u
            ;;
        *)
            if command -v lsof >/dev/null 2>&1; then
                lsof -Pi :"$port" -sTCP:LISTEN -t 2>/dev/null | sort -u
            elif command -v ss >/dev/null 2>&1; then
                ss -ltnp 2>/dev/null | grep -E "[:.]$port[[:space:]]" | grep -oE 'pid=[0-9]+' | cut -d= -f2 | sort -u
            fi
            ;;
    esac
}

for port in 8000 8002; do
    for pid in $(port_listeners "$port"); do
        if [ -n "$pid" ] && [ "$pid" != "0" ]; then
            kill_pid "$pid" "端口 $port"
        fi
    done
done

echo ""
echo "===================================="
echo -e "${GREEN}  停止完成（$stopped 个进程）${NC}"
echo "===================================="
echo ""
echo "注意：NapCat / QQ 未被停止，需要时请手动关闭。"
echo ""
