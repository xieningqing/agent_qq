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
    let savedBody = null;

    await page.route('http://bot.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (url.pathname === '/v1/agent/config') {
        if (request.method() === 'PUT') savedBody = request.postDataJSON();
        return route.fulfill({ json: {
          persona: { name: '小助手', identity: '', style: '', reply_length: 'normal' },
          memory: { enabled: true, max_inject_tokens: 4000, auto_extract: true },
          context: { max_messages: 20, max_tokens: 6000 },
          llm: {
            channels: [{ id: 'c1', name: '本地', base_url: 'http://127.0.0.1:7864/v1', enabled: true, api_key_set: true, api_key_masked: '****abcd' }],
            models: [{ id: 'm1', name: '通用', channel_id: 'c1', model: 'glm-5.3-flash', enabled: true, temperature: 0.3, max_tokens: 1024 }],
            default_model: 'm1',
          },
        } });
      }
      if (url.pathname === '/health') return route.fulfill({ json: { uptime_s: 1, tools: 1, onebot_connected: true, agent_heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/agent/status') return route.fulfill({ json: { health: {}, mcp: { tools: [] }, heartbeat: { status: 'healthy', running: true } } });
      if (url.pathname === '/v1/config') return route.fulfill({ json: { permission: {}, scheduled_tasks: [], mcp_servers: [] } });
      if (url.pathname === '/v1/tools') return route.fulfill({ json: { tools: [] } });
      if (url.pathname === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (url.pathname === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      if (url.pathname === '/v1/agent/sessions') return route.fulfill({ json: { sessions: [] } });
      if (url.pathname === '/v1/napcat/status') return route.fulfill({ json: { installed: true, running: false, mode: 'nonebot' } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://bot.test/admin/?tab=bot');
    await page.waitForFunction(() => document.getElementById('botName').value === '小助手');
    assert.equal(await page.locator('#memAutoExtract').isChecked(), true);
    checks.push('机器人页读取并展示当前人设与自动记忆开关');

    await page.locator('#botName').fill('逸夕');
    await page.locator('#botIdentity').fill('群友的熟人助手');
    await page.locator('#botStyle').fill('短句口语，偶尔吐槽');
    await page.locator('#botReplyLength').selectOption('short');
    await page.locator('label[for="memAutoExtract"]').click();
    assert.equal(await page.locator('#memAutoExtract').isChecked(), false);
    await page.locator('#saveBot').click();
    await page.waitForFunction(() => document.getElementById('botMsg').textContent.includes('已保存'));
    assert.deepEqual(savedBody.persona, {
      name: '逸夕',
      identity: '群友的熟人助手',
      style: '短句口语，偶尔吐槽',
      reply_length: 'short',
    });
    assert.equal(savedBody.memory.auto_extract, false);
    checks.push('保存机器人人设与长期记忆自动提炼开关，写入 /v1/agent/config');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'bot-settings-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
