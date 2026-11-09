/** MEMORY-5a 浏览器合成验收：临时原生Git与只读页面，不调用模型或业务执行器。 */
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto'), { chromium } = require('playwright');
const { Git } = require('../dist/git'), { parseProjectConfig } = require('../dist/project/config');
const { buildProjectIndex } = require('../dist/project/index'), { startProjectServer } = require('../dist/project/server');
const { runCommitTriggers } = require('../dist/project/commit-trigger');
const { triggerList, TRIGGER_ROOT } = require('../dist/project/commit-trigger-store');
const { bindEvidence, saveKnowledgeLedger } = require('../dist/project/domain-store');
const { hash } = require('../dist/project/paths');
process.chdir(path.resolve(__dirname, '..'));
fs.mkdirSync('.local', { recursive: true });
const directory = fs.mkdtempSync(path.resolve('.local', 'web-commit-triggers-2026-11-07-'));
const report = { kind: 'synthetic-commit-trigger-readonly', status: 'running', directory, steps: [], pageErrors: [], externalRequests: [], executorCalls: 0 };
const save = () => fs.writeFileSync(path.join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n');
const snapshot = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(r => r.isFile()).map(r => { const f = path.join(r.parentPath, r.name); return [path.relative(root, f), hash(fs.readFileSync(f)), fs.statSync(f).mtimeMs]; }).sort();
(async () => {
    let browser, page, service;
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gitpull-web-trigger-')), root = path.join(project, 'source'), output = path.join(project, 'output');
    fs.mkdirSync(root); report.project = project;
    const gitExe = process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : 'git', git = new Git(gitExe, 30000);
    try {
        await git.raw(root, ['init', '-b', 'main']);
        await git.raw(root, ['config', 'user.name', 'Synthetic Browser']); await git.raw(root, ['config', 'user.email', 'synthetic@example.invalid']);
        await git.raw(root, ['config', 'core.autocrlf', 'false']);
        const commit = async value => { fs.writeFileSync(path.join(root, 'app.ts'), value); await git.raw(root, ['add', 'app.ts']); await git.raw(root, ['commit', '-m', 'synthetic-browser']); };
        await commit('export const value=1;\n');
        const token = randomBytes(32).toString('base64url'); process.env.CC_TRIGGER_TEST_TOKEN = token;
        const cfg = parseProjectConfig({ root, output, gitExe, server: { host: '127.0.0.1', port: 0, tokenEnv: 'CC_TRIGGER_TEST_TOKEN' }, web: { enabled: true, maxReadBytes: 64000000 },
            memoryEvolution: { enabled: true, onIndexedCommit: true, commitTrigger: { targets: [{ repository: 'root', targetRef: 'refs/heads/main' }], maxCommits: 10, maxDiffChars: 12000, maxDraftBytes: 1000000, maxComparisonBytes: 8000000 } } });
        const index = await buildProjectIndex(cfg, { commitTriggers: true }), evidence = ['F:root/app.ts'];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: 'a'.repeat(24), revision: 1, kind: 'rule', title: '合成规则', statement: '值为1', evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: 'accepted', origin: 'human', rationale: '测试材料', createdAt: new Date().toISOString(), lifecycle: 'active' }] });
        await commit('export const value=2;\n// <script>window.__injected=1</script>\n');
        await buildProjectIndex(cfg, { commitTriggers: true });
        const id = triggerList(output, TRIGGER_ROOT + '/triggers')[0]; report.triggerId = id;
        const beforeSource = snapshot(root);
        service = await startProjectServer(cfg, async () => { report.executorCalls++; throw new Error('unexpected executor'); });
        const beforeOutput = snapshot(output);
        const origin = 'http://127.0.0.1:' + service.server.address().port;
        browser = await chromium.launch({ headless: true, ...(process.env.WEB_TEST_BROWSER ? { executablePath: process.env.WEB_TEST_BROWSER } : {}) });
        page = await (await browser.newContext({ viewport: { width: 1440, height: 1050 } })).newPage();
        page.on('pageerror', error => report.pageErrors.push(String(error)));
        page.on('request', request => { if (!request.url().startsWith(origin) && !request.url().startsWith('data:')) report.externalRequests.push(request.url()); });
        const ready = async () => { await page.waitForLoadState('networkidle'); await page.waitForFunction(() => [...document.querySelectorAll('.query-status')].every(n => !n.textContent.includes('正在读取'))); assert.equal(await page.getByRole('alert').count(), 0); };
        const step = async (name, action) => { await action(); report.steps.push({ name, status: 'passed' }); save(); };
        await step('列表、完整提交范围和独立草稿只读展示', async () => {
            await page.goto(origin + '/ui/'); await page.getByLabel('本机访问令牌').fill(token); await page.getByRole('button', { name: '进入工作台 →' }).click();
            await page.getByRole('heading', { name: '从来源开始，理解项目。' }).waitFor(); await ready();
            await page.getByRole('link', { name: '提交触发记录', exact: true }).click(); await ready();
            assert.equal(await page.locator('tbody tr').count(), 1);
            await page.getByLabel('触发 ID（留空看列表）').fill(id); await page.getByRole('button', { name: '读取提交记录' }).click(); await ready();
            await page.getByLabel('提交资料', { exact: true }).selectOption('drafts'); await ready(); assert.equal(await page.locator('tbody tr').count(), 1);
            await page.getByRole('button', { name: '查看提交依据' }).click(); await page.getByText('完整保存记录', { exact: true }).click();
            assert.ok((await page.locator('.detail-panel').innerText()).includes('needs-revalidation'));
            await page.screenshot({ path: path.join(directory, 'trigger-draft.png'), fullPage: true });
        });
        await step('净差异按文本显示、覆盖独立、刷新不执行或写入', async () => {
            await page.getByLabel('提交资料', { exact: true }).selectOption('coverage'); await ready();
            await page.getByRole('button', { name: '查看提交依据' }).click(); await page.getByText('完整保存记录', { exact: true }).click();
            assert.ok((await page.locator('.detail-panel').innerText()).includes('<script>')); assert.equal(await page.evaluate(() => window.__injected), undefined);
            await page.getByRole('button', { name: '刷新提交观察' }).click(); await ready();
            assert.deepEqual(snapshot(output), beforeOutput); assert.deepEqual(snapshot(root), beforeSource);
        });
        await step('过期保持保存结果、移动端无溢出、查询不自动恢复', async () => {
            fs.writeFileSync(path.join(root, 'app.ts'), 'explicit synthetic drift\n');
            const drift = snapshot(root); await page.getByRole('button', { name: '刷新提交观察' }).click(); await ready();
            assert.ok((await page.locator('.status-row').innerText()).includes('资料过期'));
            await page.setViewportSize({ width: 390, height: 844 }); await page.screenshot({ path: path.join(directory, 'mobile-trigger-stale.png'), fullPage: true });
            assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
            assert.deepEqual(snapshot(output), beforeOutput); assert.deepEqual(snapshot(root), drift); report.explicitSyntheticDrift = true;
        });
        assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.externalRequests, []); assert.equal(report.executorCalls, 0);
        report.sourceUnchangedBeforeExplicitDrift = true; report.outputUnchanged = true; report.realExternalServices = 'not-run'; report.status = 'passed';
    } catch (error) {
        report.status = 'failed'; report.error = String(error);
        if (page) { await page.screenshot({ path: path.join(directory, 'failure.png'), fullPage: true }); fs.writeFileSync(path.join(directory, 'failure-dom.txt'), await page.locator('body').innerText()); }
        throw error;
    } finally {
        if (browser) await browser.close(); if (service) await service.close(); delete process.env.CC_TRIGGER_TEST_TOKEN;
        save(); process.stdout.write(JSON.stringify({ directory, status: report.status, steps: report.steps.length }) + '\n');
    }
})().catch(error => { process.stderr.write(String(error) + '\n'); process.exitCode = 1; });
