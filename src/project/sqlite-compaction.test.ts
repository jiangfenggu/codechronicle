/** 合成原生项目与真实SQLite。测试只准备紧凑候选，没有安装/回收真实业务数据。 */
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { inspectVectorDatabase } from "./storage-maintenance";
import { describeVectorData } from "./vector-database";
import { createVectorV2Metadata } from "./vector-v2";
import { backupIdentity } from "./project-backup-snapshot";
import { vectorFiles, sameVectorFiles } from "./vector-database-files";
import { hash } from "./paths";
import { runExpect } from "../exec";
import { executeCompactCandidate, parseCompactCandidate, prepareCompactInstallation } from "./sqlite-compaction-execution";
import { installCompactCandidate, inspectCompactInstallation, type CompactInstallBinding } from "./sqlite-compaction-install";
import type { CompactWorkerInput } from "./sqlite-compaction-types";
import type { ProjectConfig } from "./types";
import { parseCompactionPlanRecord, appendCompactionReview, COMPACTION_STEPS, COMPACTION_PRECONDITIONS } from "./storage-compaction-plan";
import { readCompactionOperation, saveCompactionOperationRecord } from "./storage-compaction-store";

async function fixture(version: 1 | 2, wal: boolean, action: (config: ProjectConfig, base: string, db: DatabaseSync, input: CompactWorkerInput) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-compaction-test-")); let db: DatabaseSync | undefined;
    try {
        const root = path.join(base, "source"), output = path.join(base, "output"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "sample.py"), "# 合成样例，只读索引\n");
        const config = parseProjectConfig({ root, output }); await buildProjectIndex(config);
        fs.mkdirSync(path.join(output, "rag")); db = new DatabaseSync(path.join(output, "rag/vectors.sqlite"), { allowExtension: false });
        db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;");
        const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)"), vector = Buffer.alloc(512); vector.writeFloatLE(1, 0);
        for (let i = 0; i < 700; i++) insert.run("synthetic", String(i).padStart(4, "0"), hash(String(i)), "root/sample.py", hash("sample"), 1, 1, 128, vector);
        db.exec("DELETE FROM vectors WHERE id<'0500'; COMMIT;");
        const projectId = backupIdentity(output);
        if (version === 2) { db.exec("BEGIN"); createVectorV2Metadata(db, projectId, "2026-11-08T00:00:00.000Z"); db.exec("COMMIT"); }
        if (!wal) { db.close(); db = undefined; }
        const expected = await inspectVectorDatabase(config), operationId = "a".repeat(32);
        fs.mkdirSync(path.join(output, "maintenance/sqlite-compactions", operationId), { recursive: true });
        const input: CompactWorkerInput = { version: 1, action: "candidate", output, projectId, operationId, maxBytes: 16000000, minFreeBytes: 0, expected };
        await action(config, base, db!, input);
    } finally {
        try { db?.close(); } catch { /* 测试可提前关闭。 */ }
        assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("sqlite-compaction-test-")); fs.rmSync(base, { recursive: true, force: true });
    }
}
const authority = (cfg: ProjectConfig) => [cfg.root, path.join(cfg.output, "knowledge")].flatMap(root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [file, hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; })).sort();

