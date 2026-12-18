const { chromium } = require('D:/soft/nvm/node_global/node_modules/playwright');
const fs = require('node:fs/promises');
const path = require('node:path');

const projectRoot = path.resolve(__dirname, '../..');
const initialConfig = {
  llm: {
    channels: [{ id: 'local', name: '本地服务', provider: 'openai', base_url: 'http://example.invalid:7864/v1', enabled: true, api_key_set: true }],
    models: [
      { id: 'first', name: '日常对话', channel_id: 'local', model: 'local-chat', temperature: 0.3, max_tokens: 100000, enabled: true },
      { id: 'second', name: '代码助手', channel_id: 'local', model: 'local-code', temperature: 0.3, max_tokens: 2048, enabled: true },
    ],
    default_model: 'first',
  },
  memory: { enabled: true, max_inject_tokens: 4000 },
  context: { max_messages: 20, max_tokens: 6000 },
};

async function main() {
  const browser = await chromium.launch({ headless: true });
  const results = { mode: 'Current frontend with isolated mock APIs; no deployment changes', findings: [], layouts: [] };
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(5000);
    const errors = [];
    const writes = [];
    let testOk = true;
    let systemFails = false;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://review.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.join(projectRoot, 'gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (request.method() !== 'GET') writes.push({ path: url.pathname, method: request.method() });
      let data = {};
      switch (url.pathname) {
        case '/v1/agent/config': data = initialConfig; break;
        case '/v1/agent/config/test-llm': data = testOk ? { ok: true, reply: 'pong' } : { ok: false, error: 'All connection attempts failed' }; break;
        case '/v1/config': data = { permission: {}, scheduled_tasks: [], mcp_servers: [] }; break;
        case '/health': data = { uptime_s: 1, tools: 0, agent_heartbeat: { status: 'healthy' } }; break;
        case '/v1/agent/status': data = { running: true, heartbeat: { status: 'healthy' }, health: {}, mcp: { tools: [] } }; break;
        case '/v1/agent/sessions': data = { sessions: [] }; break;
        case '/v1/plugins': data = { plugins: [] }; break;
        case '/v1/tools': data = { tools: [] }; break;
        case '/v1/napcat/status': data = { installed: true, running: false, mode: 'nonebot' }; break;
        case '/v1/napcat/login-status': data = { ok: true, isLogin: false }; break;
        case '/v1/agent/memory': data = { entries: [{ id: 'example', user_id: '10000', target: 'user', content: '示例记忆', write_origin: 'user' }], total: 1, page: 1, total_pages: 1 }; break;
        case '/v1/system/status':
          if (systemFails) return route.fulfill({ status: 503, json: { error: 'Service unavailable' } });
          data = { gateway: { reachable: true, uptime_s: 1 }, agent: { reachable: true }, nonebot: { configured: true, reachable: true, connected: true }, napcat: { onebot_connected: true }, docker: { available: true, controls: false, containers: [] } };
          break;
      }
      return route.fulfill({ json: data });
    });
    await page.goto('http://review.test/admin/?tab=model');
    await page.locator('[data-model-field="model"]').first().waitFor();
    results.initialPageErrors = [...errors];

    await page.locator('[data-channel-action="remove"]').click();
    await page.waitForFunction(() => document.getElementById('channelMsg').textContent.includes('至少保留'));
    results.findings.push({ id: 'channel-error-handler', errors: [...errors], message: await page.locator('#channelMsg').innerText() });

    await page.locator('[data-model-action="toggle"][data-model-index="1"]').click();
    await page.locator('[data-model-action="default"][data-model-index="1"]').click();
    results.findings.push({ id: 'default-draft-mismatch', heading: await page.locator('#modelCount').innerText(), defaultCard: await page.locator('.activeModel .cardTitle').innerText(), configWrites: writes.filter(item => item.method === 'PUT').length });
    const testButton = page.locator('[data-model-action="test"][data-model-index="1"]');
    await testButton.click();
    await page.waitForFunction(() => document.querySelector('[data-model-result="1"]').textContent.includes('连接正常'));
    await page.locator('[data-channel-field="base_url"]').fill('http://changed.invalid:7864/v1');
    results.findings.push({ id: 'stale-test-success', resultAfterAddressChange: await page.locator('[data-model-result="1"]').innerText() });
    testOk = false;
    await testButton.click();
    await page.waitForFunction(() => document.querySelector('[data-model-result="1"]').textContent.includes('All connection'));
    results.findings.push({ id: 'unactionable-network-error', message: await page.locator('[data-model-result="1"]').innerText() });

    results.findings.push({ id: 'model-channel-and-labels', channelPickers: await page.locator('[data-model-field="channel_id"]').count(), channelNameAccessibleInputs: await page.getByRole('textbox', { name: '渠道名称', exact: true }).count(), modelNameAccessibleInputs: await page.getByRole('textbox', { name: '模型名称', exact: true }).count() });
    results.findings.push({ id: 'token-slider-inconsistent', number: await page.locator('[data-model-field="max_tokens"]').first().inputValue(), slider: await page.locator('[data-model-range="max_tokens"]').first().inputValue(), sliderMaximum: await page.locator('[data-model-range="max_tokens"]').first().getAttribute('max') });

    for (const width of [1440, 1024, 768, 375]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => window.scrollTo(0, 0));
      results.layouts.push(await page.evaluate(() => {
        const firstTest = document.querySelector('[data-model-action="test"]');
        const save = document.getElementById('saveModel');
        return { width: innerWidth, contentWidth: document.documentElement.scrollWidth, pageHeight: document.documentElement.scrollHeight, firstTestY: Math.round(firstTest.getBoundingClientRect().y), saveY: Math.round(save.getBoundingClientRect().y), savePosition: getComputedStyle(save).position };
      }));
      if (width === 1440 || width === 375) await page.screenshot({ path: path.join(__dirname, `usability-model-${width}.png`), fullPage: true });
    }

    await page.locator('nav [data-tab="permission"]').click();
    await page.locator('#permissionSearch').fill('12345');
    results.findings.push({ id: 'search-causes-unsaved-state', state: await page.evaluate(() => ({ dirty: dirtyState.permission, actualPermissionDirty: state.permissionDirty })), saveText: await page.locator('#savePermission').innerText() });

    await page.locator('nav [data-tab="memory"]').click();
    await page.locator('#memoryRows button').waitFor();
    await page.locator('#memoryRows button').click();
    await page.waitForFunction(() => document.getElementById('memoryMsg').textContent.includes('已删除'));
    results.findings.push({ id: 'memory-delete-without-confirmation', deleteRequests: writes.filter(item => item.method === 'DELETE').length, openConfirmDialogs: await page.locator('#confirmDialog[open]').count() });

    await page.locator('nav [data-tab="system"]').click();
    await page.locator('#systemHealth .panel').first().waitFor();
    systemFails = true;
    await page.locator('#refreshSystem').click();
    await page.waitForFunction(() => document.getElementById('systemMsg').textContent.includes('Service unavailable'));
    results.findings.push({ id: 'stale-health-after-refresh-failure', healthyBadges: await page.locator('#systemHealth .tag.ok').count(), error: await page.locator('#systemMsg').innerText() });
    results.allPageErrors = errors;
    await fs.writeFile(path.join(__dirname, 'frontend-usability-evidence.json'), JSON.stringify(results, null, 2) + '\n');
    console.log(JSON.stringify(results, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
