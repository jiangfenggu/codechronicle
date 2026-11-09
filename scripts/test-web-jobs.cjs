// Web 显式任务的浏览器验收。index 走真实原生执行器，ask 使用只等待取消的本地测试替身。
// 原生输出的任务写入属于本次明确动作；另核对所有“只浏览”期间没有修改资料，源码始终不变。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright'),{createWebFixture}=require('./web-fixture.cjs');
const {executeJob}=require('../dist/project/service-actions'),{taskSignal}=require('../dist/cancellation'),{hash}=require('../dist/project/paths');
process.chdir(path.resolve(__dirname,'..'));fs.mkdirSync('.local',{recursive:true});
const directory=fs.mkdtempSync(path.resolve('.local','web3-jobs-browser-2026-11-07-')),report={kind:'synthetic-web-tasks',directory,status:'running',steps:[],pageErrors:[],externalRequests:[]};
const save=()=>fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(report,null,2)+'\n');
const snapshot=root=>fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(row=>row.isFile()).map(row=>{const file=path.join(row.parentPath,row.name);return [path.relative(root,file),hash(fs.readFileSync(file)),fs.statSync(file).mtimeMs];}).sort();
(async()=>{
  let browser,cfg,jobPosts=0,cancelPosts=0;
  try{
    cfg=await createWebFixture({allowTasks:true,executor:async(input,config)=>{
      if(input.action==='index')return executeJob(config,input);
      if(input.action==='ask')return new Promise((resolve,reject)=>{const signal=taskSignal();if(signal.aborted)reject(new Error('cancelled'));else signal.addEventListener('abort',()=>reject(new Error('synthetic cancelled')),{once:true});});
      throw new Error('Unexpected synthetic action');
    }});report.project=cfg.project;
    browser=await chromium.launch({headless:true,...(process.env.WEB_TEST_BROWSER?{executablePath:process.env.WEB_TEST_BROWSER}:{})});
    const context=await browser.newContext({viewport:{width:1440,height:1000}}),page=await context.newPage();
    page.on('pageerror',e=>report.pageErrors.push(String(e)));page.on('request',r=>{if(!r.url().startsWith(cfg.origin)&&!r.url().startsWith('data:'))report.externalRequests.push(r.url());if(r.method()==='POST'&&r.url().endsWith('/ui-api/v1/jobs'))jobPosts++;if(r.method()==='POST'&&r.url().endsWith('/cancel'))cancelPosts++;});
    const step=async(name,action)=>{await action();report.steps.push({name,status:'passed'});save();};
    const ready=async()=>{await page.waitForLoadState('networkidle');await page.waitForFunction(()=>[...document.querySelectorAll('.query-status')].every(node=>!node.textContent.includes('正在读取')));};
    await step('开放动作、明确副作用与未确认不能提交',async()=>{
      await page.goto(cfg.origin+'/ui/');await page.getByLabel('本机访问令牌').fill(cfg.token);await page.getByRole('button',{name:'进入工作台 →'}).click();await page.getByRole('heading',{name:'从来源开始，理解项目。'}).waitFor();await ready();
      const before=snapshot(cfg.output);await page.getByRole('link',{name:'运行记录',exact:true}).click();await page.getByLabel('任务动作').waitFor();await ready();assert.equal(await page.getByRole('button',{name:'提交一次任务'}).isEnabled(),false);assert.ok((await page.locator('.task-effects').innerText()).includes('写入索引'));assert.equal(await page.getByLabel('任务动作').locator('option[value=develop]').count(),0);assert.deepEqual(snapshot(cfg.output),before);
    });
    await step('受理后丢弃 POST 应答，仍按原 ID 查询且只执行一次',async()=>{
      await page.route('**/ui-api/v1/jobs',async route=>{if(route.request().method()==='POST'){await route.fetch();await route.abort('failed');}else await route.continue();});
      await page.getByRole('checkbox').check();await page.getByRole('button',{name:'提交一次任务'}).click();await page.locator('.submission-result .badge').filter({hasText:'完成'}).waitFor();const id=await page.getByLabel('受理请求 ID').inputValue();assert.ok(id);assert.equal(jobPosts,1);assert.equal(await page.getByRole('button',{name:'提交一次任务'}).isEnabled(),false);
      await page.screenshot({path:path.join(directory,'accepted-after-disconnect.png'),fullPage:true});await page.unroute('**/ui-api/v1/jobs');
      await page.reload();await page.locator('.submission-result .badge').filter({hasText:'完成'}).waitFor();assert.equal(await page.getByLabel('受理请求 ID').inputValue(),id);assert.equal(jobPosts,1);await ready();await page.getByRole('button',{name:'查看受理任务',exact:true}).click();await page.getByRole('heading',{name:'当前受理任务'}).waitFor();await ready();await page.getByRole('button',{name:'收起受理任务',exact:true}).click();
      const before=snapshot(cfg.output);await page.getByRole('button',{name:'查询受理结果'}).click();await ready();assert.deepEqual(snapshot(cfg.output),before);
    });
    await step('显式发起第二项合成任务并取消单个活动任务',async()=>{
      await page.getByRole('button',{name:'开始另一项任务'}).click();await page.getByLabel('任务动作').selectOption('ask');await page.getByLabel('问题',{exact:true}).fill('仅本地测试替身，等待取消');await page.getByRole('checkbox').check();await page.getByRole('button',{name:'提交一次任务'}).click();await page.locator('.submission-result .badge').filter({hasText:'运行中'}).waitFor();
      const jobId=(await page.locator('.submission-result code').first().innerText()).trim();await page.getByRole('button',{name:'刷新记录'}).click();await ready();await page.locator('tbody tr').filter({hasText:jobId}).getByRole('button').click();await page.getByRole('button',{name:'取消此任务'}).waitFor();await page.getByRole('button',{name:'取消此任务'}).click();await page.locator('.detail-panel .badge').filter({hasText:'已中断'}).waitFor();assert.equal(cancelPosts,1);assert.equal(jobPosts,2);
      await page.screenshot({path:path.join(directory,'cancelled-task.png'),fullPage:true});const job=JSON.parse(fs.readFileSync(path.join(cfg.output,'service-jobs',jobId+'.json'),'utf8'));assert.equal(job.control.reason,'user-cancelled');assert.equal(job.status,'interrupted');
    });
    await step('任务后查询和退出不重放，窄屏提交入口可用',async()=>{
      await page.setViewportSize({width:390,height:844});await page.getByRole('button',{name:'关闭记录详情'}).click();await page.screenshot({path:path.join(directory,'mobile-tasks.png'),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);const before=snapshot(cfg.output);await page.getByRole('button',{name:'查询受理结果'}).click();await ready();assert.deepEqual(snapshot(cfg.output),before);await page.getByRole('button',{name:'退出登录'}).click();await page.getByRole('heading',{name:'连接你的本地项目'}).waitFor();assert.equal(jobPosts,2);assert.equal(cancelPosts,1);
    });
    assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.externalRequests,[]);report.status='passed';
  }catch(e){report.status='failed';report.error=String(e);throw e;}
  finally{if(browser)await browser.close();if(cfg){Object.assign(report,await cfg.close());if(report.executorCalls!==2||!report.sourceUnchanged){report.status='failed';process.exitCode=1;}}report.jobPostCount=jobPosts;report.cancelPostCount=cancelPosts;save();process.stdout.write(JSON.stringify({directory,status:report.status,steps:report.steps.length})+'\n');}
})().catch(e=>{process.stderr.write(String(e)+'\n');process.exitCode=1;});