test("v1/v2紧凑候选保持全部行和归属，含已提交WAL而原库不变", async () => {
    for (const version of [1, 2] as const) for (const wal of [false, true]) await fixture(version, wal, async (cfg, _base, _db, input) => {
        const before = vectorFiles(cfg.output, input.maxBytes), files = authority(cfg);
        assert.equal(before.wal.bytes > 0, wal);
        const result = await executeCompactCandidate(input); assert.equal(result.data.rows, 200); assert.equal(result.userVersion, version);
        assert.equal(result.physicalFreedBytes, null); assert.equal(result.data.metadataHash, input.expected.metadataHash);
        assert.ok(sameVectorFiles(vectorFiles(cfg.output, input.maxBytes), before)); assert.deepEqual(authority(cfg), files);
        const copied = path.join(_base, "verify.sqlite"); fs.copyFileSync(path.join(cfg.output, result.path), copied);
        const candidate = new DatabaseSync(copied); try { candidate.prepare("PRAGMA journal_mode=DELETE").get(); assert.deepEqual(describeVectorData(candidate, input.projectId), result.data); } finally { candidate.close(); }
        assert.deepEqual(parseCompactCandidate(result, input), result);
        await assert.rejects(() => executeCompactCandidate(input)); assert.equal(hash(fs.readFileSync(path.join(cfg.output, result.path))), result.identity.sha256);
    });
});
test("身份/摘要/预算/路径/链接反例在候选发布前拒绝", () => fixture(2, true, async (cfg, base, _db, input) => {
    const candidate = path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/candidate.sqlite`);
    for (const changed of [{ ...input, projectId: "wrong-project" }, { ...input, operationId: "../escape" }, { ...input, maxBytes: 1 }, { ...input, expected: { ...input.expected, contentHash: "f".repeat(64) } }]) {
        await assert.rejects(() => executeCompactCandidate(changed)); assert.equal(fs.existsSync(candidate), false);
    }
    const duplicate = JSON.stringify(input).replace('"version":1', '"version":1,"action":"prepare-install"');
    await assert.rejects(() => runExpect(process.execPath, [path.join(__dirname, "sqlite-compaction-worker.js")], [0], { cwd: base, stdin: duplicate, timeoutMs: 10000, maxBuffer: 16000 }));
    assert.equal(fs.existsSync(candidate), false);
    const alias = path.join(base, "linked"), original = path.join(cfg.output, "rag/vectors.sqlite"); fs.linkSync(original, alias);
    try { await assert.rejects(() => executeCompactCandidate(input)); } finally { fs.unlinkSync(alias); }
    const operation = path.dirname(candidate), moved = operation + "-held", target = path.join(base, "target"); fs.renameSync(operation, moved); fs.mkdirSync(target); fs.symlinkSync(target, operation, process.platform === "win32" ? "junction" : "dir");
    try { await assert.rejects(() => executeCompactCandidate(input)); assert.deepEqual(fs.readdirSync(target), []); } finally { fs.unlinkSync(operation); fs.renameSync(moved, operation); }
}));
test("实际worker超时/取消不安装，来源变化不采纳旧快照，回执不能伪造释放字节", () => fixture(2, true, async (cfg, _base, db, input) => {
    const before = vectorFiles(cfg.output, input.maxBytes);
    await assert.rejects(() => executeCompactCandidate(input, { timeoutMs: 1 }));
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 10);
    try { await assert.rejects(() => executeCompactCandidate(input, { signal: controller.signal })); } finally { clearTimeout(timer); }
    assert.ok(sameVectorFiles(vectorFiles(cfg.output, input.maxBytes), before));
    const result = await executeCompactCandidate(input);
    assert.throws(() => parseCompactCandidate({ ...result, physicalFreedBytes: 1000 }, input));
    assert.throws(() => parseCompactCandidate({ ...result, identity: { ...result.identity, extra: true } }, input));
    db.exec("UPDATE vectors SET file_hash='changed'");
    const newOperation = "b".repeat(32); fs.mkdirSync(path.join(cfg.output, "maintenance/sqlite-compactions", newOperation));
    await assert.rejects(() => executeCompactCandidate({ ...input, operationId: newOperation }));
}));

test("安装前SQLite排除活动连接，候选准备不假装已安装", () => fixture(2, true, async (cfg, _base, db, input) => {
    const candidate = await executeCompactCandidate(input);
    db.exec("BEGIN; SELECT * FROM vectors LIMIT 1;");
    try { await assert.rejects(() => prepareCompactInstallation({ ...input, action: "prepare-install" })); }
    finally { db.exec("ROLLBACK"); }
    assert.equal(inspectCompactInstallation(cfg.output, input.operationId).status, "not-started");
    assert.equal(hash(fs.readFileSync(path.join(cfg.output, candidate.path))), candidate.identity.sha256);
}));

test("同盘安装保留原库和逻辑摘要，完成重调只读，不覆盖后续已改变数据库", () => fixture(2, false, async (cfg, _base, _db, input) => {
    const candidate = await executeCompactCandidate(input), ready = await prepareCompactInstallation({ ...input, action: "prepare-install" });
    const binding: CompactInstallBinding = { version: 1, kind: "sqlite-compaction-install-binding", operationId: input.operationId, projectId: input.projectId, planHash: hash("synthetic-plan"), approvalHash: hash("synthetic-approval"), protocolHash: hash("synthetic-protocol"), maxBytes: input.maxBytes, before: ready.snapshot, candidate };
    const protectedFiles = authority(cfg); let verifications = 0;
    const verify = async () => { verifications++; const after = await inspectVectorDatabase(cfg); assert.equal(after.contentHash, input.expected.contentHash); assert.equal(after.metadataHash, input.expected.metadataHash); };
    assert.equal((await installCompactCandidate(cfg.output, binding, verify)).status, "complete"); assert.equal(verifications, 1);
    const old = path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/original.sqlite`);
    assert.equal(hash(fs.readFileSync(old)), ready.snapshot.sha256); assert.equal(fs.statSync(old).nlink, 1);
    assert.equal((await installCompactCandidate(cfg.output, binding, verify)).status, "complete"); assert.equal(verifications, 1);
    assert.deepEqual(authority(cfg), protectedFiles);
    const db = new DatabaseSync(path.join(cfg.output, "rag/vectors.sqlite")); try { db.exec("UPDATE vectors SET file_hash='later-change'"); } finally { db.close(); }
    const later = fs.readFileSync(path.join(cfg.output, "rag/vectors.sqlite"));
    assert.equal((await installCompactCandidate(cfg.output, binding, verify, { resume: true })).status, "conflict"); assert.deepEqual(fs.readFileSync(path.join(cfg.output, "rag/vectors.sqlite")), later);
}));

