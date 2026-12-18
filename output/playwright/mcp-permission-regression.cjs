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

    const config = {
      permission: {
        owner_qq: [],
        whitelist: [],
        base_tools: ['get_weather', 'get_time', 'duckduckgo__search'],
        disabled_tools: [],
        group_policy: {},
        user_policy: {},
      },
      mcp_servers: [{
        name: 'duckduckgo',
        transport: 'stdio',
        command: 'duckduckgo-mcp-server',
        args: ['--fetch-backend', 'auto'],
        allowed_tiers: ['owner', 'authorized', 'public'],
        group_visibility: 'public',
        enabled: true,
      }],
      scheduled_tasks: [],
    };
    let savedConfig = null;

    await page.route('http://mcp.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      const p = url.pathname;
      if (p === '/v1/config') {
        if (request.method() === 'PUT') {
          savedConfig = request.postDataJSON();
          if (savedConfig.permission) Object.assign(config.permission, savedConfig.permission);
        }
        return route.fulfill({ json: config });
      }
      if (p === '/health') return route.fulfill({ json: { ok: true, uptime_s: 10, tools: 2, onebot_connected: true, agent_heartbeat: { status: 'healthy', running: true } } });
      if (p === '/v1/agent/status') return route.fulfill({ json: {
        health: { model: 'glm-5.3-flash', llm_models: 1, llm_channels: 1, llm_configured: true, sessions: 0, mcp_tools: 2 },
        mcp: { tools: [
          { name: 'duckduckgo__search', server: 'duckduckgo', available: true, tiers: ['owner', 'authorized', 'public'], group_visibility: 'public' },
          { name: 'duckduckgo__fetch_content', server: 'duckduckgo', available: true, tiers: ['owner', 'authorized', 'public'], group_visibility: 'public' },
        ] },
        heartbeat: { status: 'healthy', running: true, consecutive_failures: 0 },
      } });
      if (p === '/v1/tools') return route.fulfill({ json: { tools: [
        { name: 'get_weather', description: '查天气', tiers: ['owner', 'authorized', 'public'], source: 'builtin', available: true },
        { name: 'get_time', description: '查时间', tiers: ['owner', 'authorized', 'public'], source: 'builtin', available: true },
      ] } });
      if (p === '/v1/agent/config') return route.fulfill({ json: {
        llm: {
          channels: [{ id: 'c1', name: '本地', base_url: 'http://127.0.0.1:7864/v1', enabled: true, api_key_set: true, api_key_masked: '****abcd' }],
          models: [{ id: 'm1', name: '通用', channel_id: 'c1', model: 'glm-5.3-flash', enabled: true, temperature: 0.3, max_tokens: 1024 }],
          default_model: 'm1',
        },
        context: { max_messages: 20, max_tokens: 6000 },
        memory: { enabled: true, max_inject_tokens: 4000 },
      } });
      if (p === '/v1/napcat/status') return route.fulfill({ json: { installed: true, running: true, mode: 'nonebot', onebot_connected: true } });
      if (p === '/v1/napcat/login-status') return route.fulfill({ json: { ok: true, isLogin: true, loggedIn: true, state: 'online' } });
      if (p === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (p === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      if (p === '/v1/agent/sessions') return route.fulfill({ json: { sessions: [] } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://mcp.test/admin/?tab=mcp');
    await page.waitForFunction(() => state.modelLoaded && state.permission);
    await page.waitForFunction(() => document.getElementById('mcpToolRows').textContent.includes('公开用户：已启用'));

    // MCP page wording makes the two-layer rule explicit and shows effective status.
    const mcpText = await page.locator('#mcp').innerText();
    assert.match(mcpText, /允许档位.*只是服务端上限/);
    assert.match(mcpText, /权限.*页.*勾选/);
    assert.match(mcpText, /允许档位（上限）/);
    const searchRow = page.locator('#mcpToolRows tr', { hasText: 'duckduckgo__search' });
    const fetchRow = page.locator('#mcpToolRows tr', { hasText: 'duckduckgo__fetch_content' });
    assert.match(await searchRow.innerText(), /公开用户：已启用/);
    assert.match(await fetchRow.innerText(), /公开用户：未启用/);
    checks.push('MCP 页标明允许档位只是上限，并显示每个工具对公开用户的实际生效状态');

    // Permission page explains the intersection rule and controls the whitelist.
    await page.evaluate(() => activateTab('permission'));
    await page.locator('[data-permission-view="public"]').click();
    assert.match(await page.locator('#permissionPublicPane').innerText(), /MCP 工具需要同时在「MCP」页允许公开档位/);
    assert.equal(await page.locator('[data-public-tool="duckduckgo__search"]').isChecked(), true);
    assert.equal(await page.locator('[data-public-tool="duckduckgo__fetch_content"]').isChecked(), false);
    await page.locator('[data-public-tool="duckduckgo__fetch_content"]').check();
    await page.locator('#savePermission').click();
    await page.waitForFunction(() => document.getElementById('permissionMsg').textContent.includes('已保存'));
    assert.deepEqual(savedConfig.permission.base_tools, [
      'get_weather', 'get_time', 'duckduckgo__search', 'duckduckgo__fetch_content',
    ]);
    checks.push('权限页的 Public 工具是公开用户最终白名单，勾选并保存后写入 base_tools');

    // Saving refreshes the MCP view so both pages agree immediately.
    await page.evaluate(() => activateTab('mcp'));
    assert.match(await fetchRow.innerText(), /公开用户：已启用/);
    checks.push('保存权限后 MCP 页的公开用户实际状态立即同步为已启用');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'mcp-permission-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
