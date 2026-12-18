const { chromium } = require('D:/soft/nvm/node_global/node_modules/playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');

const PASS = 'demo-pass-123';
let initialized = false;
const sessionName = 'agent_qq_admin';
const sessionValue = 'test-admin-session';
const sessionHeader = () => sessionName + '=' + sessionValue;

function mockData(p) {
  if (p === '/health') return { ok: true, uptime_s: 3720, tools: 6, onebot_connected: true, agent_heartbeat: { status: 'healthy', running: true } };
  if (p === '/v1/agent/status') return {
    health: { model: 'glm-5.3-flash', llm_models: 2, llm_channels: 1, llm_configured: true, sessions: 1, mcp_tools: 3 },
    mcp: { tools: [
      { name: 'read_file', server: 'filesystem', available: true, tiers: ['owner'], group_visible: true },
      { name: 'search', server: 'filesystem', available: true, tiers: ['owner'], group_visible: true },
      { name: 'fetch', server: 'browser', available: false, tiers: ['owner'], group_visible: true },
    ] },
    heartbeat: { status: 'healthy', running: true, consecutive_failures: 0 },
  };
  if (p === '/v1/system/status') return {
    ok: true,
    gateway: { reachable: true, uptime_s: 3720 },
    agent: { reachable: true },
    nonebot: { configured: true, reachable: true, connected: true },
    napcat: { onebot_connected: true, login: { nickname: '小助手', user_id: '10001' } },
    docker: { available: true, controls: false, containers: [] },
  };
  if (p === '/v1/napcat/status') return { installed: true, running: true, mode: 'nonebot', onebot_connected: true, login: { nickname: '小助手', user_id: '10001' } };
  if (p === '/v1/napcat/login-status') return { ok: true, isLogin: true, loggedIn: true, state: 'online' };
  if (p === '/v1/agent/config') return {
    llm: {
      channels: [{ id: 'local', name: '本地服务', base_url: 'http://127.0.0.1:7864/v1', enabled: true, api_key_set: true, api_key_masked: '****abcd' }],
      models: [{ id: 'chat', name: '日常对话', channel_id: 'local', model: 'glm-5.3-flash', enabled: true, temperature: 0.3, max_tokens: 4096 }],
      default_model: 'chat',
    },
    context: { max_messages: 20, max_tokens: 6000 },
    memory: { enabled: true, max_inject_tokens: 4000 },
  };
  if (p === '/v1/config') return { permission: { owner_qq: ['10001'], whitelist: [], base_tools: [], disabled_tools: [], group_policy: {}, user_policy: {} }, scheduled_tasks: [], mcp_servers: [] };
  if (p === '/v1/tools') return { tools: [] };
  if (p === '/v1/plugins') return { plugins: [] };
  if (p === '/v1/skills') return { skills: [] };
  if (p === '/v1/agent/sessions') return { sessions: [] };
  if (p === '/v1/setup/status') return {
    completed: false,
    steps: [
      { id: 'model', label: '配置 AI 模型', done: true },
      { id: 'permission', label: '检查权限与工具', done: false },
    ],
  };
  if (p === '/v1/agent/secrets') return { storage: 'encrypted', database: 'secrets.db', master_key_source: 'file', channels: [] };
  return {};
}

