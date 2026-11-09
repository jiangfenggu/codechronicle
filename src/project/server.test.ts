import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { fetch } from "undici";
import { parseProjectConfig } from "./config";
import { startProjectServer } from "./server";
import { parseServerConfig } from "./server-config";
import type { JobInput } from "./service-actions";
import { run } from "../exec";

async function fixture(action: (cfg: ReturnType<typeof parseProjectConfig>) => Promise<void>) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-service-"));
  const env = "CC_SERVICE_TEST_TOKEN", prev = process.env[env]; process.env[env] = "synthetic-test-token-at-least-32-characters";
  try {
    const root = path.join(temp, "source"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "app.ts"), "export const x = 1;\n");
    await action(parseProjectConfig({ root, output: path.join(temp, "out"), server: { tokenEnv: env, port: 0, maxQueue: 1, maxBodyBytes: 256 } }));
  } finally {
    if (prev === undefined) delete process.env[env]; else process.env[env] = prev;
    assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("cc-service-")); fs.rmSync(temp, { recursive: true, force: true });
  }
}

function client(service: Awaited<ReturnType<typeof startProjectServer>>) {
  const base = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
  return async (route: string, body?: unknown, authenticated = true) => fetch(base + route, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { "Content-Type": "application/json", ...(authenticated ? { Authorization: `Bearer ${process.env.CC_SERVICE_TEST_TOKEN}` } : {}) },
  });
}

test("服务关闭在宽限期后取消活动命令，落盘中断状态并释放服务锁", async () => fixture(async (cfg) => {
  cfg.server!.shutdownGraceMs = 0;
  const service = await startProjectServer(cfg, async () => run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 60000 }));
  const get = client(service);
  const submitted = await (await get("/v1/jobs", { action: "index" })).json() as { id: string };
  await service.close();
  const job = JSON.parse(fs.readFileSync(path.join(cfg.output, "service-jobs", submitted.id + ".json"), "utf8"));
  assert.equal(job.status, "interrupted");
  assert.equal(fs.existsSync(path.join(cfg.output, "service-jobs/.service.lock")), false);
}));

