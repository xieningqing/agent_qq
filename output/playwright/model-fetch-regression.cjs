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

    const server = {
      llm: {
        channels: [{ id: 'c1', name: '本地', provider: 'openai', base_url: 'http://127.0.0.1:7864/v1', enabled: true, api_key_set: true, api_key_masked: '****abcd' }],
        models: [{ id: 'm1', name: '新模型', channel_id: 'c1', model: '', enabled: true, temperature: 0.3, max_tokens: 1024 }],
        default_model: 'm1',
      },
      context: { max_messages: 20, max_tokens: 6000 },
      memory: { enabled: true, max_inject_tokens: 4000 },
    };
    let probeBody = null;
    let probeFails = false;

    await page.route('http://fetch.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (url.pathname === '/v1/agent/config/models') {
        probeBody = request.postDataJSON();
        if (probeFails) return route.fulfill({ json: { ok: false, error: 'API 密钥无效或没有权限（HTTP 401）' } });
        return route.fulfill({ json: { ok: true, models: ['glm-5.3-flash', 'deepseek-v4', 'qwen3-coder'], count: 3 } });
      }
      if (url.pathname === '/v1/agent/config') {
        if (request.method() === 'PUT') {
          const body = request.postDataJSON();
          if (body.llm?.models) server.llm.models = body.llm.models;
          if (body.llm?.default_model) server.llm.default_model = body.llm.default_model;
        }
        return route.fulfill({ json: JSON.parse(JSON.stringify(server)) });
      }
      if (url.pathname === '/v1/config') return route.fulfill({ json: { permission: {}, scheduled_tasks: [], mcp_servers: [] } });
      if (url.pathname === '/health') return route.fulfill({ json: { uptime_s: 1, tools: 0, agent_heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/agent/status') return route.fulfill({ json: { health: {}, mcp: { tools: [] }, heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/tools') return route.fulfill({ json: { tools: [] } });
      if (url.pathname === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (url.pathname === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://fetch.test/admin/?tab=model');
    await page.waitForFunction(() => state.modelLoaded);

    await page.locator('[data-model-action="fetch"]').click();
    await page.locator('#modelPickerDialog').waitFor();
    assert.deepEqual(probeBody.channel, {
      id: 'c1', name: '本地', provider: 'openai', base_url: 'http://127.0.0.1:7864/v1', enabled: true,
    });
    assert.equal(Object.hasOwn(probeBody.channel, 'api_key'), false, 'saved key must not be sent back to the browser');
    assert.match(await page.locator('#modelPickerHint').innerText(), /来自渠道「本地」，共 3 个模型/);
    assert.equal(await page.locator('.modelPickerItem').count(), 3);
    checks.push('点击“拉取模型”后按渠道拉取列表，且不会回传已保存密钥');

    await page.locator('#modelPickerSearch').fill('deep');
    assert.equal(await page.locator('.modelPickerItem').count(), 1);
    await page.locator('.modelPickerItem').first().click();
    assert.equal(await page.locator('#model-id-m1').inputValue(), 'deepseek-v4');
    assert.equal(await page.locator('#model-name-m1').inputValue(), 'deepseek-v4');
    assert.match(await page.locator('#modelSaveState').innerText(), /未保存/);
    assert.equal(server.llm.models[0].model, '', 'picking a model must not apply before save');
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => !state.modelSaving && !dirtyState.model);
    assert.equal(server.llm.models[0].model, 'deepseek-v4');
    checks.push('弹窗支持搜索，选中模型后回填，点击保存后写入服务器');

    probeFails = true;
    await page.locator('[data-model-action="fetch"]').click();
    await page.waitForFunction(() => document.getElementById('modelMsg').textContent.includes('拉取模型失败'));
    assert.match(await page.locator('#modelMsg').innerText(), /API 密钥无效或没有权限/);
    assert.equal(await page.locator('[data-model-action="fetch"]').isDisabled(), false);
    assert.equal(await page.locator('[data-model-action="fetch"]').innerText(), '拉取模型');
    checks.push('拉取失败时显示原因，并恢复“拉取模型”按钮');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'model-fetch-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
