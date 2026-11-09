// 合成消息工作台浏览器验收。只读现有v3图，浏览器不触发Java、模型或broker请求。
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { chromium } = require("playwright"), { createWebFixture } = require("./web-fixture.cjs");
const { parseProjectConfig } = require("../dist/project/config"), { buildProjectIndex } = require("../dist/project/index"), { buildContracts } = require("../dist/project/contract-service");
process.chdir(path.resolve(__dirname, "..")); fs.mkdirSync(".local", { recursive: true });
const directory = fs.mkdtempSync(path.resolve(".local", "message-browser-"));
const report = { directory, status: "running", steps: [], pageErrors: [], externalRequests: [] };
const save = () => fs.writeFileSync(path.join(directory, "result.json"), JSON.stringify(report, null, 2) + "\n");
(async () => {
  const fixture = await createWebFixture({ beforeService: async ({ cfg, root }) => {
    fs.writeFileSync(path.join(root, "orders/Publisher.java"), 'package orders; import org.springframework.kafka.core.KafkaTemplate; class Publisher { KafkaTemplate<String,String> sender; void publish(){sender.send("order.created","synthetic-only");} }');
    fs.writeFileSync(path.join(root, "inventory/Listener.java"), 'package inventory; import org.springframework.kafka.annotation.KafkaListener; class Listener { @KafkaListener(topics="order.created",groupId="stock") void receive(String payload){} }');
    cfg.contracts = parseProjectConfig({ ...cfg, contracts: { ...cfg.contracts,
      services: cfg.contracts.services.map(service => ({ ...service, adapters: [...service.adapters, "spring-kafka"] })),
      channels: [{ id: "orders-v1", broker: "main", topic: "order.created", version: "1", repositories: ["root"] }],
      channelBindings: [{ channelId: "orders-v1", serviceId: "orders", direction: "producer", symbol: "orders.Publisher", member: "sender" }, { channelId: "orders-v1", serviceId: "inventory", direction: "consumer", symbol: "inventory.Listener", member: "receive", parameterTypes: ["String"] }],
    } }).contracts;
    await buildProjectIndex(cfg); const built = await buildContracts(cfg); assert.equal(built.graph.version, 3); assert.equal(built.graph.messages.relations.length, 1);
  } });
  let browser;
  try {
    browser = await chromium.launch({ headless: true, ...(process.env.WEB_TEST_BROWSER ? { executablePath: process.env.WEB_TEST_BROWSER } : {}) });
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    page.on("pageerror", error => report.pageErrors.push(String(error)));
    page.on("request", request => { if (!request.url().startsWith(fixture.origin) && !request.url().startsWith("data:")) report.externalRequests.push(request.url()); });
    const loaded = async () => { await page.waitForLoadState("networkidle"); await page.waitForFunction(() => [...document.querySelectorAll(".query-status")].every(node => !node.textContent.includes("正在读取"))); };
    const step = async (name, run) => { await run(); report.steps.push({ name, status: "passed" }); save(); };
    await step("登录后读取消息生产与消费", async () => {
      await page.goto(fixture.origin + "/ui/"); await page.getByLabel("本机访问令牌").fill(fixture.token);
      await page.getByRole("button", { name: "进入工作台 →" }).click(); await page.getByRole("heading", { name: "从来源开始，理解项目。" }).waitFor();
      await page.getByRole("link", { name: "契约关系", exact: true }).click(); await page.getByLabel("资料类型").selectOption("message-endpoints"); await loaded();
      assert.equal(await page.locator("tbody tr").count(), 2); assert.ok((await page.locator("tbody").innerText()).includes("order.created"));
    });
    await step("消息双边来源与静态假设", async () => {
      await page.getByLabel("资料类型").selectOption("message-relations"); await loaded();
      assert.equal(await page.locator("tbody tr").count(), 1); assert.ok((await page.locator("tbody").innerText()).includes("order.created · orders → inventory")); await page.locator("tbody button").first().click();
      await page.locator(".contract-pair").waitFor(); const pair = await page.locator(".contract-pair").innerText();
      assert.ok(pair.includes("生产者") && pair.includes("消费者") && pair.includes("orders") && pair.includes("inventory"));
      const sources = await page.locator(".detail-panel .evidence-list").innerText(); assert.ok(sources.includes("Publisher.java") && sources.includes("Listener.java"));
      assert.equal(await page.locator(".detail-panel .evidence-list button").count(), 2);
      await page.screenshot({ path: path.join(directory, "message-relation.png"), fullPage: true });
    });
    await step("实际源码跳转与范围过滤", async () => {
      await page.locator(".detail-panel .evidence-list button").filter({ hasText: "Publisher.java" }).first().click(); await page.getByRole("dialog", { name: "来源原文" }).waitFor(); await loaded();
      assert.ok((await page.locator(".code-view").innerText()).includes('sender.send("order.created"')); await page.keyboard.press("Escape");
      await page.getByLabel("服务 ID").fill("inventory"); await page.getByRole("button", { name: "筛选契约" }).click(); await loaded();
      assert.equal(await page.locator("tbody tr").count(), 0); await page.getByLabel("资料类型").selectOption("message-endpoints"); await loaded(); assert.equal(await page.locator("tbody tr").count(), 1);
    });
    await step("覆盖/未解析页面与窄屏", async () => {
      await page.getByLabel("资料类型").selectOption("message-coverage"); await loaded(); assert.ok(await page.locator("tbody tr").count() > 0);
      await page.getByLabel("资料类型").selectOption("message-unresolved"); await loaded(); assert.equal(await page.locator("tbody tr").count(), 0);
      await page.setViewportSize({ width: 390, height: 844 }); await page.getByLabel("资料类型").selectOption("message-endpoints"); await loaded();
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await page.screenshot({ path: path.join(directory, "message-mobile.png"), fullPage: true });
    });
    assert.deepEqual(report.pageErrors, []); assert.deepEqual(report.externalRequests, []); report.status = "passed";
  } catch (error) { report.status = "failed"; report.error = String(error); process.exitCode = 1; }
  finally { if (browser) await browser.close(); Object.assign(report, await fixture.close()); if (report.executorCalls !== 0 || !report.sourceAndNativeContentAndMtimeUnchanged) { report.status = "failed"; process.exitCode = 1; } save(); console.log(JSON.stringify({ directory, status: report.status, steps: report.steps.length, error: report.error })); }
})().catch(error => { report.status = "failed"; report.error = String(error); save(); console.error(String(error)); process.exitCode = 1; });
