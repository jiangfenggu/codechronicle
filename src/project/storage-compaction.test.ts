/** 原生紧凑化闭环合成验收：真实完整备份、人审接口、安装、只读状态和新目录恢复。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { planStorageCompaction, reviewStorageCompaction, applyStorageCompaction, resumeStorageCompaction, statusStorageCompaction } from "./storage-compaction";
import { inspectVectorDatabase } from "./storage-maintenance";
import { inspectProjectStorage } from "./storage-inspect";
import { backupIdentity } from "./project-backup-snapshot";
import { createVectorV2Metadata } from "./vector-v2";
import { hash } from "./paths";
import { acquireVectorDatabase } from "./vector-database";
import type { ProjectConfig } from "./types";
import { runExpect } from "../exec";
import { projectMain } from "./cli";

interface Fixture { cfg: ProjectConfig; base: string; config: string; backup: string }
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "storage-compaction-app-"));
    try {
        const root = path.join(base, "source"), output = path.join(base, "output"), config = path.join(base, "project.json"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "main.py"), "# synthetic only\n");
        const cfg = parseProjectConfig({ root, output, storageMaintenance: { enabled: true, allowSqliteCompaction: true, maxDatabaseBytes: 16000000 } }); fs.writeFileSync(config, JSON.stringify(cfg));
        await buildProjectIndex(cfg); fs.mkdirSync(path.join(output, "rag")); const db = new DatabaseSync(path.join(output, "rag/vectors.sqlite"));
        try {
            db.exec("PRAGMA journal_mode=WAL; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;");
            const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)"), vector = Buffer.alloc(512); vector.writeFloatLE(1, 0);
            for (let i = 0; i < 500; i++) insert.run("synthetic", String(i).padStart(4, "0"), hash(String(i)), "root/main.py", hash("sample"), 1, 1, 128, vector);
            db.exec("DELETE FROM vectors WHERE id<'0400'; COMMIT; BEGIN;"); createVectorV2Metadata(db, backupIdentity(output), "2026-11-08T00:00:00.000Z"); db.exec("COMMIT;");
        } finally { db.close(); }
        const plan = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
        const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, "backup") });
        await action({ cfg, base, config, backup: backup.directory });
    } finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("storage-compaction-app-")); fs.rmSync(base, { recursive: true, force: true }); }
}
async function approved(f: Fixture) {
    const plan = await planStorageCompaction(f.cfg, f.backup);
    const reviewed = await reviewStorageCompaction(f.cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "accept", note: "合成测试材料，核对完整备份与保留原库" });
    return { id: plan.plan.id, operationId: plan.plan.id, expectedHash: plan.planHash, approvalHash: reviewed.reviews.at(-1)!.approvalHash };
}
const files = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();

test("原生备份/人审/紧凑化闭环保持向量与知识，完整记录可备份并恢复到新目录", () => fixture(async f => {
    const authority = files(path.join(f.cfg.output, "knowledge")), source = files(f.cfg.root), before = await inspectVectorDatabase(f.cfg);
    const input = await approved(f); assert.equal(inspectProjectStorage(f.cfg).status, "complete");
    const result = await applyStorageCompaction(f.cfg, input); assert.equal(result.status, "complete");
    const after = await inspectVectorDatabase(f.cfg); assert.equal(after.contentHash, before.contentHash); assert.equal(after.metadataHash, before.metadataHash); assert.ok(after.bytes < before.bytes);
    assert.deepEqual(files(path.join(f.cfg.output, "knowledge")), authority); assert.deepEqual(files(f.cfg.root), source); assert.equal(inspectProjectStorage(f.cfg).status, "complete");
    const settled = files(f.cfg.output); assert.equal(statusStorageCompaction(f.cfg, input.id).status, "complete"); assert.equal((await applyStorageCompaction(f.cfg, input)).status, "complete"); assert.deepEqual(files(f.cfg.output), settled);
    const plan = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "after-plan") });
    const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "after-backup") }); assert.equal(inspectProjectBackup(backup.directory).status, "complete");
    const restore = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "restore-plan") }), restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.base, "restored") });
    const cfg = { ...f.cfg, output: restored.directory }; assert.equal((await inspectVectorDatabase(cfg)).contentHash, before.contentHash);
    assert.equal(statusStorageCompaction(cfg, input.id).historicalComplete, true); // 复制后inode变化，历史成功与当前物理匹配分开。
    assert.equal(inspectProjectStorage(cfg).status, "complete");
    const authorityPlan = planProjectBackup({ config: f.config, kind: "authority", output: path.join(f.base, "authority-plan") });
    const authorityBackup = await runProjectBackup({ plan: authorityPlan.directory, expectedHash: authorityPlan.planHash, output: path.join(f.base, "authority-backup") });
    assert.equal(inspectProjectBackup(authorityBackup.directory).status, "complete");
    assert.equal(fs.existsSync(path.join(authorityBackup.directory, "output/rag/vectors.sqlite")), false);
    assert.equal(fs.existsSync(path.join(authorityBackup.directory, `output/maintenance/sqlite-compactions/${input.id}/original.sqlite`)), true);
}));
test("独立权限、有效备份、精确人审和活动连接锁都是必要条件", () => fixture(async f => {
    await assert.rejects(() => planStorageCompaction({ ...f.cfg, storageMaintenance: { ...f.cfg.storageMaintenance!, allowSqliteCompaction: false, allowSqliteMaintenance: true } }, f.backup), /默认关闭/);
    await assert.rejects(() => planStorageCompaction(f.cfg, path.join(f.base, "missing-backup")));
    const release = acquireVectorDatabase(f.cfg.output);
    try { await assert.rejects(() => planStorageCompaction(f.cfg, f.backup)); } finally { release(); }
    const input = await approved(f);
    await assert.rejects(() => applyStorageCompaction(f.cfg, { ...input, approvalHash: "f".repeat(64) }), /approval/);
    f.cfg.contextChars++; await assert.rejects(() => applyStorageCompaction(f.cfg, input), /stale/); f.cfg.contextChars--;
    await reviewStorageCompaction(f.cfg, { id: input.id, expectedHash: input.expectedHash, decision: "reject", note: "合成拒绝" });
    await assert.rejects(() => applyStorageCompaction(f.cfg, input), /approval/);
}));
test("候选/ready/物理安装中断显式恢复，checkpoint结果未知只观察而不重放", async () => {
    for (const point of ["candidate-verified", "checkpoint-complete", "after-old-unlink", "after-new-link"]) await fixture(async f => {
        const input = await approved(f), before = await inspectVectorDatabase(f.cfg);
        await assert.rejects(() => applyStorageCompaction(f.cfg, input, { point: phase => { if (phase === point) throw new Error("synthetic-stop"); } }), /synthetic-stop/);
        const observed = statusStorageCompaction(f.cfg, input.id); assert.notEqual(observed.status, "complete");
        assert.deepEqual(await applyStorageCompaction(f.cfg, input), observed);
        const resumed = await resumeStorageCompaction(f.cfg, input); assert.equal(resumed.status, "complete", point);
        assert.equal((await inspectVectorDatabase(f.cfg)).contentHash, before.contentHash);
    });
});

test("真实CLI使用独立kind与精确摘要，非法参数先拒绝而状态查询只读", () => fixture(async f => {
    for (const args of [["storage-plan", "--config", "absent", "--kind", "sqlite-compact"],
        ["storage-plan", "--config", "absent", "--kind", "sqlite-compact", "--backup", "absent", "--apply"],
        ["storage-status", "--config", "absent", "--operation-id", "a".repeat(32), "--kind", "sqlite-compact"],
        ["storage-resume", "--config", "absent", "--id", "a".repeat(32)]]) await assert.rejects(() => projectMain(args), /参数/);
    const cli = async (args: string[]) => JSON.parse((await runExpect(process.execPath, [path.join(__dirname, "cli.js"), ...args], [0], { cwd: f.base, timeoutMs: 120000, maxBuffer: 8000000 })).stdout);
    const record = await cli(["storage-plan", "--config", f.config, "--kind", "sqlite-compact", "--backup", f.backup]);
    assert.equal(record.plan.operationKind, "sqlite-compact");
    const reviewed = await cli(["storage-review", "--config", f.config, "--id", record.plan.id, "--expected-hash", record.planHash, "--decision", "accept", "--note", "合成CLI审核"]);
    const result = await cli(["storage-apply", "--config", f.config, "--id", record.plan.id, "--expected-hash", record.planHash, "--approval-hash", reviewed.reviews[0].approvalHash, "--operation-id", record.plan.id]);
    assert.equal(result.status, "complete");
    const before = files(f.cfg.output);
    assert.equal((await cli(["storage-status", "--config", f.config, "--operation-id", record.plan.id])).status, "complete"); assert.deepEqual(files(f.cfg.output), before);
}));

test("备份拒绝无记录伪候选库与操作回执篡改，新增路径白名单不能自授归属", () => fixture(async f => {
    const fake = path.join(f.cfg.output, "maintenance/sqlite-compactions", "b".repeat(32)); fs.mkdirSync(fake, { recursive: true });
    const fakeFile = path.join(fake, "candidate.sqlite"); fs.copyFileSync(path.join(f.cfg.output, "rag/vectors.sqlite"), fakeFile);
    assert.throws(() => planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "must-not-backup") }), /闭包/);
    fs.unlinkSync(fakeFile); fs.rmdirSync(fake);
    const input = await approved(f); await applyStorageCompaction(f.cfg, input);
    const original = path.join(f.cfg.output, `maintenance/sqlite-compactions/${input.id}/original.sqlite`), bytes = fs.readFileSync(original); fs.appendFileSync(original, "broken");
    try { assert.throws(() => planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "damaged-original-backup") }), /闭包/); } finally { fs.writeFileSync(original, bytes); }
    const prepared = path.join(f.cfg.output, `maintenance/sqlite-compactions/${input.id}/prepared.json`), json = fs.readFileSync(prepared, "utf8");
    fs.writeFileSync(prepared, json.replace('"version": 1', '"version": 1,"version": 1'));
    assert.throws(() => statusStorageCompaction(f.cfg, input.id), /duplicate/);
}));

test("安装恢复前保护资料漂移即拒绝，不能先移动候选再事后发现引用已变", () => fixture(async f => {
    const input = await approved(f);
    await assert.rejects(() => applyStorageCompaction(f.cfg, input, { point: phase => { if (phase === "after-old-unlink") throw new Error("interrupted"); } }), /interrupted/);
    const status = statusStorageCompaction(f.cfg, input.id), directory = path.join(f.cfg.output, `maintenance/sqlite-compactions/${input.id}`), original = files(directory);
    assert.equal(status.installation?.physical, "old-preserved");
    const source = path.join(f.cfg.output, "knowledge.md"), bytes = fs.readFileSync(source); fs.appendFileSync(source, "\nnew retained reference\n");
    try { await assert.rejects(() => resumeStorageCompaction(f.cfg, input), /resume-protection-stale/); assert.deepEqual(files(directory), original); assert.equal(fs.existsSync(path.join(f.cfg.output, "rag/vectors.sqlite")), false); }
    finally { fs.writeFileSync(source, bytes); }
    assert.equal((await resumeStorageCompaction(f.cfg, input)).status, "complete");
}));

test("空间不足和日志写入故障保留明确阶段，取消不自动重放紧凑化", () => fixture(async f => {
    const input = await approved(f), before = await inspectVectorDatabase(f.cfg), operation = path.join(f.cfg.output, `maintenance/sqlite-compactions/${input.id}`);
    const nativeFs = require("node:fs") as typeof import("node:fs");
    const free = mock.method(nativeFs, "statfsSync", () => ({ bavail: 0n, bsize: 4096n }));
    try { await assert.rejects(() => applyStorageCompaction(f.cfg, input), /insufficient-space/); assert.equal(fs.existsSync(operation), false); }
    finally { free.mock.restore(); }
    const controller = new AbortController();
    await assert.rejects(() => applyStorageCompaction(f.cfg, input, { signal: controller.signal, point: phase => { if (phase === "candidate-verified") controller.abort(); } }));
    assert.equal(statusStorageCompaction(f.cfg, input.id).stage, "candidate-verified");
    assert.equal((await inspectVectorDatabase(f.cfg)).sha256, before.sha256);
    const writeFile = nativeFs.writeFileSync; let injected = 0;
    const writeFailure = mock.method(nativeFs, "writeFileSync", (...args: Parameters<typeof fs.writeFileSync>) => {
        if (typeof args[1] === "string" && args[1].includes("sqlite-compaction-checkpoint-intent")) { injected++; const error = new Error("synthetic disk full") as NodeJS.ErrnoException; error.code = "ENOSPC"; throw error; }
        return writeFile(...args);
    });
    try { await assert.rejects(() => resumeStorageCompaction(f.cfg, input)); }
    finally { writeFailure.mock.restore(); }
    assert.equal(injected, 1); // 明确证明故障注入击中实际日志写入，不能仅靠测试期望失败。
    assert.equal((await inspectVectorDatabase(f.cfg)).sha256, before.sha256);
    // 独占文件已创建却未完整写入，查询拒绝损坏记录；不能删除空文件后自动重试。
    assert.equal(fs.existsSync(path.join(operation, "checkpoint-intent.json")), true);
    assert.throws(() => statusStorageCompaction(f.cfg, input.id));
    await assert.rejects(() => resumeStorageCompaction(f.cfg, input));
}));

test("候选验证后被篡改会阻断checkpoint，原库保持且不会覆盖错误候选", () => fixture(async f => {
    const input = await approved(f), before = await inspectVectorDatabase(f.cfg), operation = path.join(f.cfg.output, `maintenance/sqlite-compactions/${input.id}`);
    await assert.rejects(() => applyStorageCompaction(f.cfg, input, { point: phase => {
        if (phase === "candidate-verified") { fs.appendFileSync(path.join(operation, "candidate.sqlite"), "synthetic-corruption"); throw new Error("synthetic-candidate-changed"); }
    } }), /candidate-changed/);
    const changed = fs.readFileSync(path.join(operation, "candidate.sqlite"));
    await assert.rejects(() => resumeStorageCompaction(f.cfg, input), /candidate-changed/);
    assert.equal(fs.existsSync(path.join(operation, "checkpoint-intent.json")), false);
    assert.equal((await inspectVectorDatabase(f.cfg)).sha256, before.sha256); assert.deepEqual(fs.readFileSync(path.join(operation, "candidate.sqlite")), changed);
}));