test("每个物理中断阶段可只读识别，显式resume同绑定恢复，普通调用不重放", async () => {
    const points = ["after-old-link", "after-old-unlink", "after-new-link", "after-new-unlink", "before-verify"];
    const expected = ["old-linked", "old-preserved", "new-linked", "new-installed", "new-installed"];
    for (let i = 0; i < points.length; i++) await fixture(1, false, async (cfg, _base, _db, input) => {
        const candidate = await executeCompactCandidate(input), ready = await prepareCompactInstallation({ ...input, action: "prepare-install" });
        const binding: CompactInstallBinding = { version: 1, kind: "sqlite-compaction-install-binding", operationId: input.operationId, projectId: input.projectId, planHash: hash("plan"), approvalHash: hash("approval"), protocolHash: hash("protocol"), maxBytes: input.maxBytes, before: ready.snapshot, candidate };
        const verify = async () => { assert.equal((await inspectVectorDatabase(cfg)).contentHash, input.expected.contentHash); };
        await assert.rejects(() => installCompactCandidate(cfg.output, binding, verify, { point: point => { if (point === points[i]) throw new Error("synthetic interruption"); } }), /synthetic/);
        const observed = inspectCompactInstallation(cfg.output, input.operationId); assert.equal(observed.status, "interrupted"); assert.equal(observed.physical, expected[i]);
        assert.deepEqual(await installCompactCandidate(cfg.output, binding, verify), observed);
        await assert.rejects(() => installCompactCandidate(cfg.output, { ...binding, approvalHash: hash("different") }, verify, { resume: true }), /rebound/);
        assert.equal((await installCompactCandidate(cfg.output, binding, verify, { resume: true })).status, "complete");
    });
});

