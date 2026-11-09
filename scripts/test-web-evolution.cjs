/** MEMORY-1 本机浏览器验收：全部材料为合成，浏览只读，账本漂移由测试显式注入。 */
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const {chromium} = require('playwright'), {createWebFixture} = require('./web-fixture.cjs');
const {hash} = require('../dist/project/paths');
const {loadKnowledgeLedger, saveKnowledgeLedger} = require('../dist/project/domain-store');
const {planEvolution} = require('../dist/project/evolution-service');
process.chdir(path.resolve(__dirname, '..'));
fs.mkdirSync('.local', {recursive: true});
const directory = fs.mkdtempSync(path.resolve('.local', 'web-evolution-browser-2026-11-07-'));
const report = {kind: 'synthetic-web-evolution', directory, status: 'running', steps: [], pageErrors: [], externalRequests: []};
const save = () => fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n');
const snapshot = root => fs.readdirSync(root, {recursive: true, withFileTypes: true}).filter(row => row.isFile()).map(row => {
  const file = path.join(row.parentPath, row.name);
  return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs];
}).sort();
(async () => {
  let fixture, browser, page;
  try {
    fixture = await createWebFixture({evolutionReady: true}); report.project = fixture.project;
    // 25 个修订用来走真实页面分页；写入仅发生在浏览前的合成资料准备阶段。
    const ledger = loadKnowledgeLedger(fixture.cfg), sample = ledger.revisions[0];
    for (let i = 3; i <= 25; i++) ledger.revisions.push({...sample, revision: i});
    saveKnowledgeLedger(fixture.cfg, ledger);
    const built = await planEvolution(fixture.cfg), before = snapshot(fixture.output);
    browser = await chromium.launch({headless: true, ...(process.env.WEB_TEST_BROWSER ? {executablePath: process.env.WEB_TEST_BROWSER} : {})});
    page = await (await browser.newContext({viewport: {width: 1440, height: 1050}})).newPage();
    page.on('pageerror', error => report.pageErrors.push(String(error)));
    page.on('request', request => { if (!request.url().startsWith(fixture.origin) && !request.url().startsWith('data:')) report.externalRequests.push(request.url()); });
    const ready = async () => {
      await page.waitForLoadState('networkidle');
      await page.waitForFunction(() => [...document.querySelectorAll('.query-status')].every(node => !node.textContent.includes('正在读取')));
      assert.equal(await page.getByRole('alert').count(), 0);
    };
    const step = async (name, action) => { await action(); report.steps.push({name, status: 'passed'}); save(); };
    await step('登录、完整修订时间线与分页读取不写原生资料', async () => {
      await page.goto(fixture.origin + '/ui/');
      await page.getByLabel('本机访问令牌').fill(fixture.token);
      await page.getByRole('button', {name: '进入工作台 →'}).click();
      await page.getByRole('heading', {name: '从来源开始，理解项目。'}).waitFor(); await ready();
      await page.getByRole('link', {name: '知识演进', exact: true}).click(); await ready();
      assert.equal(await page.locator('tbody tr').count(), 20);
      await page.getByRole('button', {name: '下一页', exact: true}).click(); await ready();
      assert.ok(await page.locator('tbody tr').count() < 20);
      await page.getByRole('button', {name: '上一页', exact: true}).click(); await ready();
      assert.deepEqual(snapshot(fixture.output), before);
    });
    await step('详情保留历史正文和前后摘要，来源键盘关闭且恶意正文不执行', async () => {
      await page.getByRole('button', {name: '查看演进记录', exact: true}).first().click();
      await page.getByRole('heading', {name: '演进依据', exact: true}).waitFor();
      assert.ok((await page.locator('.detail-panel').innerText()).includes('仅作原文展示'));
      await page.locator('.detail-panel').getByRole('button', {name: 'F:root/payments/validation.ts', exact: true}).click();
      await page.getByRole('dialog', {name: '来源原文'}).waitFor(); await ready();
      assert.ok((await page.locator('.code-view').innerText()).includes('validateAmount'));
      await page.keyboard.press('Escape');
      assert.equal(await page.getByRole('dialog').count(), 0);
      assert.equal(await page.evaluate(() => window.__injected), undefined);
      await page.screenshot({path: path.join(directory, 'timeline-detail.png'), fullPage: true});
    });
    await step('固定分析 ID 和完整引用筛选，关系、事件、建议与覆盖缺口可读', async () => {
      await page.getByLabel('分析 ID（留空看最近尝试）').fill(built.analysisId);
      await page.getByLabel('条目 / 修订引用').fill('K:' + 'a'.repeat(24) + ':2');
      await page.getByRole('button', {name: '筛选保存结果'}).click(); await ready();
      assert.equal(await page.locator('tbody tr').count(), 1);
      await page.getByLabel('条目 / 修订引用').fill('');
      await page.getByRole('button', {name: '筛选保存结果'}).click(); await ready();
      for (const section of ['suggestions', 'edges', 'events', 'operations', 'coverage']) {
        await page.getByLabel('资料', {exact: true}).selectOption(section); await ready();
        if (section !== 'operations') assert.ok(await page.locator('tbody tr').count() > 0);
      }
      assert.deepEqual(snapshot(fixture.output), before);
    });
    await step('外部显式修改账本后保存分析标过期，刷新与重载不重分析', async () => {
      const changed = loadKnowledgeLedger(fixture.cfg); changed.revisions[0].rationale += '；显式测试漂移';
      saveKnowledgeLedger(fixture.cfg, changed);
      const afterMutation = snapshot(fixture.output);
      await page.getByRole('button', {name: '刷新保存分析'}).click(); await ready();
      assert.ok((await page.locator('.status-row').innerText()).includes('资料过期'));
      await page.reload(); await ready();
      await page.getByRole('heading', {name: '知识演进', exact: true}).waitFor();
      assert.ok((await page.locator('.status-row').innerText()).includes('资料过期'));
      assert.deepEqual(snapshot(fixture.output), afterMutation);
      report.readOnlyBeforeAndAfterExplicitMutation = true;
    });
    await step('窄屏无横向溢出，键盘筛选与退出均保持只读', async () => {
      await page.setViewportSize({width: 390, height: 844});
      await page.getByLabel('条目 / 修订引用').fill('K:' + 'a'.repeat(24) + ':2');
      await page.getByLabel('条目 / 修订引用').press('Enter'); await ready();
      await page.getByRole('button', {name: '查看演进记录'}).first().click();
      await page.screenshot({path: path.join(directory, 'mobile-evolution.png'), fullPage: true});
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      const readonly = snapshot(fixture.output);
      await page.getByRole('button', {name: '退出登录'}).click();
      await page.getByRole('heading', {name: '连接你的本地项目'}).waitFor();
      assert.deepEqual(snapshot(fixture.output), readonly);
    });
    assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.externalRequests, []); report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = String(error);
    if (page) { await page.screenshot({path: path.join(directory, 'failure.png'), fullPage: true}); fs.writeFileSync(path.join(directory, 'failure-dom.txt'), await page.locator('body').innerText()); }
    throw error;
  } finally {
    if (browser) await browser.close();
    if (fixture) { Object.assign(report, await fixture.close()); if (report.executorCalls !== 0 || !report.sourceUnchanged) { report.status = 'failed'; process.exitCode = 1; } }
    save(); process.stdout.write(JSON.stringify({directory, status: report.status, steps: report.steps.length}) + '\n');
  }
})().catch(error => { process.stderr.write(String(error) + '\n'); process.exitCode = 1; });
