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

    // A tiny in-memory backend so a reload proves the server kept the change.
    const server = {
      llm: {
        channels: [{ id: 'c1', name: '本地', provider: 'openai', base_url: 'http://127.0.0.1:7864/v1', enabled: true }],
        models: [{ id: 'm1', name: '通用', channel_id: 'c1', model: 'glm-5.3-flash', enabled: true, temperature: 0.3, max_tokens: 1024 }],
        default_model: 'm1',
      },
      context: { max_messages: 20, max_tokens: 6000 },
      memory: { enabled: true, max_inject_tokens: 4000 },
    };
    let failWrites = false;
    let writes = 0;
    await page.route('http://auto.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (url.pathname === '/v1/agent/config') {
        if (request.method() === 'PUT') {
          writes += 1;
          if (failWrites) return route.fulfill({ status: 400, json: { error: '模拟保存失败' } });
          const body = request.postDataJSON();
          if (body.llm) Object.assign(server.llm, body.llm);
          if (body.context) Object.assign(server.context, body.context);
          if (body.memory) Object.assign(server.memory, body.memory);
        }
        return route.fulfill({ json: JSON.parse(JSON.stringify(server)) });
      }
      if (url.pathname === '/health') return route.fulfill({ json: { uptime_s: 1, tools: 0, agent_heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/agent/status') return route.fulfill({ json: { health: {}, mcp: { tools: [] }, heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/config') return route.fulfill({ json: { permission: {}, scheduled_tasks: [], mcp_servers: [] } });
      if (url.pathname === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (url.pathname === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      if (url.pathname === '/v1/tools') return route.fulfill({ json: { tools: [] } });
      if (url.pathname === '/v1/napcat/status') return route.fulfill({ json: { installed: true, running: false, mode: 'nonebot' } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://auto.test/admin/?tab=model');
    await page.waitForFunction(() => state.modelLoaded);
    assert.match(await page.locator('#modelSaveState').innerText(), /已保存并生效/);
    assert.equal(await page.locator('#saveModel').isDisabled(), true);
    checks.push('初始状态显示已保存，未修改时不请求保存');

    // Typing must stay local: no PUT and no form re-render while editing.
    await page.locator('#model-name-m1').fill('改过名字');
    await page.waitForTimeout(1200);
    assert.equal(writes, 0, 'typing must not trigger a PUT');
    assert.match(await page.locator('#modelSaveState').innerText(), /未保存/);
    assert.equal(await page.locator('#saveModel').isEnabled(), true);
    assert.equal(server.llm.models[0].name, '通用', 'running config must not change before save');
    checks.push('输入过程中不再自动写服务器，只标记未保存');

    // Reload restores the local draft without applying it to the running agent.
    await page.waitForTimeout(400);
    await page.reload();
    await page.waitForFunction(() => state.modelLoaded);
    assert.equal(await page.locator('#model-name-m1').inputValue(), '改过名字');
    assert.match(await page.locator('#modelMsg').innerText(), /恢复上次未保存/);
    assert.equal(server.llm.models[0].name, '通用');
    assert.equal(await page.locator('#saveModel').isEnabled(), true);
    checks.push('刷新后恢复本地草稿，仍未写入运行中的配置');

    // Manual save applies and persists.
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => !state.modelSaving && !dirtyState.model);
    assert.equal(writes, 1);
    assert.equal(server.llm.models[0].name, '改过名字');
    await page.reload();
    await page.waitForFunction(() => state.modelLoaded);
    assert.equal(await page.locator('#model-name-m1').inputValue(), '改过名字');
    assert.equal(await page.locator('#modelMsg').innerText(), '');
    checks.push('点击「立即保存」才写入服务器，保存后草稿被清理');

    // Context settings also require an explicit save.
    await page.locator('[data-model-view="context"]').click();
    await page.locator('#ctxMaxMessages').fill('32');
    await page.waitForTimeout(1200);
    assert.equal(server.context.max_messages, 20);
    assert.match(await page.locator('#contextSaveState').innerText(), /未保存/);
    await page.locator('#saveContext').click();
    await page.waitForFunction(() => !dirtyState.context);
    assert.equal(server.context.max_messages, 32);
    checks.push('对话参数同样改为手动保存，修改不再立即影响机器人');

    // A failing save keeps the draft and reports the error instead of losing it.
    failWrites = true;
    await page.locator('[data-model-view="models"]').click();
    await page.locator('#model-name-m1').fill('失败时保留');
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => document.getElementById('modelSaveState').textContent.includes('保存失败'), null, { timeout: 5000 });
    assert.equal(await page.locator('#model-name-m1').inputValue(), '失败时保留');
    failWrites = false;
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => !state.modelSaving && !dirtyState.model);
    assert.equal(server.llm.models[0].name, '失败时保留');
    checks.push('保存失败保留输入并提示，手动重试可成功');

    await page.screenshot({ path: path.join(__dirname, 'autosave-model-after.png'), fullPage: true });
    await fs.writeFile(path.join(__dirname, 'autosave-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
