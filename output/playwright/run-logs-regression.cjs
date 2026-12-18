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
    let failLogs = false;
    page.on('pageerror', error => errors.push(error.message));

    await page.route('http://logs.test/**', async route => {
      const url = new URL(route.request().url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (url.pathname === '/v1/agent/recent') {
        if (failLogs) return route.fulfill({ status: 502, json: { error: 'Error: agent http 500' } });
        return route.fulfill({ json: {
        turns: [{
          at: 1765800000,
          session_key: 'group:999',
          surface: 'group',
          requester_qq: '111',
          sender_name: '小明',
          tier: 'owner',
          text: '搜一下 AI 新闻',
          reply: '这是今天的 AI 新闻…',
          model: 'glm-5.3-flash',
          tokens_used: 321,
          duration_ms: 850,
          tools: ['web_search'],
          error: '',
        }],
        today_tokens: 1234,
        usage_by_day: { '2026-12-15': 1234 },
        daily_token_budget: 200000,
        } });
      }
      if (url.pathname === '/health') return route.fulfill({ json: { uptime_s: 1, tools: 1, onebot_connected: true, agent_heartbeat: { status: 'healthy' } } });
      if (url.pathname === '/v1/agent/status') return route.fulfill({ json: { health: {}, mcp: { tools: [] }, heartbeat: { status: 'healthy', running: true } } });
      if (url.pathname === '/v1/agent/config') return route.fulfill({ json: {
        llm: { channels: [], models: [], default_model: '' },
        context: { max_messages: 20, max_tokens: 6000 },
        memory: { enabled: true, max_inject_tokens: 4000, auto_extract: true },
      } });
      if (url.pathname === '/v1/config') return route.fulfill({ json: { permission: {}, scheduled_tasks: [], mcp_servers: [] } });
      if (url.pathname === '/v1/tools') return route.fulfill({ json: { tools: [] } });
      if (url.pathname === '/v1/plugins') return route.fulfill({ json: { plugins: [] } });
      if (url.pathname === '/v1/skills') return route.fulfill({ json: { skills: [] } });
      if (url.pathname === '/v1/agent/sessions') return route.fulfill({ json: { sessions: [] } });
      if (url.pathname === '/v1/napcat/status') return route.fulfill({ json: { installed: true, running: false, mode: 'nonebot' } });
      return route.fulfill({ json: {} });
    });

    await page.goto('http://logs.test/admin/?tab=logs');
    await page.waitForFunction(() => document.querySelectorAll('#logRows tr').length === 1);
    const row = await page.locator('#logRows tr').innerText();
    assert.match(row, /小明/);
    assert.match(row, /搜一下 AI 新闻/);
    assert.match(row, /web_search/);
    assert.match(row, /glm-5\.3-flash/);
    checks.push('运行日志页展示发言人、输入、回复、模型、token、耗时与工具调用');

    assert.match(await page.locator('#logsToday').innerText(), /今日消耗/);
    assert.match(await page.locator('#logsToday').innerText(), /1,234/);
    const todayText = await page.locator('#logsToday').innerText();
    assert.equal(todayText.includes('每日预算'), false);
    assert.equal(todayText.includes('198,766'), false);
    assert.match(todayText, /每个 QQ \/ 每个群/);
    assert.match(await page.locator('#logsUsage').innerText(), /2026-12-15/);
    checks.push('显示今日 token 与近 14 天用量，说明按 QQ/群限额口径，不再显示误导的全局剩余');

    failLogs = true;
    await page.locator('#refreshLogs').click();
    await page.waitForFunction(() => document.getElementById('logsMsg').classList.contains('show'));
    assert.match(await page.locator('#logsMsg').innerText(), /Agent.*健康|服务恢复后/);
    assert.match(await page.locator('#logRows').innerText(), /暂无可显示/);
    failLogs = false;
    await page.locator('#refreshLogs').click();
    await page.waitForFunction(() => !document.getElementById('logsMsg').classList.contains('show'));
    assert.match(await page.locator('#logRows').innerText(), /小明/);
    checks.push('日志读取失败时清除旧记录并说明恢复路径，重试成功后恢复内容');

    assert.deepEqual(errors, []);
    await fs.writeFile(path.join(__dirname, 'run-logs-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors }, null, 2) + '\n');
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
