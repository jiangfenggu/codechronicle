// 浏览器验收只连接本次新建合成项目。秘密仅在内存中，不写请求正文、cookie、trace 或报告。
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {chromium}=require('playwright');
const {createWebFixture}=require('./web-fixture.cjs');process.chdir(path.resolve(__dirname,'..'));fs.mkdirSync('.local',{recursive:true});let cfg;
const directory=fs.mkdtempSync(path.resolve('.local','web2-browser-2026-11-07-'));
const report={kind:'web2-synthetic-browser',directory,project:null,steps:[],pageErrors:[],externalRequests:[],status:'running'};
const save=()=>fs.writeFileSync(path.join(directory,'result.json'),JSON.stringify(report,null,2)+'\n');
(async()=>{
  cfg=await createWebFixture();report.project=cfg.project;save();
  let browser;try{browser=await chromium.launch({headless:true,...(process.env.WEB_TEST_BROWSER?{executablePath:process.env.WEB_TEST_BROWSER}:{})});}catch(error){Object.assign(report,await cfg.close());throw error;}
  const context=await browser.newContext({viewport:{width:1440,height:960},acceptDownloads:true});const page=await context.newPage();
  page.on('pageerror',error=>report.pageErrors.push(String(error)));
  page.on('request',request=>{if(!request.url().startsWith(cfg.origin)&&!request.url().startsWith('data:'))report.externalRequests.push(request.url());});
  const step=async(name,action)=>{await action();report.steps.push({name,status:'passed'});save();};
  const loaded=async()=>{await page.waitForLoadState('networkidle');await page.waitForFunction(()=>[...document.querySelectorAll('.query-status')].every(node=>!node.textContent.includes('正在读取')));};
  const nav=async label=>{await page.getByRole('link',{name:label,exact:true}).click();await loaded();};
  const login=async()=>{await page.getByLabel('本机访问令牌').fill(cfg.token);await page.getByRole('button',{name:'进入工作台 →'}).click();await page.getByRole('heading',{name:'从来源开始，理解项目。'}).waitFor();await loaded();};
  try{
    await step('登录壳、错误令牌、真实 cookie 登录',async()=>{
      await page.goto(cfg.origin+'/ui/');await loaded();fs.writeFileSync(path.join(directory,'login-dom.txt'),await page.locator('body').innerText());await page.screenshot({path:path.join(directory,'login.png'),fullPage:true});
      await page.getByLabel('本机访问令牌').fill('synthetic-wrong');await page.getByRole('button',{name:'进入工作台 →'}).click();await page.getByRole('alert').filter({hasText:'令牌不正确'}).waitFor();assert.equal(await page.getByLabel('本机访问令牌').inputValue(),'');await login();
      const cookies=await context.cookies(cfg.origin+'/ui-api/v1/session');assert.ok(cookies.some(cookie=>cookie.httpOnly&&cookie.sameSite==='Strict'&&cookie.path==='/ui-api/v1'));
      assert.deepEqual(await page.evaluate(()=>({local:localStorage.length,session:sessionStorage.length})),{local:0,session:0});await page.screenshot({path:path.join(directory,'overview.png'),fullPage:true});
    });
    await step('刷新恢复会话和源码分页筛选',async()=>{
      await page.reload();await page.getByRole('heading',{name:'从来源开始，理解项目。'}).waitFor();await nav('源码浏览');await page.getByRole('button',{name:'下一页',exact:true}).click();await loaded();assert.ok(await page.getByRole('button',{name:'上一页',exact:true}).isEnabled());
      await page.getByLabel('仓库 / 文件前缀',{exact:true}).fill('root/payments');await page.getByRole('button',{name:'筛选来源'}).click();await loaded();await page.waitForFunction(()=>document.querySelectorAll('tbody tr').length===2);assert.equal(await page.locator('tbody tr').count(),2);assert.equal(await page.getByRole('button',{name:'上一页',exact:true}).isEnabled(),false);
      await page.getByRole('button',{name:'root/payments/checkout.ts',exact:true}).click();await page.getByRole('dialog',{name:'来源原文'}).waitFor();await loaded();assert.ok((await page.locator('.code-view').innerText()).includes('<script>'));assert.equal(await page.evaluate(()=>window.__injected),undefined);
      await page.screenshot({path:path.join(directory,'source.png'),fullPage:true});await page.keyboard.press('Escape');assert.equal(await page.getByRole('dialog').count(),0);
    });
    await step('Worker 布局、SVG 键盘选择、一跳与列表',async()=>{
      await nav('代码图探索');await page.locator('.graph-node').first().waitFor();await page.locator('.graph-node').first().focus();await page.keyboard.press('Enter');await page.getByRole('heading',{name:'节点证据'}).waitFor();await page.getByRole('button',{name:'展开此节点一跳'}).click();await loaded();await page.getByRole('button',{name:'取消一跳筛选'}).waitFor();
      await page.screenshot({path:path.join(directory,'graph.png'),fullPage:true});await page.getByRole('button',{name:'节点列表',exact:true}).click();assert.ok(await page.locator('tbody tr').count()>0);await page.getByLabel('图类型').selectOption('semantic');await loaded();assert.ok(await page.locator('tbody tr').count()>0);
    });
    await step('契约声明、范围和原文依据',async()=>{
      await nav('契约关系');await page.getByLabel('资料类型').selectOption('operations');await loaded();assert.equal(await page.locator('tbody tr').count(),1);await page.locator('tbody button').first().click();await page.getByRole('heading',{name:'声明与依据'}).waitFor();await page.getByRole('button',{name:'关闭契约详情'}).click();await page.getByLabel('资料类型').selectOption('http-relations');await loaded();await page.locator('tbody button').first().click();await page.locator('.contract-pair').waitFor();assert.ok((await page.locator('.contract-pair').innerText()).includes('inventory'));assert.ok((await page.locator('.detail-panel .evidence-list').innerText()).includes('Client.java'));
    });
    await step('K 完整历史、恶意文本与来源跳转',async()=>{
      await nav('知识与经验');await page.getByRole('button',{name:'查看 支付金额校验',exact:true}).click();await page.getByRole('button',{name:'查看完整修订历史'}).click();await loaded();assert.equal(await page.locator('.history article').count(),2);assert.equal(await page.evaluate(()=>window.__injected),undefined);
      await page.getByRole('button',{name:'F:root/payments/validation.ts',exact:true}).click();await page.getByRole('dialog').waitFor();await loaded();assert.ok((await page.locator('.code-view').innerText()).includes('validateAmount'));await page.keyboard.press('Escape');
      await page.getByLabel('记忆类型').selectOption('experience');await loaded();await page.getByRole('button',{name:'查看 支付边界排查经验',exact:true}).click();await page.getByText('条件与反例',{exact:true}).click();assert.ok((await page.locator('.detail-panel').innerText()).includes('不可推断真实业务已通过'));
    });
    await step('提案完整预览和已有任务原文',async()=>{
      // React路由切换与请求启动不保证落在networkidle的同一时刻；等待实际按钮，不把暂时空表误判为无提案。
      await nav('整理提案');await page.locator('tbody button').first().waitFor();assert.ok(await page.locator('tbody tr').count()>0);await page.locator('tbody button').first().click();await page.getByText('完整提案、差异与依据',{exact:true}).click();assert.ok((await page.locator('.detail-panel pre').innerText()).includes('sources'));
      await nav('运行记录');await page.getByRole('button',{name:'查看 ask',exact:true}).click();await loaded();assert.ok((await page.locator('.detail-panel').innerText()).includes('validation.ts'));assert.equal(await page.evaluate(()=>window.__injected),undefined);
    });
    await step('登记产物核验下载',async()=>{
      await nav('结果产物');await page.getByRole('button',{name:'查看 report.json',exact:true}).click();await loaded();const [download]=await Promise.all([page.waitForEvent('download'),page.getByRole('button',{name:'下载核验后的文本'}).click()]);await download.saveAs(path.join(directory,'artifact.txt'));assert.ok(fs.readFileSync(path.join(directory,'artifact.txt'),'utf8').includes('<script>'));assert.equal(await page.evaluate(()=>window.__injected),undefined);
    });
    await step('长源码有界片段翻页与重新选范围',async()=>{
      await nav('源码浏览');await page.getByLabel('仓库 / 文件前缀',{exact:true}).fill('root/support/long.ts');await page.getByRole('button',{name:'筛选来源'}).click();await loaded();await page.getByRole('button',{name:'root/support/long.ts',exact:true}).click();await loaded();await page.getByRole('button',{name:'后一段',exact:true}).click();await loaded();await page.waitForFunction(()=>document.querySelector('.source-meta')?.textContent.includes('121'));assert.ok((await page.locator('.code-view').innerText()).includes('教学行 121'));await page.keyboard.press('Escape');
    });
    await step('快速变更筛选取消旧响应，不覆盖新范围',async()=>{
      await nav('项目概览');await nav('源码浏览');let observed;const entered=new Promise(resolve=>{observed=resolve;});
      await page.route('**/ui-api/v1/sources*',async route=>{if(new URL(route.request().url()).searchParams.get('scope')==='root/payments'){observed();await new Promise(resolve=>setTimeout(resolve,300));await route.fulfill({status:401,contentType:'application/json',body:'{"error":"web-session-expired"}'}).catch(()=>{});}else await route.continue();});
      await page.getByLabel('仓库 / 文件前缀',{exact:true}).fill('root/payments');await page.getByRole('button',{name:'筛选来源'}).click();await entered;
      await page.getByLabel('仓库 / 文件前缀',{exact:true}).fill('root/inventory');await page.getByRole('button',{name:'筛选来源'}).click();await page.getByRole('button',{name:'root/inventory/stock.ts',exact:true}).waitFor();await loaded();assert.equal(await page.getByRole('button',{name:'root/payments/checkout.ts',exact:true}).count(),0);assert.equal(await page.locator('.sidebar').count(),1);await page.unroute('**/ui-api/v1/sources*');
    });
    await step('409 保留旧结果并提示，重新加载恢复',async()=>{
      await nav('源码浏览');await page.route('**/ui-api/v1/sources*',route=>route.fulfill({status:409,contentType:'application/json',body:'{"error":"snapshot-changed"}'}));await page.getByRole('button',{name:'刷新来源'}).click();await page.getByRole('alert').filter({hasText:'资料已变化'}).waitFor();assert.ok(await page.locator('tbody tr').count()>0);await page.unroute('**/ui-api/v1/sources*');await page.getByRole('button',{name:'重新加载',exact:true}).click();await loaded();assert.equal(await page.getByRole('alert').count(),0);
    });
    await step('窄屏无页面溢出、键盘导航、401 清除受保护视图',async()=>{
      await page.setViewportSize({width:390,height:844});await nav('项目概览');await page.screenshot({path:path.join(directory,'mobile.png'),fullPage:true});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
      await page.route('**/ui-api/v1/sources*',route=>route.fulfill({status:401,contentType:'application/json',body:'{"error":"web-session-expired"}'}));await nav('源码浏览');await page.getByRole('heading',{name:'连接你的本地项目'}).waitFor();assert.equal(await page.locator('.sidebar').count(),0);await page.unroute('**/ui-api/v1/sources*');
    });
    await step('重新登录与明确退出',async()=>{
      await page.goto(cfg.origin+'/ui/#overview');await loaded();if(await page.getByLabel('本机访问令牌').count())await login();await page.getByRole('button',{name:'退出登录'}).click();await page.getByRole('heading',{name:'连接你的本地项目'}).waitFor();assert.equal(await page.locator('.sidebar').count(),0);
    });
    assert.deepEqual(report.pageErrors,[]);assert.deepEqual(report.externalRequests,[]);report.status='passed';save();
  }catch(error){report.status='failed';report.error=String(error);await page.screenshot({path:path.join(directory,'failure.png'),fullPage:true});fs.writeFileSync(path.join(directory,'failure-dom.txt'),await page.locator('body').innerText());save();throw error;}
  finally{await browser.close();Object.assign(report,await cfg.close());if(report.executorCalls!==0||!report.sourceAndNativeContentAndMtimeUnchanged){report.status='failed';process.exitCode=1;}save();process.stdout.write(JSON.stringify({directory,status:report.status,steps:report.steps.length})+'\n');}
})().catch(async error=>{report.status='failed';report.error=String(error);save();process.stderr.write(String(error)+'\n');process.exitCode=1;});