test("安装目标冲突、额外硬链接与日志缺失均保留现场，不移除冲突内容", () => fixture(2, false, async (cfg, base, _db, input) => {
    const candidate = await executeCompactCandidate(input), ready = await prepareCompactInstallation({ ...input, action: "prepare-install" });
    const binding: CompactInstallBinding = { version: 1, kind: "sqlite-compaction-install-binding", operationId: input.operationId, projectId: input.projectId, planHash: hash("plan"), approvalHash: hash("approval"), protocolHash: hash("protocol"), maxBytes: input.maxBytes, before: ready.snapshot, candidate };
    await assert.rejects(() => installCompactCandidate(cfg.output, binding, async () => {}, { point: phase => { if (phase === "after-old-unlink") throw new Error("stop"); } }));
    const main = path.join(cfg.output, "rag/vectors.sqlite"); fs.writeFileSync(main, "conflicting-new-database");
    await assert.rejects(() => installCompactCandidate(cfg.output, binding, async () => {}, { resume: true }), /conflict/); assert.equal(fs.readFileSync(main, "utf8"), "conflicting-new-database");
    const journal = path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/install/000002.json`), alias = path.join(base, "journal-link");
    fs.linkSync(journal, alias); try { assert.throws(() => inspectCompactInstallation(cfg.output, input.operationId), /hardlink/); } finally { fs.unlinkSync(alias); }
    fs.unlinkSync(main); // 只移除本测试刚创建的冲突内容，生产恢复器没有执行此删除。
    assert.equal(inspectCompactInstallation(cfg.output, input.operationId).physical, "old-preserved");
    const bytes = fs.readFileSync(journal); fs.unlinkSync(journal); try { assert.equal(inspectCompactInstallation(cfg.output, input.operationId).status, "conflict"); } finally { fs.writeFileSync(journal, bytes); }
}));

test("紧凑化计划不能混入namespace删除或借用checkpoint批准，审核链不可重绑或倒序", () => fixture(2, false, async (_cfg, base, _db, input) => {
    const plan = { version: 1, kind: "sqlite-compaction-plan", operationKind: "sqlite-compact", id: input.operationId, projectId: input.projectId,
        createdAt: "2026-11-08T00:00:00.000Z", protocolHash: hash("protocol"), configHash: hash("config"), identityHash: hash("identity"), database: input.expected,
        snapshotHash: hash(JSON.stringify(input.expected)), protectionHash: hash("protection"), backup: { directory: path.join(base, "backup-placeholder-not-verified-by-parser"), manifestHash: hash("backup") },
        steps: [...COMPACTION_STEPS], preconditions: [...COMPACTION_PRECONDITIONS], limits: { maxDatabaseBytes: input.maxBytes, minFreeBytes: 0, maxRecordBytes: 1000000 },
        effects: { vectorRowsDeleted: 0, namespaceRowsDeleted: 0, originalPreserved: true, physicalFreedBytes: null } };
    const record = parseCompactionPlanRecord({ version: 1, plan, planHash: hash(JSON.stringify(plan)), reviews: [] });
    const approved = appendCompactionReview(record, "approved", "合成协议测试，不冒充已核备份", "2026-11-08T00:01:00.000Z");
    assert.equal(record.reviews.length, 0); assert.equal(approved.reviews[0]!.decision, "approved");
    const rejected = appendCompactionReview(approved, "rejected", "后续拒绝", "2026-11-08T00:02:00.000Z"); assert.equal(rejected.reviews[1]!.decision, "rejected");
    assert.throws(() => appendCompactionReview(approved, "rejected", "倒序时间", "2026-11-08T00:00:30.000Z"));
    for (const changed of [ { ...plan, operationKind: "sqlite-maintain" }, { ...plan, namespaces: ["synthetic"] },
        { ...plan, effects: { ...plan.effects, namespaceRowsDeleted: 1 } }, { ...plan, steps: ["checkpoint-wal-truncate"] },
        { ...plan, database: { ...input.expected, contentHash: hash("changed") } } ]) {
        assert.throws(() => parseCompactionPlanRecord({ version: 1, plan: changed, planHash: hash(JSON.stringify(changed)), reviews: [] }));
    }
    const changed = { ...plan, configHash: hash("other-config") };
    assert.throws(() => parseCompactionPlanRecord({ ...approved, plan: changed, planHash: hash(JSON.stringify(changed)) }));
    const extra = structuredClone(approved); Object.assign(extra.reviews[0]!, { approveDelete: true }); assert.throws(() => parseCompactionPlanRecord(extra));
}));

test("操作仓储保留checkpoint结果未知阶段，不以候选或ready自报伪造安装成功", () => fixture(2, false, async (cfg, base, _db, input) => {
    const plan = { version: 1, kind: "sqlite-compaction-plan", operationKind: "sqlite-compact", id: input.operationId, projectId: input.projectId, createdAt: "2026-11-08T00:00:00.000Z",
        protocolHash: hash("protocol"), configHash: hash("config"), identityHash: hash("identity"), database: input.expected, snapshotHash: hash(JSON.stringify(input.expected)), protectionHash: hash("protection"),
        backup: { directory: path.join(base, "synthetic-unverified-backup"), manifestHash: hash("backup") }, steps: [...COMPACTION_STEPS], preconditions: [...COMPACTION_PRECONDITIONS],
        limits: { maxDatabaseBytes: input.maxBytes, minFreeBytes: 0, maxRecordBytes: 1000000 }, effects: { vectorRowsDeleted: 0, namespaceRowsDeleted: 0, originalPreserved: true, physicalFreedBytes: null } };
    const record = appendCompactionReview(parseCompactionPlanRecord({ version: 1, plan, planHash: hash(JSON.stringify(plan)), reviews: [] }), "approved", "合成仓储协议样例", "2026-11-08T00:01:00.000Z");
    const save = (name: Parameters<typeof saveCompactionOperationRecord>[2], value: unknown) => saveCompactionOperationRecord(cfg.output, input.operationId, name, value, 1000000);
    const read = () => readCompactionOperation(cfg.output, input.operationId, 1000000)!;
    save("prepared", record); assert.equal(read().stage, "prepared");
    const candidate = await executeCompactCandidate(input); save("candidate", candidate); assert.equal(read().stage, "candidate-verified");
    save("checkpoint-intent", { version: 1, kind: "sqlite-compaction-checkpoint-intent", operationId: input.operationId, planHash: record.planHash, approvalHash: record.reviews[0]!.approvalHash, candidateHash: hash(JSON.stringify(candidate)) });
    assert.equal(read().stage, "checkpoint-outcome-unknown");
    const ready = await prepareCompactInstallation({ ...input, action: "prepare-install" }); save("ready", ready); assert.equal(read().stage, "ready");
    const resultFile = path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/result.json`);
    save("result", { version: 1, kind: "sqlite-compaction-result", operationId: input.operationId, projectId: input.projectId, planHash: record.planHash, approvalHash: "f".repeat(64), bindingHash: hash("fake"), status: "complete" });
    assert.throws(read, /result-binding/); fs.unlinkSync(resultFile);
    save("result", { version: 1, kind: "sqlite-compaction-result", operationId: input.operationId, projectId: input.projectId, planHash: record.planHash, approvalHash: record.reviews[0]!.approvalHash, bindingHash: hash("fake"), status: "complete" });
    assert.throws(read, /install-not-proven/); fs.unlinkSync(resultFile);
    const before = fs.readFileSync(path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/candidate.json`));
    assert.equal(read().stage, "ready"); assert.deepEqual(fs.readFileSync(path.join(cfg.output, `maintenance/sqlite-compactions/${input.operationId}/candidate.json`)), before);
    const installed = await installCompactCandidate(cfg.output, { version: 1, kind: "sqlite-compaction-install-binding", operationId: input.operationId, projectId: input.projectId, planHash: record.planHash, approvalHash: record.reviews[0]!.approvalHash,
        protocolHash: plan.protocolHash, maxBytes: input.maxBytes, before: ready.snapshot, candidate }, async () => { assert.equal((await inspectVectorDatabase(cfg)).contentHash, input.expected.contentHash); });
    assert.equal(installed.status, "complete");
    save("result", { version: 1, kind: "sqlite-compaction-result", operationId: input.operationId, projectId: input.projectId, planHash: record.planHash, approvalHash: record.reviews[0]!.approvalHash, bindingHash: installed.bindingHash, status: "complete" });
    assert.equal(read().stage, "complete-recorded");
}));
