/** 合成只读计划测试：三类计划由原生服务创建，不手写成功计划或绕过备份。 */
import { test, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { backupIdentity } from "./project-backup-snapshot";
import { createVectorV2Metadata, syncVectorNamespace } from "./vector-v2";
import { sourceVectorIdentity } from "./vector-namespace-identity";
import { hash } from "./paths";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planStorageMaintenance, reviewStorageMaintenance, applyStorageMaintenance } from "./storage-maintenance";
import { planStorageCompaction, reviewStorageCompaction, applyStorageCompaction } from "./storage-compaction";
import { inspectNativeNamespaces } from "./namespace-inventory-execution";
import { inspectNamespaceProtection } from "./namespace-retirement-protection";
import { isolateNamespaceSelection } from "./namespace-isolation";
import { planNamespaceRetirement, planNamespaceRestore, reviewNamespaceMaintenance, applyNamespaceMaintenance } from "./namespace-maintenance-service";
import { QuerySnapshot, QueryError } from "./query-snapshot";
import { ProjectQueryService } from "./query-service";
import { startProjectServer } from "./server";
import type { AddressInfo } from "node:net";
import { queryStoragePlans } from "./storage-web-plans";
import type { ProjectConfig } from "./types";

const tree = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const file = path.join(entry.parentPath, entry.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs];
}).sort();
async function fixture(action: (cfg: ProjectConfig, checkpointId: string, ids: { compact: string; retire: string; restore?: string }) => Promise<void>, lifecycle: "plans" | "complete" | "interrupted" = "plans") {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "storage-web-plans-"));
    try {
        const source = path.join(base, "source"); fs.mkdirSync(source); fs.writeFileSync(path.join(source, "main.ts"), "export const synthetic=1;\n");
        const cfg = parseProjectConfig({ root: source, output: path.join(base, "output"), graph: { enabled: false }, rag: { embedding: { baseUrl: "http://127.0.0.1:9/v1", model: "current" } }, storageMaintenance: { enabled: true, allowSqliteMaintenance: true, allowSqliteCompaction: true, allowNamespaceRetirement: true, maxDatabaseBytes: 16000000 } });
        await buildProjectIndex(cfg); const projectId = backupIdentity(cfg.output), current = sourceVectorIdentity(cfg, projectId);
        const old = sourceVectorIdentity({ ...cfg, rag: { ...cfg.rag!, embedding: { ...cfg.rag!.embedding!, model: "old" } } }, projectId);
        fs.mkdirSync(path.join(cfg.output, "rag")); const db = new DatabaseSync(path.join(cfg.output, "rag/vectors.sqlite"));
        try {
            db.exec("PRAGMA journal_mode=WAL; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;");
            createVectorV2Metadata(db, projectId, new Date(Date.now() - 200 * 86400000).toISOString());
            const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)"), vector = Buffer.alloc(8); vector.writeFloatLE(1, 0);
            for (const [identity, days] of [[current, 1], [old, 100]] as const) {
                insert.run(identity.namespace, "synthetic", hash("input"), "root/main.ts", hash("source"), 1, 1, 2, vector);
                syncVectorNamespace(db, projectId, identity.namespace, identity.configHash, hash(identity.namespace), new Date(Date.now() - days * 86400000).toISOString());
            }
            db.exec("COMMIT");
        } finally { db.close(); }
        const config = path.join(base, "project.json"); fs.writeFileSync(config, JSON.stringify(cfg));
        const backup = async (name: string) => { const plan = planProjectBackup({ config, kind: "full-output", output: path.join(base, name + "-plan") }); return runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, name) }); };
        const first = await backup("before-checkpoint"), checkpoint = await planStorageMaintenance(cfg, "sqlite-maintain", first.directory);
        const checkpointReview = await reviewStorageMaintenance(cfg, { id: checkpoint.plan.id, expectedHash: checkpoint.planHash, decision: lifecycle === "plans" ? "reject" : "accept", note: "合成审核，保留完整理由但不公开本机路径" });
        if (lifecycle !== "plans") await applyStorageMaintenance(cfg, { id: checkpoint.plan.id, expectedHash: checkpoint.planHash, approvalHash: checkpointReview.reviews.at(-1)!.approvalHash, operationId: checkpoint.plan.id });
        const second = await backup("before-compaction"), compact = await planStorageCompaction(cfg, second.directory);
        if (lifecycle !== "plans") {
            const approved = await reviewStorageCompaction(cfg, { id: compact.plan.id, expectedHash: compact.planHash, decision: "accept", note: "合成紧凑化审核" });
            await applyStorageCompaction(cfg, { id: compact.plan.id, expectedHash: compact.planHash, approvalHash: approved.reviews.at(-1)!.approvalHash, operationId: compact.plan.id });
        }
        const inventory = await inspectNativeNamespaces(cfg), protection = inspectNamespaceProtection(cfg, inventory), policy = { minimumAgeDays: 30, keepNewest: 1, maxCandidates: 10 };
        const isolated = await isolateNamespaceSelection(cfg, inventory, protection, policy, [old.namespace], path.join(base, "isolation"));
        if (isolated.status !== "isolated") throw new Error("missing isolation");
        const third = await backup("before-namespace");
        const retired = await planNamespaceRetirement(cfg, { backup: third.directory, isolation: isolated.directory, expectedHash: isolated.manifestHash, policy });
        const ids: { compact: string; retire: string; restore?: string } = { compact: compact.plan.id, retire: retired.plan.id };
        if (lifecycle !== "plans") {
            const approved = await reviewNamespaceMaintenance(cfg, { id: retired.plan.id, expectedHash: retired.planHash, decision: "accept", note: "合成退役审核" });
            const input = { id: retired.plan.id, expectedHash: retired.planHash, approvalHash: approved.reviews.at(-1)!.approvalHash, operationId: retired.plan.id };
            if (lifecycle === "interrupted") await assert.rejects(() => applyNamespaceMaintenance(cfg, input, { point: phase => { if (phase === "after-result") throw new Error("synthetic receipt without commit log"); } }), /synthetic/);
            else {
                const result = await applyNamespaceMaintenance(cfg, input), fourth = await backup("before-restore");
                const restored = await planNamespaceRestore(cfg, { operationId: retired.plan.id, expectedHash: result.resultHash!, backup: fourth.directory });
                ids.restore = restored.plan.id;
                const reviewed = await reviewNamespaceMaintenance(cfg, { id: restored.plan.id, expectedHash: restored.planHash, decision: "accept", note: "合成独立恢复审核" });
                await applyNamespaceMaintenance(cfg, { id: restored.plan.id, operationId: restored.plan.id, expectedHash: restored.planHash, approvalHash: reviewed.reviews.at(-1)!.approvalHash });
            }
        }
        await action(cfg, checkpoint.plan.id, ids);
    } finally {
        assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("storage-web-plans-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
async function snapshot(cfg: ProjectConfig) { const s = new QuerySnapshot(cfg); await s.initialize(); return s; }

test("三类原生计划只读投影，批准与当前资格区分且绝对路径/审核自由正文不外发", () => fixture(async (cfg, id) => {
    const before = tree(cfg.output), s = await snapshot(cfg), view = queryStoragePlans(s);
    assert.equal(view.items.length, 3); assert.deepEqual(new Set(view.items.map(row => row.kind)), new Set(["sqlite-maintain", "sqlite-compact", "namespace"]));
    assert.equal(view.items.find(row => row.id === id)!.review, "rejected");
    assert.ok(view.items.every(row => row.currentness === "not-evaluated-use-stopped-service-cli" && row.execution === "not-read-select-operation" && row.physicalFreedBytes === null));
    const serialized = JSON.stringify(view);
    for (const secret of [cfg.output, cfg.root, "directory", "isolationDirectory", "完整理由", "apiKeyEnv"]) assert.ok(!serialized.includes(secret), secret);
    const selected = queryStoragePlans(await snapshot(cfg), { kind: "namespace", action: "retire" }); assert.equal(selected.items.length, 1); assert.equal(selected.items[0]!.targetRows, 1);
    await s.verify(); assert.deepEqual(tree(cfg.output), before);
}));

test("过滤反例、重复JSON键、身份伪造、目录漂移及累计预算均拒绝，无法解析不当空列表", () => fixture(async (cfg, id) => {
    const s = await snapshot(cfg);
    for (const filter of [{ kind: "__proto__" }, { kind: "namespace", action: "checkpoint" }, { action: "retire" }, { id: "../escape" }]) assert.throws(() => queryStoragePlans(s, filter), QueryError);
    assert.throws(() => queryStoragePlans(s, { id: "f".repeat(32) }), (error: unknown) => error instanceof QueryError && error.status === 404);
    const file = path.join(cfg.output, `maintenance/storage-plans/${id}.json`), bytes = fs.readFileSync(file);
    fs.writeFileSync(file, bytes.toString().replace('"version": 1', '"version": 1,"version": 1'));
    try { assert.throws(() => queryStoragePlans(s, { id }), /storage-record-json-invalid/); } finally { fs.writeFileSync(file, bytes); }
    const fresh = await snapshot(cfg); queryStoragePlans(fresh);
    const extra = path.join(cfg.output, "maintenance/storage-plans", "d".repeat(32) + ".json"); fs.writeFileSync(extra, bytes);
    try { await assert.rejects(() => fresh.verify(), /snapshot-changed/); } finally { fs.unlinkSync(extra); }
    const budget = new QuerySnapshot({ ...cfg, web: { ...cfg.web!, maxReadBytes: 1 } }); budget.projectId = backupIdentity(cfg.output);
    assert.throws(() => queryStoragePlans(budget), (error: unknown) => error instanceof QueryError && error.status === 413);
}));

test("原生查询入口绑定分页/过滤及快照变化，明确ID在分页前选择", () => fixture(async (cfg, id) => {
    const before = tree(cfg.output), service = new ProjectQueryService(cfg);
    const first = await service.query("storage-plans", { limit: "1" }); assert.equal(first.coverage.total, 3); assert.equal(first.coverage.returned, 1); assert.ok(first.nextCursor);
    const second = await service.query("storage-plans", { limit: "1", cursor: first.nextCursor! }); assert.equal(second.snapshotId, first.snapshotId);
    const ids = (data: unknown) => {
        assert.ok(data && typeof data === "object" && "items" in data && Array.isArray(data.items));
        return (data as { items: { id: string }[] }).items.map(row => { assert.match(row.id, /^[a-f0-9]{32}$/); return row.id; });
    };
    assert.notEqual(ids(first.data)[0], ids(second.data)[0]);
    const selected = await service.query("storage-plans", { id, limit: "1" }); assert.equal(selected.coverage.total, 1); assert.equal(ids(selected.data)[0], id);
    await assert.rejects(() => service.query("storage-plans", { kind: "namespace", limit: "1", cursor: first.nextCursor! }), /cursor-snapshot-changed/);
    await assert.rejects(() => service.query("storage-plans", { path: "rag/vectors.sqlite" }), /query-fields-invalid/);
    await assert.rejects(() => service.query("storage-plans", { cursor: "forged" }), /cursor-invalid/);
    assert.deepEqual(tree(cfg.output), before);
    const file = path.join(cfg.output, `maintenance/storage-plans/${id}.json`), bytes = fs.readFileSync(file);
    try {
        // 同长度修改命中摘要漂移；增长文件会先由原快照的字节上限拒绝，属于另一条边界。
        await assert.rejects(() => service.query("storage-plans", {}, { beforeVerify: () => { fs.writeFileSync(file, bytes.toString().replace("\n", " ")); } }), /snapshot-changed/);
    } finally { fs.writeFileSync(file, bytes); }
}));

test("HTTP存储计划需登录，GET无SQLite/任务执行且响应不泄露路径，写方法拒绝", () => fixture(async cfg => {
    const tokenEnv = "GITPULL_SYNTHETIC_STORAGE_WEB_TOKEN", previous = process.env[tokenEnv];
    process.env[tokenEnv] = "synthetic-storage-web-only-token-123456789";
    const configured = parseProjectConfig({ ...cfg, server: { host: "127.0.0.1", port: 0, tokenEnv, allowedActions: ["index"] }, web: { enabled: true } });
    let tasks = 0, sqlite = 0;
    const service = await startProjectServer(configured, async () => { tasks++; return {}; });
    const exec = require("../exec") as typeof import("../exec"), runExpect = exec.runExpect;
    const watcher = mock.method(exec, "runExpect", (...args: Parameters<typeof runExpect>) => {
        if (args[1].some(arg => /(?:namespace-|sqlite-).*worker\.js$/.test(arg))) sqlite++;
        return runExpect(...args);
    });
    try {
        const origin = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}`;
        assert.equal((await fetch(origin + "/ui-api/v1/storage-plans", { headers: { Origin: origin } })).status, 401);
        const login = await fetch(origin + "/ui-api/v1/session", { method: "POST", headers: { Origin: origin, "Content-Type": "application/json" }, body: JSON.stringify({ token: process.env[tokenEnv] }) });
        assert.equal(login.status, 201); const cookie = login.headers.get("set-cookie")!.split(";")[0]!;
        const headers = { Origin: origin, Cookie: cookie }, before = tree(cfg.output);
        const response = await fetch(origin + "/ui-api/v1/storage-plans?kind=namespace&limit=1", { headers });
        assert.equal(response.status, 200); const text = await response.text(); assert.equal(JSON.parse(text).coverage.total, 1);
        for (const value of [cfg.root, cfg.output, process.env[tokenEnv]!]) assert.ok(!text.includes(value));
        assert.equal((await fetch(origin + "/ui-api/v1/storage-plans?path=rag/vectors.sqlite", { headers })).status, 400);
        assert.equal((await fetch(origin + "/ui-api/v1/storage-plans", { headers, method: "POST" })).status, 405);
        assert.equal(tasks, 0); assert.equal(sqlite, 0); assert.deepEqual(tree(cfg.output), before);
    } finally {
        watcher.mock.restore(); await service.close();
        if (previous === undefined) delete process.env[tokenEnv]; else process.env[tokenEnv] = previous;
    }
}));

test("三类实际成功操作详情复用原生链，恢复核前序；缺回执与查询期间新增日志拒绝", () => fixture(async (cfg, checkpoint, ids) => {
    const service = new ProjectQueryService(cfg), before = tree(cfg.output);
    const detail = async (kind: string, id: string) => (await service.query("storage-operation", { kind, id })).data as Record<string, unknown>;
    assert.equal((await detail("sqlite-maintain", checkpoint)).status, "complete");
    assert.equal((await detail("sqlite-compact", ids.compact)).status, "complete-recorded");
    assert.equal((await detail("namespace", ids.retire)).status, "committed");
    const restored = await detail("namespace", ids.restore!); assert.equal(restored.status, "committed");
    assert.equal((restored.previous as { operationId: string }).operationId, ids.retire);
    const serialized = JSON.stringify(restored); assert.ok(!serialized.includes(cfg.output)); assert.equal(restored.currentness, "not-evaluated-use-stopped-service-cli");
    assert.deepEqual(tree(cfg.output), before);
    const resultFile = path.join(cfg.output, `maintenance/namespace-operations/${ids.retire}/result.json`), bytes = fs.readFileSync(resultFile);
    fs.unlinkSync(resultFile);
    try { await assert.rejects(() => detail("namespace", ids.restore!), /storage-operation-invalid/); } finally { fs.writeFileSync(resultFile, bytes); }
    const extra = path.join(cfg.output, `maintenance/namespace-operations/${ids.retire}/unexpected.json`);
    try { await assert.rejects(() => service.query("storage-operation", { kind: "namespace", id: ids.retire }, { beforeVerify: () => { fs.writeFileSync(extra, "{}"); } }), /snapshot-changed/); }
    finally { if (fs.existsSync(extra)) fs.unlinkSync(extra); }
}, "complete"));

test("回执已保存但终态未确认如实展示，GET不补写committed或打开数据库", () => fixture(async (cfg, _checkpoint, ids) => {
    const service = new ProjectQueryService(cfg), before = tree(cfg.output), native = require("../exec") as typeof import("../exec");
    const original = native.runExpect; let sqlite = 0;
    const watcher = mock.method(native, "runExpect", (...args: Parameters<typeof original>) => { if (args[1].some(arg => /(?:namespace-|sqlite-).*worker\.js$/.test(arg))) sqlite++; return original(...args); });
    try {
        const result = (await service.query("storage-operation", { kind: "namespace", id: ids.retire })).data as Record<string, unknown>;
        assert.equal(result.status, "transaction-intent"); assert.ok(result.result); assert.equal(sqlite, 0); assert.deepEqual(tree(cfg.output), before);
        const overview = (await service.query("storage")).data as Record<string, unknown>; assert.equal(overview.currentCapacity, "not-measured"); assert.equal(overview.webWrites, false);
    } finally { watcher.mock.restore(); }
}, "interrupted"));
