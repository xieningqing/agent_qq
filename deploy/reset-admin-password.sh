#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
if [[ ! -f .env ]]; then
    echo "缺少 deploy/.env，请先完成部署。" >&2
    exit 1
fi
if docker info >/dev/null 2>&1; then
    docker_cmd=(docker)
else
    docker_cmd=(sudo docker)
    "${docker_cmd[@]}" info >/dev/null
fi

container="$("${docker_cmd[@]}" compose ps -q gateway)"
if [[ -z "$container" ]]; then
    echo "Gateway 容器未运行，请先启动部署。" >&2
    exit 1
fi

backup="/app/data/admin-auth.json.bak-$(date +%Y%m%d-%H%M%S)"
host_backup="$(pwd)/admin-auth.backup-$(date +%Y%m%d-%H%M%S).json"
if "${docker_cmd[@]}" compose exec -T gateway test -f /app/data/admin-auth.json; then
    "${docker_cmd[@]}" compose exec -T gateway cp /app/data/admin-auth.json "$backup"
    "${docker_cmd[@]}" compose exec -T gateway cat /app/data/admin-auth.json > "$host_backup"
    chmod 600 "$host_backup"
    echo "已备份管理员文件：$host_backup"
fi
"${docker_cmd[@]}" compose exec -T gateway rm -f /app/data/admin-auth.json
"${docker_cmd[@]}" compose restart gateway >/dev/null

for _ in {1..30}; do
    if curl --fail --silent --max-time 3 http://127.0.0.1:8002/health >/dev/null; then
        echo "管理员登录记录已重置。刷新 http://127.0.0.1:8002/admin/ 重新创建管理员。"
        exit 0
    fi
    sleep 1
done

echo "管理员文件已重置，但 Gateway 尚未通过健康检查。请运行 docker compose logs gateway 排查。" >&2
exit 1
