// 精确人审的本机浏览器验收。只修改合成 K/X 账本，不调用任务执行器或外部模型。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{createWebFixture}=require('./web-fixture.cjs');
const {loadKnowledgeLedger}=require('../dist/project/domain-store'),{loadExperiences}=require('../dist/project/experience-store'),{reviewKnowledge}=require('../dist/project/domain');
const {hash}=require('../dist/project/paths');process.chdir(path.resolve(__dirname,'..'));fs.mkdirSync('.local',{recursive:true});
const directory=fs.mkdtempSync(path.resolve('.local',process.env.WEB_TEST_LEDGER_VERSION==='3'?'web-v3-review-browser-2026-11-07-':'web3-review-browser-2026-11-07-')),report={kind:'synthetic-web-memory-review',directory,status:'running',steps:[],pageErrors:[],externalRequests:[]};
const save=()=>fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(report,null,2)+'\n');
const snapshot=root=>fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(row=>row.isFile()).map(row=>{const file=path.join(row.parentPath,row.name);return [path.relative(root,file),hash(fs.readFileSync(file)),fs.statSync(file).mtimeMs];}).sort();
(async()=>{let fixture,browser,page,posts=0;try{
  fixture=await createWebFixture({allowReview:true,ledgerV3:process.env.WEB_TEST_LEDGER_VERSION==='3'});report.project=fixture.project;report.ledgerVersion=loadKnowledgeLedger(fixture.cfg).version;if(process.env.WEB_TEST_LEDGER_VERSION==='3'){assert.equal(report.ledgerVersion,3);assert.equal(loadExperiences(fixture.cfg).version,3);}
  browser=await chromium.launch({headless:true,...(process.env.WEB_TEST_BROWSER?{executablePath:process.env.WEB_TEST_BROWSER}:{})});const context=await browser.newContext({viewport:{width:1440,height:1050}});page=await context.newPage();
  page.on('pageerror',e=>report.pageErrors.push(String(e)));page.on('request',r=>{if(!r.url().startsWith(fixture.origin)&&!r.url().startsWith('data:'))report.externalRequests.push(r.url());if(r.method()==='POST'&&r.url().endsWith('/commands/memory-review'))posts++;});
  const step=async(name,action)=>{await action();report.steps.push({name,status:'passed'});save();};
  const ready=async()=>{await page.waitForLoadState('networkidle');await page.waitForFunction(()=>[...document.querySelectorAll('.query-status')].every(node=>!node.textContent.includes('正在读取')));};
  const selectK=async()=>{await page.getByRole('button',{name:'查看 支付金额校验',exact:true}).click();await page.getByRole('heading',{name:'精确审核此修订'}).waitFor();};
  const submit=async note=>{await page.getByLabel('审核理由',{exact:true}).fill(note);await page.locator('.memory-review').getByRole('checkbox').check();await page.getByRole('button',{name:'提交本次审核',exact:true}).click();};
  await step('审核独立于任务权限，完整所见修订/hash 和确认项可见',async()=>{
    await page.goto(fixture.origin+'/ui/');await page.getByLabel('本机访问令牌').fill(fixture.token);await page.getByRole('button',{name:'进入工作台 →'}).click();await page.getByRole('heading',{name:'从来源开始，理解项目。'}).waitFor();await ready();const before=snapshot(fixture.output);
    await page.getByRole('link',{name:'知识与经验',exact:true}).click();await ready();await selectK();assert.equal(await page.getByRole('button',{name:'提交本次审核'}).isEnabled(),false);await page.getByText('核对所见完整修订、规则与原生锚点',{exact:true}).click();assert.ok((await page.locator('.memory-review pre').first().innerText()).includes('anchors'));assert.deepEqual(snapshot(fixture.output),before);
  });
  await step('审核已提交但应答丢失，通过原命令 ID 查询且不重复追加',async()=>{
    const before=loadKnowledgeLedger(fixture.cfg).revisions.length;await page.route('**/ui-api/v1/commands/memory-review',async route=>{await route.fetch();await route.abort('failed');});await submit('合成材料的人审；此处测试应答丢失');await page.getByRole('button',{name:'查询本次审核'}).waitFor();await ready();await page.getByRole('button',{name:'查询本次审核'}).click();await page.locator('.memory-review .command-result').filter({hasText:'已核对完整新修订'}).waitFor();assert.equal(posts,1);assert.equal(loadKnowledgeLedger(fixture.cfg).revisions.length,before+1);
    await page.screenshot({path:path.join(directory,'review-committed.png'),fullPage:true});await page.unroute('**/ui-api/v1/commands/memory-review');const id=new URLSearchParams(new URL(page.url()).hash.split('?')[1]).get('commandId');await page.reload();await page.locator('.command-lookup .command-result').filter({hasText:'已核对完整新修订'}).waitFor();assert.ok((await page.getByLabel('审核命令 ID').inputValue()).includes(id));assert.equal(posts,1);assert.equal(loadKnowledgeLedger(fixture.cfg).revisions.length,before+1);
  });
  await step('完整草稿修改生成 candidate，恶意文本作为纯文本保留',async()=>{
    await ready();await selectK();await page.getByLabel('审核决定').selectOption('revise');const draft=JSON.parse(await page.getByLabel('完整修订草稿 JSON').inputValue());draft.statement+='\n<script>window.__reviewInjection=1</script>';await page.getByLabel('完整修订草稿 JSON').fill(JSON.stringify(draft,null,2));await page.getByText('原文与拟修改草稿对照',{exact:true}).click();await submit('合成完整修订，需要后续独立接受');await page.locator('.memory-review .command-result').filter({hasText:'已核对完整新修订'}).waitFor();assert.equal(loadKnowledgeLedger(fixture.cfg).revisions.at(-1).decision,'candidate');assert.equal(await page.evaluate(()=>window.__reviewInjection),undefined);
    await page.getByRole('button',{name:'刷新记忆并核对新修订'}).click();await ready();await selectK();assert.ok((await page.locator('.detail-panel').innerText()).includes('待审核'));
  });
  await step('查看以后 CLI 更新修订，旧页面审核拒绝且不追加',async()=>{
    const ledger=loadKnowledgeLedger(fixture.cfg),last=ledger.revisions.at(-1),index=JSON.parse(fs.readFileSync(path.join(fixture.output,'index.json'),'utf8'));
    await reviewKnowledge(index,fixture.cfg,{id:last.id,revision:last.revision,decision:'reject',note:'测试并发 CLI 审核'});const before=loadKnowledgeLedger(fixture.cfg).revisions.length;await submit('这个页面已经过期，应拒绝');await page.locator('.memory-review .command-result').filter({hasText:'本次命令未提交'}).waitFor();assert.equal(loadKnowledgeLedger(fixture.cfg).revisions.length,before);
  });
  await step('X 驳回保留条件与反例；窄屏、查询和退出不重复审核',async()=>{
    await page.getByLabel('记忆类型').selectOption('experience');await ready();await page.getByRole('button',{name:'查看 支付边界排查经验',exact:true}).click();await page.getByLabel('审核决定').selectOption('reject');const before=loadExperiences(fixture.cfg).revisions.length;await submit('合成经验驳回，不删除原有条件');await page.locator('.memory-review .command-result').filter({hasText:'已核对完整新修订'}).waitFor();const row=loadExperiences(fixture.cfg).revisions.at(-1);assert.equal(row.decision,'rejected');assert.equal(loadExperiences(fixture.cfg).revisions.length,before+1);assert.deepEqual(row.contraindications,['不可推断真实业务已通过']);
    await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(directory,'mobile-review.png'),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);const native=snapshot(fixture.output);await page.getByRole('button',{name:'查询本次审核'}).click();await ready();assert.deepEqual(snapshot(fixture.output),native);await page.getByRole('button',{name:'退出登录'}).click();await page.getByRole('heading',{name:'连接你的本地项目'}).waitFor();assert.equal(posts,4);
  });
  assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.externalRequests,[]);report.status='passed';
}catch(e){report.status='failed';report.error=String(e);if(page){await page.screenshot({path:path.join(directory,'failure.png'),fullPage:true});fs.writeFileSync(path.join(directory,'failure-dom.txt'),await page.locator('body').innerText());}throw e;}
finally{if(browser)await browser.close();if(fixture){Object.assign(report,await fixture.close());if(report.executorCalls!==0||!report.sourceUnchanged){report.status='failed';process.exitCode=1;}}report.reviewPosts=posts;save();process.stdout.write(JSON.stringify({directory,status:report.status,steps:report.steps.length})+'\n');}
})().catch(e=>{process.stderr.write(String(e)+'\n');process.exitCode=1;});
