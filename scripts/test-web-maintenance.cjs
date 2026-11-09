// 合成整理浏览器验收：真实 C/D 服务，批准与应用分开；丢失应答/终态日志后只读核对回执，显式恢复展示。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{createWebFixture}=require('./web-fixture.cjs');
const {loadKnowledgeLedger}=require('../dist/project/domain-store'),{hash}=require('../dist/project/paths');
process.chdir(path.resolve(__dirname,'..'));fs.mkdirSync('.local',{recursive:true});const directory=fs.mkdtempSync(path.resolve('.local','web-maintenance-browser-2026-11-07-'));
const report={kind:'synthetic-web-maintenance',directory,status:'running',steps:[],pageErrors:[],externalRequests:[]},save=()=>fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(report,null,2)+'\n');
const snapshot=root=>fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(row=>row.isFile()).map(row=>{const f=path.join(row.parentPath,row.name);return[path.relative(root,f),hash(fs.readFileSync(f)),fs.statSync(f).mtimeMs];}).sort();
(async()=>{let f,browser,page,reviewPosts=0,applyPosts=0,loseResult=true;try{
 f=await createWebFixture({allowReview:true,allowApply:true,maintenanceReady:true,governanceHooks:{atStage:(stage,id)=>{
   if(stage==='before-result'&&loseResult){const a=JSON.parse(fs.readFileSync(path.join(f.output,'service-commands',id,'accepted.json'),'utf8'));if(a.commandType==='maintenance-apply'){loseResult=false;throw new Error('synthetic missing result');}}
 }}});report.project=f.project;
 browser=await chromium.launch({headless:true,...(process.env.WEB_TEST_BROWSER?{executablePath:process.env.WEB_TEST_BROWSER}:{})});page=await browser.newPage({viewport:{width:1440,height:1000}});
 page.on('pageerror',e=>report.pageErrors.push(String(e)));page.on('request',r=>{if(!r.url().startsWith(f.origin)&&!r.url().startsWith('data:'))report.externalRequests.push(r.url());if(r.method()==='POST'&&r.url().endsWith('/commands/maintenance-review'))reviewPosts++;if(r.method()==='POST'&&r.url().endsWith('/commands/maintenance-apply'))applyPosts++;});
 const ready=async()=>{await page.waitForLoadState('networkidle');await page.waitForFunction(()=>[...document.querySelectorAll('.query-status')].every(e=>!e.textContent.includes('正在读取')));};
 const step=async(name,action)=>{await action();report.steps.push({name,status:'passed'});save();};
 const choose=async()=>{await page.getByRole('button',{name:'查看 exact-duplicate',exact:true}).first().click();await page.getByRole('heading',{name:'精确计划预览'}).waitFor();};
 await step('完整计划预览与明确批准，不改变 K/X 权威账本',async()=>{
  await page.goto(f.origin+'/ui/');await page.getByLabel('本机访问令牌').fill(f.token);await page.getByRole('button',{name:'进入工作台 →'}).click();await page.getByRole('heading',{name:'从来源开始，理解项目。'}).waitFor();await ready();const before=snapshot(f.output);
  await page.getByRole('link',{name:'整理提案',exact:true}).click();await ready();await choose();assert.equal(await page.getByRole('button',{name:'提交整理审核'}).isEnabled(),false);await page.getByText('完整来源、拟修改正文、影响和依据',{exact:true}).click();assert.ok((await page.locator('.detail-panel').innerText()).includes('planHash'));assert.deepEqual(snapshot(f.output),before);
  const ledger=loadKnowledgeLedger(f.cfg);await page.getByLabel('整理审核理由').fill('明确合成测试批准，仅批准不应用');await page.locator('.detail-panel form').getByRole('checkbox').check();await page.getByRole('button',{name:'提交整理审核'}).click();await page.locator('.detail-panel .command-result').filter({hasText:'已核对原生整理记录或回执'}).waitFor();assert.deepEqual(loadKnowledgeLedger(f.cfg),ledger);assert.equal(applyPosts,0);await page.screenshot({path:path.join(directory,'approved.png'),fullPage:true});
 });
 await step('独立应用确认、命令终态丢失、GET 核对 D 回执而不重放',async()=>{
  await page.getByRole('button',{name:'刷新提案核对批准'}).click();await ready();await choose();await page.getByRole('heading',{name:'独立应用已批准计划'}).waitFor();const applySection=page.locator('.memory-review').filter({has:page.getByRole('heading',{name:'独立应用已批准计划'})});assert.equal(await applySection.getByRole('button',{name:'应用此批准计划'}).isEnabled(),false);const count=loadKnowledgeLedger(f.cfg).revisions.length;
  await applySection.getByRole('checkbox').check();await applySection.getByRole('button',{name:'应用此批准计划'}).click();await applySection.getByRole('button',{name:'查询应用结果'}).waitFor();await ready();await applySection.getByRole('button',{name:'查询应用结果'}).click();await applySection.locator('.command-result').filter({hasText:'已核对原生整理记录或回执'}).waitFor();assert.ok((await applySection.innerText()).includes('outcome-unknown'));assert.equal(loadKnowledgeLedger(f.cfg).appliedOperations.length,1);assert.ok(loadKnowledgeLedger(f.cfg).revisions.length>count);assert.equal(applyPosts,1);
  const native=snapshot(f.output);await page.reload();await page.locator('.command-lookup .command-result').filter({hasText:'已核对原生整理记录或回执'}).waitFor();await ready();assert.deepEqual(snapshot(f.output),native);assert.equal(applyPosts,1);await page.screenshot({path:path.join(directory,'native-receipt.png'),fullPage:true});
 });
 await step('显式同 operationId 恢复展示，断连后查询不新增权威修订',async()=>{
  const before=loadKnowledgeLedger(f.cfg),op=before.appliedOperations[0].operationId;const section=page.locator('.command-lookup').locator('.memory-review');await section.getByRole('checkbox').check();
  await page.route('**/ui-api/v1/commands/maintenance-apply',async route=>{await route.fetch();await route.abort('failed');});await section.getByRole('button',{name:'恢复此操作展示'}).click();await ready();await section.getByRole('button',{name:'查询应用结果'}).click();await section.locator('.command-result').filter({hasText:'当次发布完成'}).waitFor();assert.equal(loadKnowledgeLedger(f.cfg).appliedOperations[0].operationId,op);assert.deepEqual(loadKnowledgeLedger(f.cfg),before);assert.equal(applyPosts,2);await page.unroute('**/ui-api/v1/commands/maintenance-apply');
 });
 await step('窄屏、已应用状态与退出不自动批准或应用',async()=>{
  await page.goto(f.origin+'/ui/#maintenance');await ready();await choose();assert.ok((await page.locator('.detail-panel').innerText()).includes('已应用'));assert.equal(await page.getByRole('button',{name:'提交整理审核'}).count(),0);await page.setViewportSize({width:390,height:844});await page.screenshot({path:path.join(directory,'mobile-applied.png'),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);await page.getByRole('button',{name:'退出登录'}).click();await page.getByRole('heading',{name:'连接你的本地项目'}).waitFor();assert.equal(reviewPosts,1);assert.equal(applyPosts,2);
 });
 assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.externalRequests,[]);report.status='passed';
}catch(e){report.status='failed';report.error=String(e);if(page){await page.screenshot({path:path.join(directory,'failure.png'),fullPage:true});fs.writeFileSync(path.join(directory,'failure-dom.txt'),await page.locator('body').innerText());}throw e;}
finally{if(browser)await browser.close();if(f){Object.assign(report,await f.close());if(report.executorCalls!==0||!report.sourceUnchanged){report.status='failed';process.exitCode=1;}}report.reviewPosts=reviewPosts;report.applyPosts=applyPosts;save();process.stdout.write(JSON.stringify({directory,status:report.status,steps:report.steps.length})+'\n');}
})().catch(e=>{process.stderr.write(String(e)+'\n');process.exitCode=1;});
