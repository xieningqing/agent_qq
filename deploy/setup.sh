#!/usr/bin/env bash
set -eu

DIR="$(cd "$(dirname "$0")" && pwd)"
ENV_FILE="$DIR/.env"

for name in gateway agent gateway.docker; do
    target="$DIR/../config/$name.yaml"
    if [ ! -f "$target" ]; then
        cp "$DIR/../config/$name.example.yaml" "$target"
    fi
done

if ! command -v openssl >/dev/null 2>&1; then
    echo "缺少 openssl，请先运行 sudo apt install openssl。" >&2
    exit 1
fi
if ! command -v docker >/dev/null 2>&1; then
    echo "缺少 Docker，请先安装 Docker Engine 与 Compose 插件。" >&2
    exit 1
fi
if ! docker info >/dev/null 2>&1 && ! sudo -n docker info >/dev/null 2>&1; then
    echo "当前用户无法访问 Docker。请执行 sudo usermod -aG docker \"$USER\" 后重新登录。" >&2
    exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
    echo "缺少 docker compose 插件，请安装 docker-compose-v2。" >&2
    exit 1
fi

if [ ! -f "$ENV_FILE" ]; then
    cp "$DIR/.env.example" "$ENV_FILE"
fi

if grep -qE '^GATEWAY_AUTH_TOKEN=replace-with-a-long-random-token$' "$ENV_FILE" || ! grep -qE '^GATEWAY_AUTH_TOKEN=[A-Za-z0-9+/=_-]{32,}$' "$ENV_FILE"; then
    token=$(openssl rand -hex 32)
    if grep -q '^GATEWAY_AUTH_TOKEN=' "$ENV_FILE"; then
        sed -i "s#^GATEWAY_AUTH_TOKEN=.*#GATEWAY_AUTH_TOKEN=$token#" "$ENV_FILE"
    else
        echo "GATEWAY_AUTH_TOKEN=$token" >> "$ENV_FILE"
    fi
    echo "已生成新的 GATEWAY_AUTH_TOKEN"
fi

if ! grep -qE '^NAPCAT_WEBUI_TOKEN=.+' "$ENV_FILE"; then
    webui=$(openssl rand -hex 24)
    if grep -q '^NAPCAT_WEBUI_TOKEN=' "$ENV_FILE"; then
        sed -i "s#^NAPCAT_WEBUI_TOKEN=.*#NAPCAT_WEBUI_TOKEN=$webui#" "$ENV_FILE"
    else
        echo "NAPCAT_WEBUI_TOKEN=$webui" >> "$ENV_FILE"
    fi
    echo "已生成新的 NAPCAT_WEBUI_TOKEN"
fi

if ! grep -qE '^SECRET_ENCRYPTION_KEY=.{40,}$' "$ENV_FILE"; then
    key=$(openssl rand -base64 32 | tr -d '\n')
    if grep -q '^SECRET_ENCRYPTION_KEY=' "$ENV_FILE"; then
        sed -i "s#^SECRET_ENCRYPTION_KEY=.*#SECRET_ENCRYPTION_KEY=$key#" "$ENV_FILE"
    else
        echo "SECRET_ENCRYPTION_KEY=$key" >> "$ENV_FILE"
    fi
    echo "已生成新的 SECRET_ENCRYPTION_KEY"
fi

echo "环境变量已就绪：$ENV_FILE"
