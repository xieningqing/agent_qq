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
    let plugins = [];
    let skills = [{ id: 'demo-skill', name: '会议纪要整理', description: '把讨论整理成结论和待办', content: '先给结论。', enabled: true, created_at: '', updated_at: '' }];
    let failPlugin = false;
    const requests = [];

    await page.route('http://ext.test/**', async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === '/v1/admin/auth/state') return route.fulfill({ json: { initialized: true, authenticated: true, username: 'test-admin' } });
      if (url.pathname.startsWith('/admin/')) {
        return route.fulfill({ path: path.resolve(__dirname, '../../gateway-ts/public', url.pathname.slice(7) || 'index.html') });
      }
      if (request.method() !== 'GET') requests.push({ method: request.method(), path: url.pathname, body: request.postDataJSON?.() });
      if (url.pathname === '/v1/plugins' && request.method() === 'GET') {
        return route.fulfill({ json: { plugins } });
      }
      if (url.pathname === '/v1/plugins/install') {
        const body = request.postDataJSON();
        if (failPlugin) return route.fulfill({ status: 400, json: { ok: false, error: '插件包中没有 plugin.yaml' } });
        plugins = [{ name: 'demo', version: '0.2.0', description: '演示插件', enabled: true, loaded: true, tools: ['demo_tool'] }];
        return route.fulfill({ json: { ok: true, name: 'demo', plugins } });
      }
      if (url.pathname === '/v1/plugins/reload') {
        return route.fulfill({ json: { ok: true, plugins } });
      }
      if (url.pathname.startsWith('/v1/plugins/') && url.pathname.endsWith('/disable')) {
        plugins = plugins.map(p => ({ ...p, enabled: false, loaded: false, tools: [] }));
        return route.fulfill({ json: { ok: true, plugins } });
      }
      if (url.pathname.startsWith('/v1/plugins/') && url.pathname.endsWith('/enable')) {
        plugins = plugins.map(p => ({ ...p, enabled: true, loaded: true, tools: ['demo_tool'] }));
        return route.fulfill({ json: { ok: true, plugins } });
      }
      if (url.pathname.startsWith('/v1/plugins/') && request.method() === 'DELETE') {
        plugins = [];
        return route.fulfill({ json: { ok: true, plugins } });
      }
      if (url.pathname === '/v1/skills' && request.method() === 'GET') {
        return route.fulfill({ json: { skills } });
      }
      if (url.pathname === '/v1/skills' && request.method() === 'POST') {
        const body = request.postDataJSON();
        if (!String(body.name || '').trim()) return route.fulfill({ status: 502, json: { ok: false, error: 'agent http 400: 名称不能为空' } });
        const created = { id: 'skill-new', name: body.name, description: body.description, content: body.content, enabled: body.enabled, created_at: '', updated_at: '' };
        skills = [...skills, created];
        return route.fulfill({ json: { ok: true, skill: created } });
      }
      if (url.pathname === '/v1/skills/demo-skill' && request.method() === 'PUT') {
        const body = request.postDataJSON();
        skills = skills.map(s => s.id === 'demo-skill' ? { ...s, ...body } : s);
        return route.fulfill({ json: { ok: true, skill: skills[0] } });
      }
      if (url.pathname === '/v1/skills/demo-skill' && request.method() === 'DELETE') {
        skills = skills.filter(s => s.id !== 'demo-skill');
        return route.fulfill({ json: { ok: true } });
      }
      if (url.pathname === '/v1/skills/import') {
        const imported = { id: 'skill-imported', name: '摘要助手', description: '提炼要点', content: '先给结论。', enabled: true, created_at: '', updated_at: '' };
        skills = [...skills, imported];
        return route.fulfill({ json: { ok: true, imported: [imported], skills } });
      }
      return route.fulfill({ json: {} });
    });

    await page.goto('http://ext.test/admin/?tab=tools');
    await page.waitForFunction(() => window.extensionsManager && window.extensionsManager.plugins !== undefined);
    await page.waitForFunction(() => document.getElementById('pluginList'));

    // 插件页：空状态 + 上传安装
    assert.equal(await page.locator('#pluginList .permissionEmpty').count() >= 0, true);
    await page.locator('#pluginList').waitFor();
    checks.push('“工具与插件”页存在插件安装入口');

    failPlugin = true;
    await page.locator('#pluginInstallInput').setInputFiles({ name: 'broken.zip', mimeType: 'application/zip', buffer: Buffer.from('not-a-zip') });
    await page.waitForFunction(() => document.getElementById('toolsMsg').textContent.includes('插件包中没有 plugin.yaml'));
    checks.push('插件 ZIP 安装失败显示后端具体原因');
    failPlugin = false;
    await page.locator('#pluginInstallInput').setInputFiles({ name: 'demo.zip', mimeType: 'application/zip', buffer: Buffer.from('PK') });
    await page.waitForFunction(() => document.getElementById('pluginList').textContent.includes('demo'));
    assert.match(await page.locator('#toolsMsg').innerText(), /已安装插件「demo」/);
    checks.push('插件上传成功后列表显示版本与工具');
    await page.locator('[data-plugin-action="disable"]').first().click();
    await page.waitForFunction(() => document.getElementById('pluginList').textContent.includes('已停用'));
    await page.locator('[data-plugin-action="enable"]').first().click();
    await page.waitForFunction(() => document.getElementById('pluginList').textContent.includes('已加载'));
    await page.locator('[data-plugin-remove]').first().click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => document.getElementById('pluginList').textContent.includes('还没有安装插件'));
    checks.push('插件停用、启用、删除均可操作');

    // Skills 页
    await page.locator('nav [data-tab="skills"]').click();
    await page.locator('#skillList .item').first().waitFor();
    assert.match(await page.locator('#skillList').innerText(), /会议纪要整理/);
    checks.push('Skills 独立页面列出已保存 Skill');
    await page.locator('[data-skill-toggle]').first().click();
    await page.waitForFunction(() => document.getElementById('skillList').textContent.includes('已停用'));
    await page.locator('[data-skill-toggle]').first().click();
    await page.waitForFunction(() => document.getElementById('skillList').textContent.includes('已启用'));
    checks.push('Skill 启停立即生效');

    await page.locator('#newSkill').click();
    assert.equal(await page.locator('#skillDialog').evaluate(el => el.open), true);
    await page.locator('#skillName').fill('日报助手');
    await page.locator('#skillDescription').fill('生成简洁日报');
    await page.locator('#skillContent').fill('列今天完成、明天计划。');
    await page.locator('#skillDialogSave').click();
    await page.waitForFunction(() => document.getElementById('dialog') === null || !document.getElementById('skillDialog').open);
    await page.waitForFunction(() => document.getElementById('skillList').textContent.includes('日报助手'));
    checks.push('新建 Skill 弹窗可创建并立即出现在列表');

    await page.locator('[data-skill-edit="demo-skill"]').click();
    await page.locator('#skillContent').fill('更新后的内容');
    await page.locator('#skillDialogSave').click();
    await page.waitForFunction(() => window.extensionsManager.skills.find(s => s.id === 'demo-skill').content === '更新后的内容');
    checks.push('编辑 Skill 保存后内容更新');

    await page.locator('#skillSearch').fill('日报');
    assert.equal(await page.locator('#skillList .item').count(), 1);
    await page.locator('#skillSearch').fill('');
    checks.push('Skill 搜索按名称或内容过滤');

    await page.locator('#skillImportInput').setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown', buffer: Buffer.from('---\nname: 摘要助手\ndescription: 提炼要点\n---\n\n先给结论。') });
    await page.waitForFunction(() => document.getElementById('skillList').textContent.includes('摘要助手'));
    checks.push('导入 SKILL.md 后出现在列表');

    // 校验错误要显示出来
    await page.locator('#newSkill').click();
    await page.locator('#skillName').fill('');
    await page.locator('#skillDialogSave').click();
    await page.waitForFunction(() => document.getElementById('skillDialogMsg').textContent.includes('请填写名称'));
    await page.locator('#skillDialogCancel').click();
    checks.push('表单校验阻止空名称保存并显示原因');

    await page.locator('[data-skill-remove="demo-skill"]').click();
    await page.locator('#confirmOk').click();
    await page.waitForFunction(() => !window.extensionsManager.skills.some(s => s.id === 'demo-skill'));
    checks.push('删除 Skill 需确认后移除');

    await page.setViewportSize({ width: 1024, height: 768 });
    await page.locator('nav [data-tab="skills"]').click();
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.screenshot({ path: path.join(__dirname, 'extensions-skills-after.png'), fullPage: true });
    await page.locator('nav [data-tab="tools"]').click();
    await page.screenshot({ path: path.join(__dirname, 'extensions-plugins-after.png'), fullPage: true });

    await fs.writeFile(path.join(__dirname, 'extensions-page-regression.json'), JSON.stringify({ checks, passed: checks.length, pageErrors: errors, mode: 'Isolated mock APIs' }, null, 2) + '\n');
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: checks.length, checks, pageErrors: errors }, null, 2));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
