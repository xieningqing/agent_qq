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
    const writes = [];
    let failSave = false;
    let failRead = false;
    let failSystem = false;
    let conflictOnce = false;
    let testDelay = 0;
    let testOk = true;
    let config = {
      llm: {
        channels: [{ id: 'local', name: '本地服务', provider: 'openai', base_url: 'http://example.invalid:7864/v1', enabled: true, api_key_set: true }],
        models: [
          { id: 'first', name: '日常对话', channel_id: 'local', model: 'local-chat', temperature: 0.3, max_tokens: 100000, enabled: true },
          { id: 'second', name: '代码助手', channel_id: 'local', model: 'local-code', temperature: 0.3, max_tokens: 2048, enabled: true },
        ], default_model: 'first',
      }, context: { max_messages: 20, max_tokens: 6000 }, memory: { enabled: true, max_inject_tokens: 4000 },
    };
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://desktop.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      if (request.method() !== 'GET') writes.push({ path: url.pathname, method: request.method(), body: request.postDataJSON() });
      let data = {};
      if (url.pathname === '/v1/agent/config') {
        if (request.method() === 'PUT') {
          await new Promise(resolve => setTimeout(resolve, 120));
          if (failSave) return route.fulfill({ status: 400, json: { error: '模拟保存失败' } });
          if (conflictOnce) {
            conflictOnce = false;
            return route.fulfill({ status: 409, json: { error: '配置已被其他操作更新' } });
          }
          config = { ...config, ...request.postDataJSON() };
          if (config.llm) config.llm.channels = config.llm.channels.map(channel => ({ ...channel, api_key_set: channel.api_key ? true : !channel.clear_key && channel.api_key_set !== false }));
        } else if (failRead) return route.fulfill({ status: 503, json: { error: '模拟读取失败' } });
        data = config;
      } else if (url.pathname === '/v1/agent/config/test-llm') {
        await new Promise(resolve => setTimeout(resolve, testDelay));
        data = testOk ? { ok: true, reply: 'pong' } : { ok: false, error: 'All connection attempts failed' };
      } else if (url.pathname === '/v1/config') data = { permission: {}, scheduled_tasks: [], mcp_servers: [] };
      else if (url.pathname === '/health') data = { uptime_s: 1, tools: 0, agent_heartbeat: { status: 'healthy' } };
      else if (url.pathname === '/v1/agent/status') data = { running: true, heartbeat: { status: 'healthy' }, health: {}, mcp: { tools: [] } };
      else if (url.pathname === '/v1/agent/sessions') data = { sessions: [] };
      else if (url.pathname === '/v1/plugins') data = { plugins: [] };
      else if (url.pathname === '/v1/skills') data = { skills: [] };
      else if (url.pathname === '/v1/tools') data = { tools: [] };
      else if (url.pathname === '/v1/napcat/status') data = { installed: true, running: false, mode: 'nonebot' };
      else if (url.pathname === '/v1/napcat/login-status') data = { ok: true, isLogin: false };
      else if (url.pathname === '/v1/agent/memory') data = { entries: [{ id: 'example', user_id: '10000', content: '示例记忆' }], total: 1, page: 1, total_pages: 1 };
      else if (url.pathname === '/v1/system/status') {
        if (failSystem) return route.fulfill({ status: 503, json: { error: '模拟刷新失败' } });
        data = { gateway: { reachable: true, uptime_s: 1 }, agent: { reachable: true }, nonebot: { configured: true, reachable: true, connected: true }, napcat: { onebot_connected: true }, docker: { available: false, containers: [] } };
      }
      return route.fulfill({ json: data });
    });
    const channelView = () => page.locator('[data-model-view="channels"]').click();
    const modelView = () => page.locator('[data-model-view="models"]').click();
    const model = field => page.locator('[data-model-index="0"][data-model-field="' + field + '"]');
    const test = async () => {
      const card = page.locator('#modelList > .modelCard').first();
      if (await card.evaluate(element => element.classList.contains('collapsed'))) await card.locator('.cardToggle').click();
      await card.locator('[data-model-action="test"]').click();
    };
    const expandChannel = async index => {
      const card = page.locator('#channelList > .modelCard').nth(index);
      if (await card.evaluate(element => element.classList.contains('collapsed'))) await card.locator('.cardToggle').click();
    };
    const putCount = () => writes.filter(item => item.method === 'PUT' && item.path === '/v1/agent/config').length;
    await page.goto('http://desktop.test/admin/?tab=model');
    await page.waitForFunction(() => state.modelLoaded);
    assert.equal(await page.locator('#saveModel').isDisabled(), true);
    assert.equal(await page.locator('#channelList .modelCard .modelCard').count(), 0);
    assert.equal(await page.locator('#modelList > .modelCard').count(), 2);
    assert.equal(await page.locator('#modelList details[open]').count(), 0);
    assert.equal(await page.getByRole('textbox', { name: 'API 模型 ID', exact: true }).count(), 1);
    checks.push('独立模型列表、渠道视图、默认收起高级参数、表单标签与只读初始保存状态');
    await page.screenshot({ path: path.join(__dirname, 'desktop-models-after.png'), fullPage: true });

    await channelView();
    await page.locator('[data-channel-action="remove"]').click();
    assert.match(await page.locator('#channelMsg').innerText(), /至少保留/);
    assert.deepEqual(errors, []);
    checks.push('唯一渠道删除提示不会触发 JavaScript 异常');
    await page.locator('#addChannel').click();
    const channelName = page.locator('[data-channel-index="1"][data-channel-field="name"]');
    const channelUrl = page.locator('[data-channel-index="1"][data-channel-field="base_url"]');
    await channelName.fill('备用服务');
    await channelUrl.fill('https://backup.example.invalid/v1');
    assert.equal(await page.locator('#channelList > .modelCard').nth(1).locator('.cardTitle strong').innerText(), '备用服务');
    await page.locator('[data-channel-index="1"][data-channel-field="api_key"]').fill('test-only-placeholder');
    const newChannelId = await page.evaluate(() => state.channels[1].id);
    await modelView();
    await model('channel_id').selectOption(newChannelId);
    await model('name').fill('新的日常对话');
    await channelView();
    await expandChannel(0);
    await modelView();
    assert.equal(await model('name').inputValue(), '新的日常对话');
    assert.equal(await model('channel_id').inputValue(), newChannelId);
    checks.push('新增渠道、模型切换渠道、切换视图与折叠时保留草稿');

    await test();
    await page.waitForFunction(() => document.querySelector('[data-model-result="0"]').textContent.includes('测试成功'));
    await channelView();
    await channelUrl.fill('https://changed.example.invalid/v1');
    await modelView();
    assert.equal(await page.locator('[data-model-result="0"]').isVisible(), false);
    testDelay = 250;
    const pending = page.waitForRequest(request => request.url().endsWith('/test-llm'));
    await test();
    await pending;
    await model('model').fill('new-model-id');
    await page.waitForFunction(() => document.querySelector('[data-model-action="test"][data-model-index="0"]').disabled === false);
    assert.equal(await page.locator('[data-model-result="0"]').isVisible(), false);
    checks.push('修改连接字段立即清除旧结果；测试中改配置不会被迟到结果覆盖');
    testDelay = 0;
    testOk = false;
    await test();
    await page.waitForFunction(() => document.querySelector('[data-model-result="0"]').textContent.includes('WSL/Docker'));
    checks.push('连接失败提供 WSL/Docker、地址与端口的具体检查提示');

    await page.locator('[data-model-action="toggle"][data-model-index="1"]').click();
    await page.locator('[data-model-action="default"][data-model-index="1"]').click();
    assert.match(await page.locator('#modelCount').innerText(), /待保存默认：代码助手/);
    assert.match(await page.locator('.activeModel .cardTitle').innerText(), /待保存默认/);
    assert.equal(putCount(), 0);
    checks.push('默认模型草稿标识与摘要一致，未保存前不写入服务器');
    await page.locator('#modelList > .modelCard').first().locator('summary').click();
    assert.equal(await page.locator('[data-model-range="max_tokens"]').count(), 0);
    await page.locator('[data-model-preset="max_tokens"][data-model-index="0"][data-value="4096"]').click();
    assert.equal(await model('max_tokens').inputValue(), '4096');
    checks.push('高 token 上限用精确数值和常用档位设置，不再显示误导性滑杆');

    failSave = true;
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => document.getElementById('modelMsg').textContent.includes('填写内容已保留'));
    assert.equal(await model('name').inputValue(), '新的日常对话');
    assert.equal(await page.locator('#saveModel').isEnabled(), true);
    failSave = false;
    const saving = page.waitForRequest(request => request.method() === 'PUT');
    await page.locator('#saveModel').click();
    await saving;
    assert.equal(await page.locator('#saveModel').isDisabled(), true);
    assert.equal(await model('name').isDisabled(), true);
    await page.waitForFunction(() => !state.modelSaving && !dirtyState.model);
    assert.equal(config.llm.models[0].channel_id, newChannelId);
    assert.equal(config.llm.default_model, 'second');
    assert.equal(await page.locator('#saveModel').isDisabled(), true);
    checks.push('保存失败保留输入；保存期间阻止重复提交和编辑；保存成功后默认及渠道生效');

    await model('name').fill('不应保存');
    await page.locator('#discardModel').click();
    await page.locator('#confirmCancel').click();
    assert.equal(await model('name').inputValue(), '不应保存');
    await page.locator('#discardModel').click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => !dirtyState.model);
    assert.equal(await model('name').inputValue(), '新的日常对话');
    checks.push('放弃修改需确认；取消保留草稿，确认恢复服务端配置');

    await model('model').fill('');
    const beforeInvalid = putCount();
    await page.locator('#saveModel').click();
    assert.equal(putCount(), beforeInvalid);
    assert.match(await page.locator('#modelMsg').innerText(), /API 模型 ID/);
    await model('model').fill('new-model-id');
    await page.locator('[data-model-view="context"]').click();
    assert.equal(await page.locator('#context').isVisible(), true);
    assert.equal(await page.locator('#saveModel').isVisible(), false);
    await page.locator('#ctxMaxMessages').fill('24');
    await page.locator('h2').filter({ hasText: /^AI 配置$/ }).click();
    const contextSave = page.waitForRequest(request => request.method() === 'PUT');
    await page.keyboard.press('Control+s');
    const contextRequest = await contextSave;
    assert.equal(contextRequest.postDataJSON().context.max_messages, 24);
    assert.equal(Object.hasOwn(contextRequest.postDataJSON(), 'llm'), false);
    await page.waitForFunction(() => !dirtyState.context);
    assert.equal(await page.evaluate(() => dirtyState.model), true);
    await modelView();
    assert.equal(await model('model').inputValue(), 'new-model-id');
    checks.push('空模型 ID 本地校验；对话配置独立保存，快捷键不会误保存模型草稿');

    await page.locator('nav [data-tab="permission"]').click();
    await page.locator('#permissionSearch').fill('123');
    assert.equal(await page.evaluate(() => dirtyState.permission), false);
    checks.push('权限搜索不再产生未保存配置提示');
    conflictOnce = true;
    await page.locator('nav [data-tab="model"]').click();
    const concurrentCard = page.locator('#modelList > .modelCard').first();
    if (await concurrentCard.evaluate(element => element.classList.contains('collapsed'))) {
      await concurrentCard.locator('.cardToggle').click();
    }
    await page.locator('[data-model-index="0"][data-model-field="name"]').fill('并发修改测试');
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => document.getElementById('modelMsg').textContent.includes('其他页面'));
    assert.match(await page.locator('#modelMsg').innerText(), /输入仍保留/);
    assert.equal(await page.locator('[data-model-index="0"][data-model-field="name"]').inputValue(), '并发修改测试');
    await page.evaluate(() => loadModelConfig('model'));
    await page.waitForFunction(() => document.querySelector('[data-model-index="0"][data-model-field="name"]')?.value !== '并发修改测试');
    checks.push('并发保存冲突不静默覆盖，输入保留并可重新读取');
    await page.locator('nav [data-tab="memory"]').click();
    await page.locator('#memoryRows button').click();
    assert.equal(writes.filter(item => item.method === 'DELETE').length, 0);
    await page.locator('#confirmCancel').click();
    checks.push('记忆删除必须确认，取消不会请求删除');
    let delayedMemory;
    await page.route('**/v1/agent/memory?*', route => {
      const params = new URL(route.request().url()).searchParams;
      const user = params.get('user_id');
      if (user === '111') {
        delayedMemory = route;
        return;
      }
      if (user === '333') return route.fulfill({ status: 503, json: { error: '模拟读取失败' } });
      return route.fulfill({ json: {
        entries: [{ user_id: user || '10000', id: 'example', content: '示例记忆' }],
        page: Number(params.get('page')), total: 21, total_pages: 2,
      } });
    });
    const queryMemory = async user => {
      await page.fill('#memoryUser', user);
      await page.press('#memoryUser', 'Enter');
    };
    const slowQuery = page.waitForRequest(request => request.url().includes('user_id=111'));
    await queryMemory('111');
    await slowQuery;
    await queryMemory('222');
    await page.getByText('222', { exact: true }).waitFor();
    await delayedMemory.fulfill({ json: { entries: [], page: 1, total_pages: 1 } });
    await page.fill('#memoryUser', '444');
    await page.click('#memoryNext');
    await page.getByText(/QQ 222 · 第 2 \/ 2 页/).waitFor();
    checks.push('迟到的记忆查询和未提交的输入不会改变翻页范围');
    await queryMemory('333');
    await page.waitForSelector('#memoryMsg.err.show');
    assert.equal(await page.locator('#memoryRows button').count(), 0);
    await page.click('#resetMemory');
    await page.waitForSelector('#memoryRows button');
    assert.equal(await page.locator('#memoryMsg.show').count(), 0);
    await page.route('**/v1/agent/memory/10000/example', route => route.fulfill({ json: { ok: false } }));
    await page.click('#memoryRows button');
    await page.click('#confirmOk');
    await page.waitForSelector('#memoryMsg.err.show');
    assert.match(await page.innerText('#memoryMsg'), /未删除/);
    checks.push('失败时清除旧记录，重置可恢复，删除未生效时明确提示');

    await page.route('**/v1/agent/sessions', route => route.fulfill({ json: { sessions: [
      { key: 'dm:111', surface: 'private', messages: 2, last_active: 100 },
      { key: 'group:222', surface: 'group', messages: 3, last_active: 200 },
    ] } }));
    let delayedSession;
    await page.route('**/v1/agent/sessions/*', route => {
      if (route.request().url().endsWith('222')) {
        delayedSession = route;
        return;
      }
      return route.fulfill({ json: { messages: [{ role: 'user', content: '当前私聊' }] } });
    });
    await page.click('nav [data-tab="sessions"]');
    await page.waitForSelector('#sessionRows button');
    assert.match(await page.locator('#sessionRows tr').first().innerText(), /group:222/);
    const slowSession = page.waitForRequest(request => request.url().endsWith('222'));
    await page.locator('#sessionRows button').first().click();
    await slowSession;
    await page.click('#sessionDialogClose');
    await page.fill('#sessionSearch', '111');
    await page.click('#sessionRows button');
    await page.getByText('当前私聊', { exact: true }).waitFor();
    await delayedSession.fulfill({ json: { messages: [{ role: 'user', content: '之前的群聊' }] } });
    await page.waitForLoadState('networkidle');
    assert.match(await page.innerText('#sessionDialogBody'), /当前私聊/);
    await page.click('#sessionDialogClose');
    checks.push('会话按最近活跃排序，筛选切换后旧响应不会串到新窗口');
    await page.locator('nav [data-tab="system"]').click();
    await page.locator('#systemHealth .tag.ok').first().waitFor();
    failSystem = true;
    await page.locator('#refreshSystem').click();
    await page.waitForFunction(() => document.getElementById('systemMsg').textContent.includes('上次读取'));
    assert.equal(await page.locator('#systemHealth .tag.ok').count(), 0);
    checks.push('系统刷新失败会把旧正常状态标记为待确认');

    await page.locator('nav [data-tab="model"]').click();
    await channelView();
    await page.screenshot({ path: path.join(__dirname, 'desktop-channels-after.png'), fullPage: true });
    failRead = true;
    await page.goto('http://desktop.test/admin/?tab=model');
    await page.locator('#retryModel').waitFor();
    assert.equal(await page.locator('#addModel').isDisabled(), true);
    failRead = false;
    await page.locator('#retryModel').click();
    await page.waitForFunction(() => state.modelLoaded);
    checks.push('首次读取失败不能编辑空配置，并可直接重试');

    await channelView();
    await page.locator('[data-channel-action="remove"][data-channel-index="0"]').click();
    assert.match(await page.locator('#channelMsg').innerText(), /模型配置.*更换/);
    assert.equal(await page.locator('#confirmDialog[open]').count(), 0);
    await modelView();
    await page.locator('[data-model-index="1"][data-model-field="channel_id"]').selectOption(newChannelId);
    await channelView();
    await page.locator('[data-channel-action="remove"][data-channel-index="0"]').click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => state.channels.length === 1);
    assert.equal(await page.locator('[data-channel-field="name"]').inputValue(), '备用服务');
    checks.push('被引用渠道给出具体迁移入口，迁移完成后可确认删除且保留其他模型');

    await expandChannel(0);
    await page.locator('[data-channel-action="clear-key"]').click();
    await modelView();
    const testsBeforeClear = writes.filter(item => item.path.endsWith('/test-llm')).length;
    await test();
    assert.equal(writes.filter(item => item.path.endsWith('/test-llm')).length, testsBeforeClear);
    assert.match(await page.locator('[data-model-result="0"]').innerText(), /没有可用密钥/);
    checks.push('明确清除密钥的草稿不会意外复用旧密钥进行测试');
    await channelView();
    await expandChannel(0);
    await page.locator('[data-channel-action="clear-key"]').click();
    await page.locator('#saveModel').click();
    await page.waitForFunction(() => !state.modelSaving && !dirtyState.model);
    await page.screenshot({ path: path.join(__dirname, 'desktop-channels-after.png'), fullPage: true });
    await modelView();
    await page.locator('[data-model-action="toggle"][data-model-index="1"]').click();
    await page.locator('[data-model-action="toggle"][data-model-index="1"]').click();
    await page.setViewportSize({ width: 1024, height: 768 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(__dirname, 'desktop-models-1024-after.png'), fullPage: true });
    checks.push('1024 像素桌面下无页面横向溢出');
    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'frontend-desktop-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors, mode: 'Isolated mock APIs; no live configuration writes' }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