async function terminal(get: ReturnType<typeof client>, id: string) {
  for (let i = 0; i < 200; i++) {
    const job = await (await get("/v1/jobs/" + id)).json() as any;
    if (!["queued", "running"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("job did not finish");
}

test("HTTP服务鉴权、字段白名单、容量、结果脱敏和单工作线程", async () => fixture(async (cfg) => {
  let unblock!: () => void, calls = 0;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  const inputs: JobInput[] = [];
  const service = await startProjectServer(cfg, async (input) => {
    calls++; inputs.push(input); await gate;
    if (input.action === "ask") throw new Error("private-provider-key-and-model");
    return { ok: true };
  });
  const get = client(service);
  try {
    assert.equal((await get("/health", undefined, false)).status, 200);
    assert.equal((await get("/v1/capabilities", undefined, false)).status, 401);
    const cap = await (await get("/v1/capabilities")).json() as any; assert.equal(cap.actions.includes("develop"), false);
    const badType = await fetch(`http://127.0.0.1:${(service.server.address() as AddressInfo).port}/v1/jobs`, {
      method: "POST", headers: { Authorization: `Bearer ${process.env.CC_SERVICE_TEST_TOKEN}`, "Content-Type": "application/jsonp" }, body: '{"action":"index"}',
    }); assert.equal(badType.status, 415); await badType.arrayBuffer();
    assert.equal((await get("/v1/jobs", { action: "sync" })).status, 403);
    assert.equal((await get("/v1/jobs", { action: "index", config: "private-path" })).status, 400);
    assert.equal((await get("/v1/jobs", { action: "ask" })).status, 400);
    assert.equal((await get("/v1/jobs", { action: "ask", question: "x".repeat(1000) })).status, 413);
    const first = await get("/v1/jobs", { action: "index" }); assert.equal(first.status, 202);
    const id1 = (await first.json() as any).id;
    const second = await get("/v1/jobs", { action: "ask", question: "sample" }); assert.equal(second.status, 202);
    const id2 = (await second.json() as any).id;
    assert.equal((await get("/v1/jobs", { action: "index" })).status, 429); assert.equal(calls, 1);
    unblock();
    assert.equal((await terminal(get, id1)).status, "complete");
    const failed = await terminal(get, id2); assert.equal(failed.status, "failed"); assert.equal(JSON.stringify(failed).includes("private-provider"), false);
    assert.equal(calls, 2); assert.equal(inputs[1]?.question, "sample");
    assert.equal((await get("/v1/jobs/" + randomUUID())).status, 404);
    await assert.rejects(startProjectServer(cfg), /占用/);
  } finally { unblock(); await service.close(); }
}));

test("真实HTTP索引任务贯通核心并持久化结果；重启不会重放未完成任务", async () => fixture(async (cfg) => {
  const service = await startProjectServer(cfg); const get = client(service);
  let id: string;
  try {
    const submitted = await (await get("/v1/jobs", { action: "index" })).json() as any; id = submitted.id;
    const done = await terminal(get, id); assert.equal(done.status, "complete"); assert.equal(done.result.files, 1);
  } finally { await service.close(); }
  const interrupted = randomUUID();
  fs.writeFileSync(path.join(cfg.output, "service-jobs", interrupted + ".json"), JSON.stringify({ id: interrupted, action: "index", status: "running", createdAt: new Date().toISOString() }));
  let reruns = 0;
  const restarted = await startProjectServer(cfg, async () => { reruns++; return null; }); const again = client(restarted);
  try {
    assert.equal((await (await again("/v1/jobs/" + id!)).json() as any).status, "complete");
    assert.equal((await (await again("/v1/jobs/" + interrupted)).json() as any).status, "interrupted");
    assert.equal(reruns, 0);
  } finally { await restarted.close(); }
}));

test("服务启动拒绝缺失令牌和不支持的配置，失败释放服务锁", async () => fixture(async (cfg) => {
  for (const raw of [{ tokenEnv: "KEY", token: "bad" }, { tokenEnv: "KEY", host: "host.example" }, { tokenEnv: "KEY", allowedActions: ["shell"] }]) assert.throws(() => parseServerConfig(raw));
  const token = process.env.CC_SERVICE_TEST_TOKEN; delete process.env.CC_SERVICE_TEST_TOKEN;
  await assert.rejects(startProjectServer(cfg), /令牌/); process.env.CC_SERVICE_TEST_TOKEN = token;
  fs.mkdirSync(path.join(cfg.output, "service-jobs"), { recursive: true }); const id = randomUUID();
  const broken = path.join(cfg.output, "service-jobs", id + ".json"); fs.writeFileSync(broken, 'private-state-marker{broken-json');
  await assert.rejects(startProjectServer(cfg), (e: Error) => !e.message.includes("private-state-marker") && /JSON/.test(e.message));
  assert.equal(fs.existsSync(path.join(cfg.output, "service-jobs", ".service.lock")), false);
  fs.unlinkSync(broken);
  const service = await startProjectServer(cfg); await service.close(); await service.close();
}));

test("HTTP问答使用任务路由模型完成补读与证据回答，不需要Pi", async () => fixture(async (cfg) => {
  cfg.models = { test: { command: process.execPath, args: ["-e", "let p='';process.stdin.on('data',c=>p+=c);process.stdin.on('end',()=>process.stdout.write(JSON.stringify(p.includes('为回答问题选择补读文件')?{readFiles:[]}:{answer:'x is 1',evidence:['F:root/app.ts'],uncertainties:[]})))"], timeoutMs: 10000 } };
  cfg.modelRouting = { ask: "test" };
  const service = await startProjectServer(cfg); const get = client(service);
  try {
    const submitted = await (await get("/v1/jobs", { action: "ask", question: "What does app export?" })).json() as any;
    const answer = await terminal(get, submitted.id); assert.equal(answer.status, "complete");
    assert.match(answer.result, /x is 1/); assert.match(answer.result, /F:root\/app.ts/);
  } finally { await service.close(); }
}));

test("关闭服务中断等待任务并等待当前任务完成；过大结果不持久化", async () => fixture(async (cfg) => {
  cfg.server!.maxResultBytes = 1024;
  let unblock!: () => void; const gate = new Promise<void>((resolve) => { unblock = resolve; });
  let calls = 0;
  const service = await startProjectServer(cfg, async () => { calls++; await gate; return "x".repeat(2000); }); const get = client(service);
  try {
    const first = await (await get("/v1/jobs", { action: "index" })).json() as any;
    const second = await (await get("/v1/jobs", { action: "index" })).json() as any;
    const closing = service.close(); unblock(); await closing;
    const read = (id: string) => JSON.parse(fs.readFileSync(path.join(cfg.output, "service-jobs", id + ".json"), "utf8"));
    assert.equal(read(first.id).status, "failed"); assert.equal(read(first.id).result, undefined);
    assert.equal(read(second.id).status, "interrupted"); assert.equal(calls, 1);
  } finally { unblock(); await service.close(); }
}));
