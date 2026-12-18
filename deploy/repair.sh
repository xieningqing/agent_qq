#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"
if ! command -v curl >/dev/null 2>&1; then
    echo '缺少 curl，请先运行 sudo apt-get install curl。'
    exit 1
fi
if [[ ! -f .env ]]; then
    echo '缺少 deploy/.env，请先运行 bash setup.sh，再运行本脚本。'
    exit 1
fi
if docker info >/dev/null 2>&1; then
    docker_cmd=(docker)
else
    docker_cmd=(sudo docker)
    "${docker_cmd[@]}" info >/dev/null
fi
"${docker_cmd[@]}" compose version >/dev/null
echo '正在重建 Agent、Gateway 和 NoneBot；保留现有数据卷和 QQ 登录配置。'
"${docker_cmd[@]}" compose --progress plain build agent-py gateway nonebot
"${docker_cmd[@]}" compose up -d --no-deps napcat
if ! "${docker_cmd[@]}" compose up -d --force-recreate agent-py gateway nonebot; then
    "${docker_cmd[@]}" compose ps -a
    "${docker_cmd[@]}" compose logs --tail=50 agent-py gateway nonebot
    exit 1
fi
for attempt in {1..30}; do
    if curl --fail --silent --max-time 3 http://127.0.0.1:8002/health >/dev/null &&
       curl --fail --silent --max-time 3 http://127.0.0.1:8080/onebot/health >/dev/null; then
        "${docker_cmd[@]}" compose ps -a
        if ! "${docker_cmd[@]}" compose exec -T gateway node --input-type=module <<'NODE'
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const base = process.env.NAPCAT_WEBUI_URL || 'http://napcat:6099';
let token = process.env.NAPCAT_WEBUI_TOKEN || '';
try {
    token = JSON.parse(readFileSync(process.env.NAPCAT_WEBUI_CONFIG, 'utf8')).token || token;
} catch {}
async function request(path, body, credential) {
    const headers = { 'Content-Type': 'application/json' };
    if (credential) headers.Authorization = `Bearer ${credential}`;
    const response = await fetch(`${base}/api${path}`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`NapCat HTTP ${response.status}`);
    return response.json();
}
try {
    if (!token) throw new Error('网关没有读取到 NapCat WebUI Token');
    const login = await request('/auth/login', { hash: createHash('sha256').update(`${token}.napcat`).digest('hex') });
    const credential = login.data?.Credential;
    if (!credential) throw new Error('NapCat WebUI 鉴权失败，请检查 Token 或二次验证设置');
    const status = await request('/QQLogin/CheckLoginStatus', {}, credential);
    if (status.code !== 0) throw new Error('无法读取 QQ 登录状态');
    if (status.data?.isLogin) console.log('QQ 已登录，扫码步骤可跳过。');
    else {
        const qr = await request('/QQLogin/GetQQLoginQrcode', {}, credential);
        console.log(qr.code === 0 && qr.data?.qrcode
            ? '二维码接口正常，可以在管理台扫码。'
            : 'NapCat 可连接，但二维码尚未生成。请在管理台查看登录进度。');
    }
} catch (error) {
    console.error(error.message);
    process.exitCode = 1;
}
NODE
        then
            echo '服务健康检查已通过，但 NapCat 取码检查失败；请按上方提示排查。'
        fi
        echo '服务已就绪。管理台：http://localhost:8002/admin/'
        echo 'NapCat 控制台：http://localhost:6099/webui/'
        echo '请在管理台按 Ctrl+F5，进入总览刷新二维码，再用手机 QQ 扫码确认。'
        exit 0
    fi
    sleep 2
done
echo '服务尚未就绪，以下是启动状态与最近日志：'
"${docker_cmd[@]}" compose ps -a
"${docker_cmd[@]}" compose logs --tail=50 agent-py gateway nonebot
exit 1
