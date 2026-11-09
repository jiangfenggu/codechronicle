/** WEB-3 任务协议：真实本机 HTTP、原生索引/备份以及可控执行器；不调用真实外部服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { parseProjectConfig } from "./config";
import { startProjectServer } from "./server";
import { buildProjectIndex } from "./index";
import { JobCoordinator } from "./job-coordinator";
import { JobError } from "./job-store";
import { taskSignal } from "../cancellation";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig } from "./types";
const token = "synthetic-web-job-token-at-least-32-chars";
async function fixture(action: (cfg: ProjectConfig, base: string) => Promise<void>, index = true) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-jobs-test-")), previous = process.env.CC_WEB_JOB_TOKEN;
    process.env.CC_WEB_JOB_TOKEN = token;
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const answer=42;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_WEB_JOB_TOKEN", maxQueue: 2, maxJobs: 100, shutdownGraceMs: 0 }, web: { enabled: true, allowTasks: true } });
        if (index)
            await buildProjectIndex(cfg);
        await action(cfg, base);
    }
    finally {
        if (previous === undefined)
            delete process.env.CC_WEB_JOB_TOKEN;
        else
            process.env.CC_WEB_JOB_TOKEN = previous;
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-jobs-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
function client(server: http.Server) {
    const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    let cookie = "", csrf = "";
    const request = (route: string, method = "GET", body?: unknown, custom: Record<string, string> = {}) => new Promise<{
        status: number;
        value: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => {
        const data = body === undefined ? undefined : JSON.stringify(body), req = http.request({ host: "127.0.0.1", port, path: "/ui-api/v1/" + route, method, headers: { Origin: origin, ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}), ...(data === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) }), ...custom } }, res => { const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk)); res.on("end", () => resolve({ status: res.statusCode!, value: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); });
        req.on("error", reject);
        req.end(data);
    });
    return { request, login: async () => { const response = await request("session", "POST", { token }); assert.equal(response.status, 201); cookie = response.headers["set-cookie"]![0]!.split(";")[0]!; csrf = response.value.csrfToken; } };
}
/** 有界轮询只等待指定句柄进入终态，超时不被解释为完成。 */
async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean): Promise<T> { for (let i = 0; i < 300; i++) {
    const value = await read();
    if (done(value))
        return value;
    await new Promise(resolve => setTimeout(resolve, 10));
} throw new Error("test wait timeout"); }
test("Web 默认关闭写入，CSRF/字段/动作先拒绝，任务受理同 ID 同正文只执行一次", () => fixture(async (cfg) => {
    let calls = 0;
    const service = await startProjectServer(cfg, async () => { calls++; return { answer: "synthetic" }; }), c = client(service.server);
    try {
        await c.login();
        const id = randomUUID();
        assert.equal((await c.request("jobs", "POST", { requestId: id, input: { action: "index" } }, { "X-CSRF-Token": "wrong" })).status, 403);
        assert.equal((await c.request("jobs", "POST", { requestId: id, input: { action: "index", shell: "no" } })).status, 400);
        assert.equal((await c.request("jobs", "POST", { requestId: id, input: { action: "develop", requirement: "test" } })).status, 403);
        assert.equal(fs.existsSync(path.join(cfg.output, "service-submissions")), false);
        const accepted = await c.request("jobs", "POST", { requestId: id, input: { action: "index" } });
        assert.equal(accepted.status, 202);
        const second = await c.request("jobs", "POST", { input: { action: "index" }, requestId: id });
        assert.equal(second.value.jobId, accepted.value.jobId);
        assert.equal((await c.request("jobs", "POST", { requestId: id, input: { action: "ask", question: "different" } })).status, 409);
        const done = await until(() => c.request(`submissions/${id}`), r => r.value.status === "complete");
        assert.equal(done.value.status, "complete");
        assert.equal(calls, 1);
        const receipts = fs.readFileSync(path.join(cfg.output, "service-submissions", id + ".json"), "utf8");
        assert.ok(!receipts.includes(token));
        assert.ok(!receipts.includes("synthetic"));
        cfg.web!.allowTasks = false;
        assert.equal((await c.request("jobs", "POST", { requestId: randomUUID(), input: { action: "index" } })).status, 403);
    }
    finally {
        await service.close();
    }
}));
test("同一受理并发提交、队列与持久容量共用，满载仍可查询旧 requestId", () => fixture(async (cfg) => {
    let unblock!: () => void, calls = 0;
    const gate = new Promise<void>(resolve => { unblock = resolve; });
    const service = await startProjectServer(cfg, async () => { calls++; await gate; return null; }), c = client(service.server);
    try {
        await c.login();
        const requestId = randomUUID(), input = { action: "index" };
        const results = await Promise.all(Array.from({ length: 5 }, () => c.request("jobs", "POST", { requestId, input })));
        assert.ok(results.every(row => row.status === 202));
        assert.equal(new Set(results.map(row => row.value.jobId)).size, 1);
        assert.equal(calls, 1);
        for (let i = 0; i < 2; i++)
            assert.equal((await c.request("jobs", "POST", { requestId: randomUUID(), input })).status, 202);
        assert.equal((await c.request("jobs", "POST", { requestId: randomUUID(), input })).status, 429);
        assert.equal((await c.request("jobs", "POST", { requestId, input })).status, 202);
    }
    finally {
        unblock();
        await service.close();
    }
}));
test("排队取消不执行，活动取消仅作用目标任务，保留意图和旧状态枚举", () => fixture(async (cfg) => {
    let calls = 0;
    const service = await startProjectServer(cfg, async () => { calls++; const signal = taskSignal()!; await new Promise<void>((resolve, reject) => { signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }); if (calls > 1)
        resolve(); }); return null; }), c = client(service.server);
    try {
        await c.login();
        const first = await c.request("jobs", "POST", { requestId: randomUUID(), input: { action: "index" } }), second = await c.request("jobs", "POST", { requestId: randomUUID(), input: { action: "index" } });
        assert.equal((await c.request(`jobs/${second.value.jobId}/cancel`, "POST", {})).value.status, "interrupted");
        assert.equal(calls, 1);
        assert.equal((await c.request(`jobs/${first.value.jobId}/cancel`, "POST", {})).status, 200);
        await until(() => c.request(`job?id=${first.value.jobId}`), r => r.value.data.items[0].status === "interrupted");
        assert.equal((await c.request(`jobs/${first.value.jobId}/cancel`, "POST", {})).value.status, "interrupted");
        const third = await c.request("jobs", "POST", { requestId: randomUUID(), input: { action: "index" } });
        await until(() => c.request(`submissions/${third.value.requestId}`), r => r.value.status === "complete");
        assert.equal(calls, 2);
        const saved = JSON.parse(fs.readFileSync(path.join(cfg.output, "service-jobs", first.value.jobId + ".json"), "utf8"));
        assert.equal(saved.control.version, 1);
        assert.equal(saved.control.reason, "user-cancelled");
    }
    finally {
        await service.close();
    }
}));
test("受理后或任务落盘后失败保留 outcome-unknown，同 ID 和重启不会重放", () => fixture(async (cfg) => {
    for (const stage of ["submission-saved", "job-saved"] as const) {
        let calls = 0;
        const coordinator = new JobCoordinator(cfg, async () => { calls++; return null; }, { atStage: at => { if (at === stage)
                throw new Error("synthetic fault"); } });
        coordinator.load();
        const requestId = randomUUID();
        await assert.rejects(() => coordinator.submit(requestId, { action: "index" }));
        assert.equal(coordinator.inspect(requestId).status, "outcome-unknown");
        const again = await coordinator.submit(requestId, { action: "index" });
        assert.equal(again.status, "outcome-unknown");
        assert.equal(calls, 0);
        coordinator.stop();
        await coordinator.drain();
        const restart = new JobCoordinator(cfg, async () => { calls++; return null; });
        restart.load();
        assert.equal(restart.inspect(requestId).status, stage === "job-saved" ? "interrupted" : "outcome-unknown");
        await restart.submit(requestId, { action: "index" });
        assert.equal(calls, 0);
        restart.stop();
        await restart.drain();
    }
}));
test("running 保存边界失败不调用执行器，完成记录保存失败不向后续任务放行", () => fixture(async (cfg) => {
    let calls = 0;
    const coordinator = new JobCoordinator(cfg, async () => { calls++; return null; }, { atStage: stage => { if (stage === "job-running")
            throw new Error("before executor"); } });
    coordinator.load();
    const view = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => coordinator.inspect(view.requestId), row => row.status === "failed");
    assert.equal(calls, 0);
    coordinator.stop();
    await coordinator.drain();
    const failing = new JobCoordinator(cfg, async () => { calls++; return null; }, { atStage: stage => { if (stage === "job-finished")
            throw new Error("after persisted"); } });
    failing.load();
    const accepted = await failing.submit(randomUUID(), { action: "index" });
    await until(() => failing.isStopping(), value => value);
    assert.equal(failing.inspect(accepted.requestId).status, "complete");
    await assert.rejects(() => failing.submit(randomUUID(), { action: "index" }), (e: JobError) => e.status === 503);
    await assert.rejects(() => failing.drain());
}));
test("空项目首个显式任务初始化稳定身份；多个新请求不会因 fallback 身份变化失效", () => fixture(async (cfg) => {
    const service = await startProjectServer(cfg), c = client(service.server);
    try {
        await c.login();
        assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/project-identity.json")), false);
        for (let i = 0; i < 2; i++) {
            const accepted = await c.request("jobs", "POST", { requestId: randomUUID(), input: { action: "index" } });
            assert.equal(accepted.status, 202);
            await until(() => c.request(`submissions/${accepted.value.requestId}`), r => r.value.status === "complete");
        }
    }
    finally {
        await service.close();
    }
}, false));
test("受理/任务篡改、硬链接、JSON null 与项目变化只读拒绝，不覆盖损坏证据", () => fixture(async (cfg, base) => {
    const coordinator = new JobCoordinator(cfg, async () => null);
    coordinator.load();
    const receipt = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => coordinator.inspect(receipt.requestId), r => r.status === "complete");
    const file = path.join(cfg.output, "service-submissions", receipt.requestId + ".json"), before = fs.readFileSync(file);
    fs.appendFileSync(file, " ");
    assert.throws(() => coordinator.inspect(receipt.requestId), (e: JobError) => e.code === "job-file-changed");
    fs.writeFileSync(file, before);
    fs.linkSync(file, path.join(base, "alias.json"));
    assert.throws(() => coordinator.inspect(receipt.requestId));
    fs.unlinkSync(path.join(base, "alias.json"));
    fs.writeFileSync(file, "null");
    assert.throws(() => coordinator.inspect(receipt.requestId));
    fs.writeFileSync(file, before);
    const identity = path.join(cfg.output, "knowledge/project-identity.json"), raw = JSON.parse(fs.readFileSync(identity, "utf8"));
    raw.id = "another-project";
    fs.writeFileSync(identity, JSON.stringify(raw));
    await assert.rejects(() => coordinator.submit(randomUUID(), { action: "index" }));
    coordinator.stop();
    await coordinator.drain();
}));
test("受理与取消历史进入保护闭包和备份恢复，缺任务保留未知而非伪造成功", () => fixture(async (cfg, base) => {
    const coordinator = new JobCoordinator(cfg, async () => null);
    coordinator.load();
    const receipt = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => coordinator.inspect(receipt.requestId), r => r.status === "complete");
    coordinator.stop();
    await coordinator.drain();
    const interrupted = new JobCoordinator(cfg, async () => null, { atStage: stage => { if (stage === "submission-saved")
            throw new Error("crash"); } });
    interrupted.load();
    const unknownId = randomUUID();
    await assert.rejects(() => interrupted.submit(unknownId, { action: "index" }));
    interrupted.stop();
    await interrupted.drain();
    const inspected = inspectProjectStorage(cfg);
    assert.equal(inspected.closure.complete, true, JSON.stringify(inspected.blockers));
    assert.ok(inspected.references.some(row => row.reason === "web-submission-task"));
    assert.ok(inspected.files.filter(file => file.path.startsWith("service-submissions/")).every(file => file.protected));
    const config = path.join(base, "config.json");
    fs.writeFileSync(config, JSON.stringify(cfg));
    const plan = planProjectBackup({ config, kind: "authority", output: path.join(base, "plan") }), backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, "backup") });
    const restore = planProjectRestore({ backup: backup.directory, output: path.join(base, "restore-plan") }), restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(base, "restored") });
    let replay = 0;
    const reader = new JobCoordinator({ ...cfg, output: restored.directory }, async () => { replay++; return null; });
    reader.load();
    assert.equal(reader.inspect(receipt.requestId).status, "complete");
    assert.equal(reader.inspect(unknownId).status, "outcome-unknown");
    assert.equal(replay, 0);
    reader.stop();
    await reader.drain();
}));
test("Web 与 Bearer 共用一个 worker，取消排队任务不影响另一入口且持久配额不能绕过", () => fixture(async (cfg) => {
    cfg.server!.maxJobs = 3;
    let release!: () => void, calls = 0;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const coordinator = new JobCoordinator(cfg, async () => { calls++; await gate; return null; });
    coordinator.load();
    const legacy = coordinator.submitLegacy({ action: "index" });
    coordinator.kick();
    try {
        const web = await coordinator.submit(randomUUID(), { action: "ask", question: "中文\n\"多字节" });
        assert.equal(calls, 1);
        assert.equal(coordinator.cancel(web.jobId).status, "interrupted");
        assert.equal(coordinator.read(legacy.id)!.status, "running");
        coordinator.submitLegacy({ action: "index" });
        await assert.rejects(() => coordinator.submit(randomUUID(), { action: "index" }), (e: JobError) => e.code === "job-capacity");
        assert.equal((await coordinator.submit(web.requestId, { action: "ask", question: "中文\n\"多字节" })).jobId, web.jobId);
    }
    finally {
        release();
        coordinator.stop();
        await coordinator.drain();
    }
}));
test("实际序列化字节预算、重复/未知请求字段及取消正文拒绝，不创建受理文件", () => fixture(async (cfg) => {
    cfg.server!.maxBodyBytes = 256;
    const service = await startProjectServer(cfg, async () => null), c = client(service.server);
    try {
        await c.login();
        const requestId = randomUUID();
        assert.equal((await c.request("jobs", "POST", { requestId, input: { action: "ask", question: "中文🙂".repeat(50) } })).status, 413);
        assert.equal((await c.request("jobs", "POST", { requestId, input: { action: "index" }, actor: "admin" })).status, 400);
        assert.equal((await c.request(`jobs/${randomUUID()}/cancel`, "POST", { all: true })).status, 400);
        assert.equal(fs.existsSync(path.join(cfg.output, "service-submissions")), false);
        assert.equal((await c.request("submissions/" + requestId)).status, 404);
    }
    finally {
        await service.close();
    }
}));
test("中断受理记录的缺任务可备份，已有任务与不同受理绑定则阻断保护闭包", () => fixture(async (cfg) => {
    const coordinator = new JobCoordinator(cfg, async () => null);
    coordinator.load();
    const view = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => coordinator.inspect(view.requestId), row => row.status === "complete");
    coordinator.stop();
    await coordinator.drain();
    const target = path.join(cfg.output, "service-jobs", view.jobId + ".json"), job = JSON.parse(fs.readFileSync(target, "utf8"));
    job.submission.requestHash = "0".repeat(64);
    fs.writeFileSync(target, JSON.stringify(job));
    const report = inspectProjectStorage(cfg);
    assert.equal(report.closure.complete, false);
    assert.ok(report.blockers.some(value => value.includes("service-submissions")));
}));
test("运行中任务文件被外部改变时不覆盖；最终保存失败停止受理并保留不确定记录", () => fixture(async (cfg) => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const coordinator = new JobCoordinator(cfg, async () => { await gate; return { answer: "must-not-overwrite" }; });
    coordinator.load();
    const view = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => coordinator.inspect(view.requestId), row => row.status === "running");
    const file = path.join(cfg.output, "service-jobs", view.jobId + ".json"), body = fs.readFileSync(file, "utf8") + " ";
    fs.writeFileSync(file, body);
    release();
    await until(() => coordinator.isStopping(), value => value);
    await assert.rejects(() => coordinator.drain());
    assert.equal(fs.readFileSync(file, "utf8"), body);
    const restarted = new JobCoordinator(cfg, async () => { throw new Error("must-not-replay"); });
    restarted.load();
    assert.equal(restarted.inspect(view.requestId).status, "interrupted");
    restarted.stop();
    await restarted.drain();
}));
test("取消意图落盘后故障仍传播取消，重复取消不能再执行任务", () => fixture(async (cfg) => {
    let aborted = false, calls = 0;
    const coordinator = new JobCoordinator(cfg, async () => { calls++; const signal = taskSignal()!; await new Promise<void>((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(new Error("cancel")); }, { once: true })); return null; }, { atStage: stage => { if (stage === "cancel-saved")
            throw new Error("response lost"); } });
    coordinator.load();
    const view = await coordinator.submit(randomUUID(), { action: "index" });
    await until(() => calls, value => value === 1);
    assert.throws(() => coordinator.cancel(view.jobId));
    await until(() => coordinator.inspect(view.requestId), row => row.status === "interrupted");
    assert.equal(aborted, true);
    assert.equal(coordinator.cancel(view.jobId).status, "interrupted");
    assert.equal(calls, 1);
    coordinator.stop();
    await coordinator.drain();
}));

test("重启时受理收据被移走但原任务仍在，同 requestId 不能创建第二个任务",()=>fixture(async(cfg,base)=>{
    const coordinator=new JobCoordinator(cfg,async()=>null);coordinator.load();const view=await coordinator.submit(randomUUID(),{action:"index"});await until(()=>coordinator.inspect(view.requestId),row=>row.status==="complete");coordinator.stop();await coordinator.drain();
    fs.renameSync(path.join(cfg.output,"service-submissions",view.requestId+".json"),path.join(base,"saved-receipt.json"));let replay=0;
    const restart=new JobCoordinator(cfg,async()=>{replay++;return null;});restart.load();await assert.rejects(()=>restart.submit(view.requestId,{action:"index"}),(e:JobError)=>e.code==="submission-receipt-missing");assert.equal(replay,0);restart.stop();await restart.drain();
}));

// 已建立身份被删除属于损坏；提交不得通过初始化新 ID 自动修复它。
test("既有身份消失后写任务拒绝且不重新创建身份",()=>fixture(async(cfg,base)=>{
  const coordinator=new JobCoordinator(cfg,async()=>null);coordinator.load();
  const identity=path.join(cfg.output,"knowledge/project-identity.json");fs.renameSync(identity,path.join(base,"identity.saved.json"));
  await assert.rejects(()=>coordinator.submit(randomUUID(),{action:"index"}),(error:JobError)=>error.code==="submission-project-changed");assert.equal(fs.existsSync(identity),false);coordinator.stop();await coordinator.drain();
}));

test("执行器微任务开始前停止也不会启动外部动作",()=>fixture(async cfg=>{
  let calls=0;const coordinator=new JobCoordinator(cfg,async()=>{calls++;return null;});coordinator.load();
  const job=coordinator.submitLegacy({action:"index"});coordinator.kick();coordinator.stop();coordinator.abortActive();await coordinator.drain();
  assert.equal(calls,0);assert.equal(coordinator.read(job.id)!.status,"interrupted");
}));