function gateRouter(projectRoot) {
  return async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.pathname.startsWith('/admin/')) {
      return route.fulfill({ path: path.resolve(projectRoot, url.pathname.slice(7) || 'index.html') });
    }
    const p = url.pathname;
    if (p === '/v1/admin/auth/state') {
      const authenticated = request.headers()['cookie']?.includes(sessionHeader()) || false;
      return route.fulfill({ json: { initialized, authenticated, username: authenticated ? 'owner' : undefined } });
    }
    if (p === '/v1/admin/auth/setup') {
      if (initialized) return route.fulfill({ status: 409, json: { error: '管理员账号已初始化' } });
      const body = request.postDataJSON();
      if (body.password.length < 10) return route.fulfill({ status: 400, json: { error: '密码长度需为 10～128 位' } });
      initialized = true;
      const cookie = sessionHeader();
      return route.fulfill({ status: 200, headers: { 'set-cookie': cookie + '; Path=/; HttpOnly; SameSite=Strict' }, json: { ok: true } });
    }
    if (p === '/v1/admin/auth/login') {
      const body = request.postDataJSON();
      if (body.username !== 'owner' || body.password !== PASS) {
        return route.fulfill({ status: 401, json: { error: '用户名或密码不正确' } });
      }
      const cookie = sessionHeader();
      return route.fulfill({ status: 200, headers: { 'set-cookie': cookie + '; Path=/; HttpOnly; SameSite=Strict' }, json: { ok: true } });
    }
    if (p === '/v1/admin/auth/logout') {
      return route.fulfill({ status: 200, headers: { 'set-cookie': sessionName + '=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' }, json: { ok: true } });
    }
    if (p !== '/health' && !request.headers()['cookie']?.includes(sessionHeader())) {
      return route.fulfill({ status: 401, json: { ok: false, error: 'unauthorized' } });
    }
    return route.fulfill({ json: mockData(p) });
  };
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const checks = [];
  try {
    const publicRoot = path.resolve(__dirname, '../../gateway-ts/public');
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://gate.test/**', gateRouter(publicRoot));

    // 1. First deployment: create the administrator instead of asking for a token.
    await page.goto('http://gate.test/admin/?tab=overview');
    await page.waitForSelector('#tokenGate:not([hidden])');
    assert.match(await page.locator('#tokenGateTitle').innerText(), /创建管理员账号/);
    assert.equal(await page.locator('#confirmPasswordField').isVisible(), true);
    checks.push('首次部署进入管理员创建引导，不再要求部署令牌');

    // 2. Password mismatch stays on the setup form.
    await page.locator('#adminUsername').fill('owner');
    await page.locator('#adminPassword').fill(PASS);
    await page.locator('#adminPasswordConfirm').fill('different-pass');
    await page.locator('#tokenSubmit').click();
    await page.waitForFunction(() => document.getElementById('tokenError').classList.contains('show'));
    assert.match(await page.locator('#tokenError').innerText(), /不一致/);
    assert.equal(await page.locator('#tokenGate').isVisible(), true);
    checks.push('两次密码不一致时给出明确提示');

    // 3. Create once, then enter the dashboard.
    await page.locator('#adminPasswordConfirm').fill(PASS);
    await page.locator('#tokenSubmit').click();
    await page.waitForLoadState('load');
    await page.waitForSelector('#tokenGate', { state: 'hidden' });
    await page.waitForFunction(() => document.getElementById('agInfo').textContent.includes('glm-5.3-flash'));
    assert.equal(await page.evaluate(() => localStorage.getItem('agentAdminToken')), null);
    assert.match(await page.locator('#overviewBannerTitle').innerText(), /有需要关注的项目/);
    assert.match(await page.locator('#overviewBannerSub').innerText(), /MCP 有 1 个工具不可用/);
    assert.match(await page.locator('#gwInfo').innerText(), /可用工具/);
    assert.match(await page.locator('#agInfo').innerText(), /当前模型/);
    assert.match(await page.locator('#mcpInfo').innerText(), /工具数量/);
    await page.locator('#wizardSteps [data-wizard-go="model"].done').waitFor();
    assert.equal(await page.locator('#wizardNext').getAttribute('data-wizard-go'), 'permission');
    assert.equal(await page.locator('#closeWizard').innerText(), '稍后继续');
    await page.locator('#closeWizard').click();
    assert.equal(await page.locator('#showWizard').innerText(), '继续首次配置');
    assert.equal(await page.locator('#showWizard').evaluate(el => el.classList.contains('primary')), true);
    await page.locator('#showWizard').click();
    await page.locator('#setupWizard:not([hidden])').waitFor();
    checks.push('创建管理员后自动登录，页面正常加载且浏览器不保存部署令牌');

    // Visual check artifact (signed-in overview, desktop wide).
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(__dirname, 'overview-redesign-1600.png') });
    await page.setViewportSize({ width: 1920, height: 760 });
    await page.waitForTimeout(250);
    await page.screenshot({ path: path.join(__dirname, 'overview-redesign-1920x760.png') });
    await page.setViewportSize({ width: 1600, height: 1000 });
    for (const tab of ['model', 'permission', 'system']) {
      await page.evaluate(t => activateTab(t), tab);
      await page.waitForTimeout(350);
      await page.screenshot({ path: path.join(__dirname, `redesign-${tab}-1600.png`) });
    }
    await page.evaluate(() => activateTab('overview'));

    // 4. Session persists in a new page of the same browser context.
    const freshContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const freshPage = await freshContext.newPage();
    await freshPage.route('http://gate.test/**', gateRouter(publicRoot));
    await freshPage.goto('http://gate.test/admin/?tab=overview');
    await freshPage.waitForSelector('#tokenGate:not([hidden])');
    assert.match(await freshPage.locator('#tokenGateTitle').innerText(), /登录管理台/);
    await freshPage.locator('#adminUsername').fill('owner');
    await freshPage.locator('#adminPassword').fill(PASS);
    await freshPage.locator('#tokenSubmit').click();
    await freshPage.waitForSelector('#tokenGate', { state: 'hidden' });
    checks.push('新浏览器首次打开要求账号登录');

    // 5. Header logout clears the session and reopens sign-in.
    await page.locator('#tokenChange').click();
    await page.waitForSelector('#tokenGate:not([hidden])');
    assert.match(await page.locator('#tokenGateTitle').innerText(), /登录管理台/);
    checks.push('顶栏可退出登录并重新进入登录页');

    assert.deepEqual(errors, []);
    await freshContext.close();
    await context.close();
    await fs.writeFile(path.join(__dirname, 'admin-auth-gate-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });



