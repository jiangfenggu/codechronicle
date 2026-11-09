/** Web E2/E3 合成验收：原生生产器登记缓存、真实批准/隔离/恢复、实际文件与 HTTP，无外部模型。 */
import { test, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger } from "./domain-store";
import { hash } from "./paths";
import { projectIdentity } from "./identity";
import { writeCacheFile } from "./cache-storage";
import { recordNewMemoryCache } from "./cache-manifest-store";
import { embeddingNamespaceParts, embeddingProductionHash } from "./cache-producer-proof";
import { inspectCacheMaintenance } from "./retained-reference-closure";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { WebCacheCommands } from "./web-cache-commands";
import { ProjectQueryService } from "./query-service";
import { CacheWebStore, inspectCacheWebMetadata } from "./cache-web-store";
import { parseCacheWebInput, cacheWebHash } from "./cache-web-validation";
import { startProjectServer } from "./server";
import { JobError } from "./job-store";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { ProjectConfig } from "./types";
import type { CacheWebHooks, CacheWebAction, CacheWebInput, CacheWebAccepted } from "./cache-web-types";
async function fixture(action: (cfg: ProjectConfig, base: string, relative: string) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-cache-test-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "main.ts"), "export const value=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "out"), server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_CACHE_WEB_TOKEN", allowedActions: ["index", "cache-plan"] }, web: { enabled: true, allowTasks: true, allowReview: true, allowApply: true }, cacheMaintenance: { enabled: true, allowQuarantine: true }, rag: { embedding: { baseUrl: "http://127.0.0.1:1/v1", model: "synthetic-vector" } } });
        await buildProjectIndex(cfg);
        saveKnowledgeLedger(cfg, { version: 2, revisions: [], appliedOperations: [] });
        const parts = embeddingNamespaceParts(cfg.rag!.embedding!, `memory-v1:${projectIdentity(cfg)}`), key = hash("synthetic cache"), relative = `rag/vectors/${hash(JSON.stringify(parts))}/${key}.json`;
        writeCacheFile(cfg.output, relative, JSON.stringify({ hash: key, vector: [1, 0] }));
        assert.ok(recordNewMemoryCache(cfg, relative, embeddingProductionHash(parts, 2), [{ kind: "query", reference: null, hash: key }]));
        await action(cfg, base, relative);
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-cache-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const f = path.join(row.parentPath, row.name); return [path.relative(root, f), hash(fs.readFileSync(f)), fs.statSync(f).mtimeMs]; }).sort();
const service = (cfg: ProjectConfig, hooks: CacheWebHooks = {}) => new WebCacheCommands(cfg, new Map(), () => false, hooks);
async function plan(g: WebCacheCommands) { const view = await g.run("cache-plan", { requestId: randomUUID() }); assert.equal(view.status, "recorded", JSON.stringify(view)); return view.native as {
    id: string;
    planHash: string;
    approvalHash: string;
}; }
async function approve(g: WebCacheCommands) { const planned = await plan(g), view = await g.run("cache-review", { requestId: randomUUID(), id: planned.id, planHash: planned.planHash, decision: "accept", note: "合成测试人工核对" }); assert.equal(view.status, "recorded", JSON.stringify(view)); return view.native as {
    id: string;
    planHash: string;
    approvalHash: string;
}; }
test("原生批准和 Web 自身管理日志不改变审批快照，隔离/恢复闭环保留源码与账本", () => fixture(async (cfg, _base, relative) => {
    const g = service(cfg), before = inspectCacheMaintenance(cfg);
    assert.equal(before.complete, true, before.blockers.join());
    const source = snapshot(cfg.root), ledger = fs.readFileSync(path.join(cfg.output, "knowledge/domain.json"));
    const a = await approve(g), after = inspectCacheMaintenance(cfg);
    assert.equal(after.complete, true, after.blockers.join());
    assert.equal(after.snapshotHash, before.snapshotHash);
    const request = { requestId: randomUUID(), id: a.id, planHash: a.planHash, approvalHash: a.approvalHash, operationId: a.id };
    const applied = await g.run("cache-apply", request);
    assert.equal(applied.status, "recorded", JSON.stringify(applied));
    assert.equal(fs.existsSync(path.join(cfg.output, relative)), false);
    const native = applied.native as {
        bindingHash: string;
        status: string;
        actual: {
            state: string;
        }[];
    };
    assert.equal(native.status, "complete");
    assert.equal(native.actual[0]!.state, "target");
    const quarantined = snapshot(cfg.output);
    await g.run("cache-apply", request);
    g.inspect(request.requestId);
    assert.deepEqual(snapshot(cfg.output), quarantined);
    const restored = await g.run("cache-restore", { requestId: randomUUID(), operationId: a.id, bindingHash: native.bindingHash });
    assert.equal(restored.status, "recorded", JSON.stringify(restored));
    assert.equal((restored.native as typeof native).actual[0]!.state, "source");
    assert.deepEqual(snapshot(cfg.root), source);
    assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/domain.json")), ledger);
}));
test("管理区只允许固定结构，任意正文/引用/额外文件不能借排除绕过保护", () => fixture(async (cfg, _base, relative) => {
    const g = service(cfg), a = await approve(g), root = path.join(cfg.output, "maintenance/cache-web"), id = fs.readdirSync(root)[0]!, target = path.join(root, id, "accepted.json"), bytes = fs.readFileSync(target), raw = JSON.parse(bytes.toString());
    raw.extra = relative;
    fs.writeFileSync(target, JSON.stringify(raw));
    assert.equal(inspectCacheMaintenance(cfg).complete, false);
    fs.writeFileSync(target, bytes);
    fs.writeFileSync(path.join(root, id, "hidden.txt"), relative);
    assert.equal(inspectCacheMaintenance(cfg).complete, false);
    fs.unlinkSync(path.join(root, id, "hidden.txt"));
    const record = await g.run("cache-apply", { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash });
    assert.equal(record.status, "recorded");
}));
for (const changed of ["reference", "task", "other-command"] as const)
    test(`批准后新增 ${changed} 仍使计划过期，不自动重绑`, () => fixture(async (cfg, _base, relative) => {
        const g = service(cfg), a = await approve(g);
        if (changed === "reference")
            fs.appendFileSync(path.join(cfg.output, "curated.md"), "\n" + relative);
        else {
            const prefix = changed === "task" ? "service-jobs" : "service-commands";
            fs.mkdirSync(path.join(cfg.output, prefix), { recursive: true });
            fs.writeFileSync(path.join(cfg.output, prefix, "new.json"), "{}");
        }
        const result = await g.run("cache-apply", { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash });
        assert.equal(result.status, "outcome-unknown");
        assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
        assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/quarantine", a.id)), false);
    }));
