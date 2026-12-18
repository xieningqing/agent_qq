const { chromium } = require('D:/soft/nvm/node_global/node_modules/playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

async function main() {
  const browser = await chromium.launch({ headless: true });
  const checks = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));

    let offline = true;
    let loggedOut = false;
    let qrRequests = 0;
    await page.route('http://account.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (url.pathname === '/v1/napcat/status') {
        return route.fulfill({ json: {
          installed: true, running: true, mode: 'nonebot',
          onebot_connected: !offline, connected: !offline,
          webui: { port: 6099, url: 'http://localhost:6099/webui' },
          login: offline ? null : { user_id: '1', nickname: 'bot' },
        } });
      }
      if (url.pathname === '/v1/napcat/login-status') {
        if (loggedOut) return route.fulfill({ json: { ok: true, state: 'waiting_qrcode', isLogin: false, isOffline: false, loggedIn: false, onebot_connected: true } });
        if (offline) return route.fulfill({ json: { ok: true, state: 'offline', isLogin: false, isOffline: true, loggedIn: true, onebot_connected: false } });
        return route.fulfill({ json: { ok: true, state: 'ready', isLogin: true, isOffline: false, loggedIn: true, onebot_connected: true } });
      }
      if (url.pathname === '/v1/napcat/qrcode') {
        qrRequests += 1;
        return route.fulfill({ json: { ok: true, svg: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' } });
      }
      if (url.pathname === '/health') return route.fulfill({ json: { uptime_s: 1, tools: 0, onebot_connected: !offline, agent_heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/agent/status') return route.fulfill({ json: { health: {}, mcp: { tools: [] }, heartbeat: { status: 'healthy', running: true } } });
      if (url.pathname === '/v1/config') return route.fulfill({ json: { permission: {}, scheduled_tasks: [], mcp_servers: [] } });
      if (url.pathname === '/v1/agent/sessions') return route.fulfill({ json: { sessions: [] } });
      if (url.pathname === '/v1/tools') return route.fulfill({ json: { tools: [] } });
      if (url.pathname === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (url.pathname === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://account.test/admin/?tab=overview');
    await page.locator('#accountStatusContainer [data-acc]').first().waitFor();
    assert.match(await page.locator('#accountStatusContainer').innerText(), /网络离线，正在自动重连/);
    assert.match(await page.locator('#accountStatusContainer').innerText(), /账号仍保持登录/);
    assert.equal(qrRequests, 0, 'a logged-in account that is offline must not request a QR code');
    checks.push('断网但账号仍登录时显示自动重连，不触发二维码');

    offline = false;
    await page.locator('[data-acc="refresh"]').click();
    await page.waitForFunction(() => document.getElementById('accountStatusContainer').textContent.includes('在线'));
    assert.match(await page.locator('#accountStatusContainer').innerText(), /✓ 已登录/);
    assert.equal(qrRequests, 0);
    checks.push('网络恢复后自动回到在线，不需要扫码');

    loggedOut = true;
    await page.locator('[data-acc="refresh"]').click();
    await page.waitForFunction(() => document.getElementById('qrBox') !== null);
    await page.waitForFunction(() => document.getElementById('qrBox').querySelector('svg') !== null);
    assert.ok(qrRequests >= 1, 'a real logged-out state still shows the QR code');
    checks.push('只有真正未登录时才展示登录二维码');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'account-reconnect-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
