const { chromium } = require('D:/soft/nvm/node_global/node_modules/playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

async function main() {
  const browser = await chromium.launch({ headless: true });
  const checks = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://ia.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      const p = url.pathname;
      let data = {};
      if (p === '/v1/agent/config') data = {
        llm: {
          channels: [{ id: 'c1', name: '本地', base_url: 'http://127.0.0.1:7864/v1', enabled: true, api_key_set: true, api_key_masked: '****abcd' }],
          models: [{ id: 'm1', name: '通用', channel_id: 'c1', model: 'glm-5.3-flash', enabled: true, temperature: 0.3, max_tokens: 1024 }],
          default_model: 'm1',
        },
        context: { max_messages: 20, max_tokens: 6000 },
        memory: { enabled: true, max_inject_tokens: 4000 },
      };
      else if (p === '/v1/config') data = { permission: { owner_qq: ['10001'], whitelist: [], base_tools: ['get_weather'], disabled_tools: [], group_policy: {}, user_policy: {} }, scheduled_tasks: [], mcp_servers: [] };
      else if (p === '/health') data = { uptime_s: 1, tools: 2, registry_version: 'abc', onebot_connected: true, agent_heartbeat: { status: 'healthy' } };
      else if (p === '/v1/agent/status') data = { health: { model: 'glm-5.3-flash', llm_models: 1, llm_channels: 1, llm_configured: true, sessions: 1, mcp_tools: 0 }, mcp: { tools: [] }, heartbeat: { status: 'healthy', running: true } };
      else if (p === '/v1/tools') data = { tools: [{ name: 'get_weather', description: '查天气', source: 'builtin', tiers: ['owner'], available: true, parameters: {} }] };
      else if (p === '/v1/plugins') data = { plugins: [{ name: 'hello', version: '0.1.0', description: '示例', enabled: true, loaded: true, tools: ['echo'] }] };
      else if (p === '/v1/skills') data = { skills: [] };
      else if (p === '/v1/agent/sessions') data = { sessions: [] };
      else if (p === '/v1/agent/secrets') data = { storage: 'sqlite-aes-256-gcm', database: 'secrets.db', master_key_source: 'file', channels: [{ id: 'c1', name: '本地', api_key_set: true, api_key_masked: '****abcd' }] };
      else if (p === '/v1/system/status') data = { gateway: { reachable: true, uptime_s: 1 }, agent: { reachable: true }, nonebot: { configured: true, reachable: true, connected: true }, napcat: { onebot_connected: true, login: { nickname: 'bot', user_id: '1' } }, docker: { available: true, controls: false, containers: [] } };
      else if (p === '/v1/napcat/status') data = { installed: true, running: true, mode: 'nonebot', onebot_connected: true, login: { nickname: 'bot', user_id: '1' } };
      else if (p === '/v1/napcat/login-status') data = { ok: true, isLogin: true };
      return route.fulfill({ json: data });
    });

    await page.goto('http://ia.test/admin/?tab=overview');
    await page.waitForTimeout(800);
    const tabs = await page.evaluate(() => [...document.querySelectorAll('nav button[data-tab]')].map(b => b.dataset.tab));
    assert.deepEqual(tabs, [
      'overview', 'debug', 'logs', 'bot', 'roles', 'model', 'routing', 'usage',
      'tools', 'skills', 'mcp', 'permission', 'memory', 'tasks', 'monitors', 'sessions', 'system',
    ]);
    assert.deepEqual(await page.locator('.navGroup').allTextContents(),
      ['工作台', 'QQ 与机器人', 'AI 服务', '扩展能力', '用户与任务', '系统']);
    checks.push('六组导航覆盖 17 个管理页面');

    // Overview: QQ card action buttons should stay on one row, not wrap per character.
    const buttons = page.locator('#accountStatusContainer .accountActions .act');
    const heights = await buttons.evaluateAll(list => list.map(el => el.getBoundingClientRect().height));
    assert.ok(heights.every(h => h <= 48), 'QQ action buttons should not be squeezed into vertical text: ' + heights.join(','));
    checks.push('总览 QQ 接入卡片按钮横向排列，不再被挤成竖排');

    // Permission page now has a page heading.
    await page.evaluate(() => activateTab('permission'));
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#permission h2').innerText(), '权限');
    checks.push('权限页补齐页面标题与说明');

    // Plugins page: plugin manager first, tool inventory collapsed by default.
    await page.evaluate(() => activateTab('tools'));
    await page.waitForTimeout(300);
    assert.equal(await page.locator('#tools h2').innerText(), '插件');
    assert.equal(await page.locator('details.toolInventory').evaluate(el => el.open), false);
    assert.equal(await page.locator('#toolInventoryCount').innerText(), '1');
    checks.push('插件页聚焦插件管理，只读工具清单默认折叠');

    // Legacy ?tab=secrets lands on AI config → channels, with storage panel visible.
    await page.goto('http://ia.test/admin/?tab=secrets');
    await page.waitForTimeout(700);
    assert.equal(await page.locator('#model').evaluate(el => el.classList.contains('active')), true);
    assert.equal(await page.locator('#channelsPane').isVisible(), true);
    assert.equal(await page.locator('#vaultPanel').isVisible(), true);
    assert.match(await page.locator('#secretStorageInfo').innerText(), /sqlite-aes-256-gcm/);
    checks.push('旧 API 密钥链接自动打开 AI 配置的服务渠道与密钥存储');

    // API key field: saved key is never echoed; "显示" only reveals a new draft.
    const keyInput = page.locator('#channel-key-c1');
    const showKey = page.locator('[data-channel-action="toggle-key"]');
    assert.match(await keyInput.getAttribute('placeholder'), /已保存（尾号 abcd）/);
    assert.equal(await showKey.isDisabled(), true);
    await keyInput.fill('sk-draft-only');
    assert.equal(await showKey.isDisabled(), false);
    await showKey.click();
    assert.equal(await keyInput.getAttribute('type'), 'text');
    assert.equal(await keyInput.inputValue(), 'sk-draft-only');
    await keyInput.fill('');
    assert.equal(await showKey.isDisabled(), true);
    assert.equal(await keyInput.getAttribute('type'), 'password');
    checks.push('已保存密钥不回显；“显示”仅作用于新输入且空输入时禁用');

    // No horizontal page overflow on any tab at 1440 and 1024.
    for (const width of [1440, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto('http://ia.test/admin/?tab=overview');
      await page.waitForTimeout(500);
      for (const tab of tabs) {
        await page.evaluate(t => activateTab(t), tab);
        await page.waitForTimeout(200);
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, `${tab} overflows at ${width}`);
      }
    }
    checks.push('1440 与 1024 宽度下所有页面无横向溢出');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'information-architecture-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