test("无 Web 原生 CLI 计划默认算法保留；启动服务新增锁使旧计划失效", () => fixture(async (cfg, _base, relative) => {
    const p = await planCacheMaintenance(cfg), a = await reviewCacheMaintenance(cfg, { id: p.plan.id, expectedHash: p.planHash, decision: "accept", note: "CLI synthetic" }), old = process.env.CC_CACHE_WEB_TOKEN;
    process.env.CC_CACHE_WEB_TOKEN = "synthetic-cache-web-token-32-characters";
    const running = await startProjectServer(cfg);
    try {
        const result = await service(cfg).run("cache-apply", { requestId: randomUUID(), id: p.plan.id, operationId: p.plan.id, planHash: p.planHash, approvalHash: a.reviews.at(-1)!.approvalHash });
        assert.equal(result.status, "outcome-unknown");
        assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
    }
    finally {
        await running.close();
        if (old === undefined)
            delete process.env.CC_CACHE_WEB_TOKEN;
        else
            process.env.CC_CACHE_WEB_TOKEN = old;
    }
}));
test("只读查询保存计划和选定实际状态，不触发全库扫描/写锁，分页变化拒绝", () => fixture(async (cfg) => {
    const g = service(cfg), a = await approve(g), query = new ProjectQueryService(cfg);
    const scan = mock.method(require("./retained-reference-closure"), "inspectCacheMaintenance", () => { throw new Error("GET must not scan"); });
    try {
        const before = snapshot(cfg.output);
        const list = await query.query("cache-plans");
        assert.equal(list.coverage.total, 1);
        assert.equal((list.data as {
            currentness: string;
        }).currentness, "not-evaluated");
        assert.deepEqual(snapshot(cfg.output), before);
    }
    finally {
        scan.mock.restore();
    }
    const result = await g.run("cache-apply", { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash });
    assert.equal(result.status, "recorded");
    const before = snapshot(cfg.output);
    assert.equal((await query.query("cache-operations")).coverage.total, 1);
    const detailed = await query.query("cache-operations", { id: a.id });
    assert.equal((detailed.data as any).items[0].actual[0].state, "target");
    assert.deepEqual(snapshot(cfg.output), before);
    await assert.rejects(() => query.query("cache-plans", {}, { beforeVerify: () => fs.appendFileSync(path.join(cfg.output, "maintenance/cache-plans", a.id + ".json"), " ") }));
}));
test("受理和原生返回后中断不自动重复审核/移动，隔离仍可只读发现真实状态", () => fixture(async (cfg) => {
    for (const stage of ["accepted", "running"] as const) {
        const g = service(cfg, { atStage: point => { if (point === stage)
                throw new Error("crash"); } }), request = { requestId: randomUUID() };
        await assert.rejects(() => g.run("cache-plan", request));
        const restarted = service(cfg);
        assert.equal(restarted.inspect(request.requestId).status, "outcome-unknown");
        assert.equal((await restarted.run("cache-plan", request)).status, "outcome-unknown");
    }
    const a = await approve(service(cfg)), request = { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash }, g = service(cfg, { atStage: stage => { if (stage === "native-returned")
            throw new Error("lost result"); } });
    await assert.rejects(() => g.run("cache-apply", request));
    const before = snapshot(cfg.output), reader = service(cfg);
    assert.equal((reader.inspect(request.requestId).native as any).actual[0].state, "target");
    await reader.run("cache-apply", request);
    assert.deepEqual(snapshot(cfg.output), before);
}));
test("恢复遇到独立新缓存保留双方并报告冲突，同 requestId 不反复恢复", () => fixture(async (cfg, _base, relative) => {
    const g = service(cfg), a = await approve(g), apply = await g.run("cache-apply", { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash }), binding = (apply.native as any).bindingHash;
    fs.writeFileSync(path.join(cfg.output, relative), "new cache");
    const input = { requestId: randomUUID(), operationId: a.id, bindingHash: binding }, restored = await g.run("cache-restore", input);
    assert.equal((restored.native as any).status, "conflict");
    assert.equal(fs.readFileSync(path.join(cfg.output, relative), "utf8"), "new cache");
    assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/quarantine", a.id, "files", relative)), true);
    const before = snapshot(cfg.output);
    await g.run("cache-restore", input);
    assert.deepEqual(snapshot(cfg.output), before);
}));
test("显式权限、白名单与精确 DTO 不接受强制覆盖，错误操作不会写受理目录", () => fixture(async (cfg) => {
    for (const patch of [() => { cfg.web!.allowTasks = false; }, () => { cfg.web!.allowTasks = true; cfg.server!.allowedActions = ["index"]; }, () => { cfg.server!.allowedActions = ["cache-plan"]; cfg.cacheMaintenance!.enabled = false; }]) {
        patch();
        await assert.rejects(() => service(cfg).run("cache-plan", { requestId: randomUUID() }));
        assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/cache-web")), false);
    }
    for (const action of ["cache-plan", "cache-review", "cache-apply", "cache-restore"] as CacheWebAction[])
        assert.throws(() => parseCacheWebInput(action, { requestId: randomUUID(), force: true }));
}));
test("同请求并发、不同正文冲突与扫描期间管理记录变化都保留明确状态", () => fixture(async (cfg) => {
    const g = service(cfg), input = { requestId: randomUUID() }, views = await Promise.all([g.run("cache-plan", input), g.run("cache-plan", input)]);
    assert.equal(views[0]!.requestId, views[1]!.requestId);
    assert.equal(fs.readdirSync(path.join(cfg.output, "maintenance/cache-plans")).length, 1);
    const a = views.find(view => view.native)?.native as any;
    const review: CacheWebInput = { requestId: randomUUID(), id: a.id, planHash: a.planHash, decision: "accept", note: "test" };
    await g.run("cache-review", review);
    await assert.rejects(() => g.run("cache-review", { ...review, note: "other" }), (e: JobError) => e.status === 409);
    const id = randomUUID(), accepted: CacheWebAccepted = { version: 1, kind: "cache-web-accepted", projectId: projectIdentity(cfg), requestId: id, action: "cache-plan", requestHash: cacheWebHash("cache-plan", { requestId: id }), createdAt: new Date().toISOString(), target: { id: null, planHash: null, approvalHash: null, bindingHash: null, decision: null } };
    assert.equal(inspectCacheMaintenance(cfg, () => { new CacheWebStore(cfg.output, accepted.projectId).reserve(accepted); }).complete, false);
}));
test("缓存Web元数据计入读取/数量预算，损坏日志不能以空结果绕过", () => fixture(async (cfg) => {
    await plan(service(cfg));
    assert.throws(() => inspectCacheWebMetadata(cfg.output, projectIdentity(cfg), 1, 100));
    const id = fs.readdirSync(path.join(cfg.output, "maintenance/cache-web"))[0]!, file = path.join(cfg.output, "maintenance/cache-web", id, "result.json");
    fs.writeFileSync(file, "null");
    assert.equal(inspectCacheMaintenance(cfg).complete, false);
}));
test("完整缓存命令/原生隔离进入备份闭包，新目录恢复只读不移动", () => fixture(async (cfg, base) => {
    const g = service(cfg), a = await approve(g), request = { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash };
    await g.run("cache-apply", request);
    const storage = inspectProjectStorage(cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    const config = path.join(base, "config.json");
    fs.writeFileSync(config, JSON.stringify(cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(base, "plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(base, "restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(base, "restored") });
    const r = service({ ...cfg, output: restored.directory }), before = snapshot(restored.directory);
    assert.equal((r.inspect(request.requestId).native as any).status, "complete");
    assert.deepEqual(snapshot(restored.directory), before);
}));
test("真实HTTP服务窗口内规划/批准/隔离/恢复，CSRF与白名单不被cache-plan绕过", () => fixture(async (cfg, _base, relative) => {
    const old = process.env.CC_CACHE_WEB_TOKEN;
    process.env.CC_CACHE_WEB_TOKEN = "synthetic-http-cache-token-32-characters";
    let executions = 0;
    const running = await startProjectServer(cfg, async () => { executions++; throw new Error("must not execute"); }), port = (running.server.address() as AddressInfo).port, origin = "http://127.0.0.1:" + port;
    let cookie = "", csrf = "";
    const request = (url: string, body?: unknown, headers: Record<string, string> = {}) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const text = body === undefined ? undefined : JSON.stringify(body), req = http.request({ host: "127.0.0.1", port, path: url, method: body === undefined ? "GET" : "POST", headers: { Origin: origin, ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}), ...(text ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}), ...headers } }, res => { const chunks: Buffer[] = []; res.on("data", v => chunks.push(v)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); }); req.on("error", reject); req.end(text); });
    try {
        const login = await request("/ui-api/v1/session", { token: process.env.CC_CACHE_WEB_TOKEN });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        assert.equal((await request("/ui-api/v1/commands/cache-plan", { requestId: randomUUID() }, { "X-CSRF-Token": "wrong" })).status, 403);
        assert.equal((await request("/v1/jobs", { action: "cache-plan" }, { Authorization: "Bearer " + process.env.CC_CACHE_WEB_TOKEN })).status, 400);
        const p = await request("/ui-api/v1/commands/cache-plan", { requestId: randomUUID() });
        assert.equal(p.body.status, "recorded", JSON.stringify(p.body));
        const r = await request("/ui-api/v1/commands/cache-review", { requestId: randomUUID(), id: p.body.native.id, planHash: p.body.native.planHash, decision: "accept", note: "synthetic browser approval" });
        assert.equal(r.body.status, "recorded");
        assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
        const input = { requestId: randomUUID(), id: p.body.native.id, operationId: p.body.native.id, planHash: p.body.native.planHash, approvalHash: r.body.native.approvalHash }, a = await request("/ui-api/v1/commands/cache-apply", input);
        assert.equal(a.body.native.status, "complete", JSON.stringify(a.body));
        const before = snapshot(cfg.output);
        assert.equal((await request("/ui-api/v1/cache-commands/" + input.requestId)).body.native.status, "complete");
        assert.deepEqual(snapshot(cfg.output), before);
        const restored = await request("/ui-api/v1/commands/cache-restore", { requestId: randomUUID(), operationId: input.id, bindingHash: a.body.native.bindingHash });
        assert.equal(restored.body.native.status, "complete");
        assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
        assert.equal(executions, 0);
    }
    finally {
        await running.close();
        if (old === undefined)
            delete process.env.CC_CACHE_WEB_TOKEN;
        else
            process.env.CC_CACHE_WEB_TOKEN = old;
    }
}));
for (const point of ["before-prepared", "after-prepared", "after-first-journal", "after-link", "after-unlink", "after-item"] as const)
    test('原生中断 ' + point + ' 不自动重放，显式恢复核对双路径与原字节', () => fixture(async (cfg, _base, relative) => {
        const g = service(cfg), a = await approve(g), input = { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash }, faulty = service(cfg, { nativePoint: where => { if (where === point)
                throw new Error('synthetic interruption'); } });
        const failed = await faulty.run('cache-apply', input);
        const before = snapshot(cfg.output), reader = service(cfg);
        await reader.run('cache-apply', input);
        assert.deepEqual(snapshot(cfg.output), before);
        const native = failed.native as any;
        if (native) {
            const recovered = await reader.run('cache-restore', { requestId: randomUUID(), operationId: a.id, bindingHash: native.bindingHash });
            assert.equal((recovered.native as any).actual[0].state, 'source');
            assert.equal((recovered.native as any).status, 'complete');
        }
        else
            assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
    }));
test('缓存请求日志硬链接/链篡改拒绝，原生真实日志状态不能代替实际字节', () => fixture(async (cfg, base, relative) => {
    const g = service(cfg), a = await approve(g), input = { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash };
    const applied = await g.run('cache-apply', input);
    const file = path.join(cfg.output, 'maintenance/cache-web', input.requestId, 'accepted.json');
    fs.linkSync(file, path.join(base, 'alias.json'));
    assert.equal(inspectCacheMaintenance(cfg).complete, false);
    assert.throws(() => g.inspect(input.requestId));
    fs.unlinkSync(path.join(base, 'alias.json'));
    const target = path.join(cfg.output, 'maintenance/quarantine', a.id, 'files', relative);
    fs.writeFileSync(target, 'tampered');
    const observed = g.inspect(input.requestId);
    assert.equal((observed.native as any).status, 'complete');
    assert.equal((observed.native as any).actual[0].state, 'conflict');
    assert.equal((applied.native as any).actual[0].state, 'target');
}));
test('隔离执行中权限关闭保留原生中断状态，开关关闭后查询保持只读', () => fixture(async (cfg, _base, relative) => {
    const g = service(cfg), a = await approve(g), input = { requestId: randomUUID(), id: a.id, operationId: a.id, planHash: a.planHash, approvalHash: a.approvalHash };
    const interrupted = service(cfg, { nativePoint: point => { if (point === 'after-prepared')
            cfg.web!.allowApply = false; } });
    await interrupted.run('cache-apply', input);
    assert.equal(fs.existsSync(path.join(cfg.output, relative)), true);
    const before = snapshot(cfg.output);
    service(cfg).inspect(input.requestId);
    assert.deepEqual(snapshot(cfg.output), before);
    await assert.rejects(() => service(cfg).run('cache-restore', { requestId: randomUUID(), operationId: a.id, bindingHash: 'a'.repeat(64) }));
}));
