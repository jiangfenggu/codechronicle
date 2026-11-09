/**
 * STORAGE-2 验收使用临时原生项目、真实 SQLite/WAL 和真实固定 worker。
 * 这些都是合成测试材料；不启动业务构建、不请求真实模型，不把模拟资料当作真实效果评测。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { hash, safeJoin } from "./paths";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planStorageMaintenance, reviewStorageMaintenance, applyStorageMaintenance, statusStorageMaintenance, inspectVectorDatabase } from "./storage-maintenance";
import { parseStorageMaintenance } from "./storage-maintenance-config";
import { parseStorageOperation, parseStoragePlanRecord } from "./storage-maintenance-validation";
import { loadStorageOperation, storagePlanPath, storageOperationRoot } from "./storage-maintenance-store";
import { acquireVectorDatabase } from "./vector-database";
import { vectorFiles } from "./vector-database-files";
import { inspectProjectStorage } from "./storage-inspect";
import { projectMain } from "./cli";
import { acquireLock } from "./lock";
import { withCancellation } from "../cancellation";
import { runExpect } from "../exec";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig } from "./types";
import type { StoragePlanRecord } from "./storage-maintenance-types";

interface Fixture { base: string; config: string; cfg: ProjectConfig; db: DatabaseSync; backup: string }

/** 所有删除仅限本测试独占创建的 os.tmpdir 子目录；先核对最终路径再清理。 */
async function fixture(action: (f: Fixture) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "storage-maintenance-test-"));
  let db: DatabaseSync | undefined;
  try {
    const root = path.join(base, "source"), output = path.join(base, "output"), config = path.join(base, "project.config.json");
    fs.mkdirSync(root); fs.writeFileSync(path.join(root, "main.py"), "def test_material(): return 1\n");
    fs.writeFileSync(config, JSON.stringify({ root, output, storageMaintenance: { enabled: true, allowSqliteMaintenance: true } }));
    const cfg = loadProjectConfig(config); await buildProjectIndex(cfg);
    fs.mkdirSync(path.join(output, "rag"), { recursive: true });
    db = new DatabaseSync(path.join(output, "rag/vectors.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1;");
    db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)").run("test-material", "1", "input", "root/main.py", "file", 1, 1, 1, Buffer.from([0,0,128,63]));
    const prepared = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
    const backup = await runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(base, "backup") });
    await action({ base, cfg, config, db, backup: backup.directory });
  } finally {
    try { db?.close(); } catch { /* 个别测试已经显式关闭连接。 */ }
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith("storage-maintenance-test-")); fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 权威/源码比较包含字节和 mtime，排除明确授权的维护记录与 SQLite 自己管理的 sidecar。 */
function authority(cfg: ProjectConfig) {
  return [cfg.root, cfg.output].map(root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const full = path.join(entry.parentPath, entry.name), relative = path.relative(root, full).replaceAll("\\", "/");
    return { relative, full };
  }).filter(row => !row.relative.startsWith("rag/") && !row.relative.startsWith("maintenance/storage-") && !row.relative.endsWith(".lock"))
    .map(row => [row.relative, hash(fs.readFileSync(row.full)), fs.statSync(row.full).mtimeMs]).sort());
}

async function approved(f: Fixture): Promise<StoragePlanRecord> {
  const record = await planStorageMaintenance(f.cfg, "sqlite-maintain", f.backup);
  return reviewStorageMaintenance(f.cfg, { id: record.plan.id, expectedHash: record.planHash, decision: "accept", note: "测试材料：核对完整备份后执行 checkpoint" });
}
const input = (record: StoragePlanRecord) => ({ id: record.plan.id, operationId: record.plan.id, expectedHash: record.planHash, approvalHash: record.reviews.at(-1)!.approvalHash });

test("维护配置严格默认关闭，未知字段和未实现动作拒绝", async () => fixture(async f => {
  assert.equal(parseStorageMaintenance(undefined), undefined); assert.equal(parseStorageMaintenance({})!.enabled, false);
  for (const raw of [null, [], { enabled: "true" }, { minFreeBytes: null }, { maxDatabaseBytes: 0 }, { allowDelete: true }]) assert.throws(() => parseStorageMaintenance(raw));
  await assert.rejects(() => planStorageMaintenance({ ...f.cfg, storageMaintenance: undefined }, "sqlite-maintain", f.backup), /默认关闭/);
  for (const kind of ["purge", "retention", "sqlite-migrate"]) await assert.rejects(() => planStorageMaintenance(f.cfg, kind, f.backup), /尚未交付/);
}));

test("真实 WAL 计划/审核不改库，checkpoint 保留全行摘要和权威文件，完成重试不重放", async () => fixture(async f => {
  const before = authority(f.cfg), database = vectorFiles(f.cfg.output, 2048000000);
  assert.ok(database.wal.bytes > 0);
  const record = await approved(f);
  assert.deepEqual(vectorFiles(f.cfg.output, 2048000000), database);
  const completed = await applyStorageMaintenance(f.cfg, input(record));
  assert.equal(completed?.status, "complete"); assert.equal(completed?.checkpoint?.busy, 0);
  assert.equal(completed?.before.contentHash, completed?.after?.contentHash); assert.equal(completed?.after?.rows, 1);
  assert.equal(vectorFiles(f.cfg.output, 2048000000).wal.bytes, 0);
  assert.deepEqual(authority(f.cfg), before);
  assert.equal(inspectProjectBackup(f.backup).status, "complete");
  const statusBefore = fs.readFileSync(safeJoin(f.cfg.output, `${storageOperationRoot(record.plan.id)}/000003.json`));
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).status, "complete");
  assert.deepEqual(await applyStorageMaintenance(f.cfg, input(record)), completed);
  assert.deepEqual(fs.readFileSync(safeJoin(f.cfg.output, `${storageOperationRoot(record.plan.id)}/000003.json`)), statusBefore);
  assert.equal(inspectProjectStorage(f.cfg).status, "complete");
}));

test("备份缺失、authority 档位、不同项目、损坏和过期 WAL 均不能生成维护计划", async () => fixture(async f => {
  await assert.rejects(() => planStorageMaintenance(f.cfg, "sqlite-maintain", path.join(f.base, "missing")));
  const plan = planProjectBackup({ config: f.config, kind: "authority", output: path.join(f.base, "authority-plan") });
  const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "authority") });
  await assert.rejects(() => planStorageMaintenance(f.cfg, "sqlite-maintain", backup.directory), /完整备份/);
  f.db.exec("UPDATE vectors SET file_hash='changed'");
  await assert.rejects(() => planStorageMaintenance(f.cfg, "sqlite-maintain", f.backup), /WAL|备份/);
}));

test("审核与执行绑定精确计划、批准、身份和配置，不接受篡改或旧修订", async () => fixture(async f => {
  const record = await approved(f), before = vectorFiles(f.cfg.output, 2048000000);
  await assert.rejects(() => applyStorageMaintenance(f.cfg, { ...input(record), expectedHash: "0".repeat(64) }), /不匹配/);
  await assert.rejects(() => applyStorageMaintenance(f.cfg, { ...input(record), operationId: "0".repeat(32) }), /绑定/);
  f.cfg.contextChars++;
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)), /变化/); f.cfg.contextChars--;
  const rejected = await reviewStorageMaintenance(f.cfg, { id: record.plan.id, expectedHash: record.planHash, decision: "reject", note: "测试拒绝" });
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(rejected)), /不匹配/);
  assert.deepEqual(vectorFiles(f.cfg.output, 2048000000), before);
  const bad = structuredClone(record); bad.plan.steps = ["arbitrary" as "checkpoint-wal-truncate"];
  assert.throws(() => parseStoragePlanRecord(bad));
}));

test("活动项目锁、服务锁、服务转换门和向量连接锁均阻断维护", async () => fixture(async f => {
  const record = await approved(f);
  for (const name of [".project.lock", ".service-transition.lock", ".vector-database.lock", "service-jobs/.service.lock"]) {
    const full = path.join(f.cfg.output, name); fs.mkdirSync(path.dirname(full), { recursive: true });
    const release = acquireLock(full);
    try { await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)), /锁|使用|停止/); } finally { release(); }
  }
  const release = acquireVectorDatabase(f.cfg.output);
  try { assert.throws(() => planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "blocked") }), /锁/); } finally { release(); }
}));

test("SQLite 外部读事务令 checkpoint busy，失败保留日志且精确重试不再执行", async () => fixture(async f => {
  const record = await approved(f);
  const reader = new DatabaseSync(path.join(f.cfg.output, "rag/vectors.sqlite"));
  reader.exec("BEGIN; SELECT * FROM vectors;");
  try { await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)), /SQLite|预期/); }
  finally { reader.exec("ROLLBACK"); reader.close(); }
  const status = statusStorageMaintenance(f.cfg, record.plan.id); assert.equal(status.status, "failed");
  assert.equal(status.journal?.checkpoint?.busy, 1); assert.equal(status.journal?.error, "sqlite-checkpoint-busy");
  assert.equal((await applyStorageMaintenance(f.cfg, input(record)))?.status, "failed");
  assert.equal(loadStorageOperation(f.cfg.output, record.plan.id, 1000000)?.journals.length, 3);
}));

test("运行中取消保留中断，不回放；取消前没有操作记录时不启动 worker", async () => fixture(async f => {
  const record = await approved(f), controller = new AbortController();
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record), { signal: controller.signal, point: point => { if (point === "before-worker") controller.abort(); } }));
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).status, "interrupted");
  assert.equal((await applyStorageMaintenance(f.cfg, input(record)))?.status, "interrupted");
  const already = new AbortController(); already.abort();
  await assert.rejects(() => withCancellation(already.signal, () => applyStorageMaintenance(f.cfg, input(record))));
}));

test("执行前资料变化被最后核验阻断；checkpoint 后新增行不会生成成功回执", async () => fixture(async f => {
  const record = await approved(f);
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record), { point: point => { if (point === "before-worker") f.db.exec("UPDATE vectors SET input_hash='changed-before'"); } }));
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).status, "failed");
  const plan = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "fresh-plan") });
  const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "fresh-backup") });
  f.backup = backup.directory; const next = await approved(f);
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(next), { point: point => { if (point === "after-worker") f.db.exec("UPDATE vectors SET input_hash='changed-after'"); } }));
  assert.equal(statusStorageMaintenance(f.cfg, next.plan.id).status, "failed");
}));

test("损坏 schema、额外触发器、向量非有限数值和超限检查不执行 checkpoint", async () => fixture(async f => {
  f.db.exec("CREATE TRIGGER injected AFTER INSERT ON vectors BEGIN SELECT 1; END;");
  await assert.rejects(() => inspectVectorDatabase(f.cfg)); f.db.exec("DROP TRIGGER injected;");
  const invalid = Buffer.alloc(4); invalid.writeFloatLE(NaN);
  f.db.prepare("UPDATE vectors SET vector=?").run(invalid); await assert.rejects(() => inspectVectorDatabase(f.cfg));
  await assert.rejects(() => inspectVectorDatabase({ ...f.cfg, storageMaintenance: { ...f.cfg.storageMaintenance!, maxDatabaseBytes: 1 } }));
}));

test("状态查询保持只读，历史完成与当前变化分开，缺失/篡改日志不能冒充成功", async () => fixture(async f => {
  const record = await approved(f); await applyStorageMaintenance(f.cfg, input(record));
  const last = safeJoin(f.cfg.output, `${storageOperationRoot(record.plan.id)}/000003.json`);
  const bytes = fs.readFileSync(last), mtime = fs.statSync(last).mtimeMs;
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).current, true);
  f.db.exec("UPDATE vectors SET file_hash='later'");
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).current, false);
  assert.deepEqual(fs.readFileSync(last), bytes); assert.equal(fs.statSync(last).mtimeMs, mtime);
  const saved = path.join(f.base, "last-journal.json"); fs.renameSync(last, saved);
  assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).status, "incomplete");
  fs.renameSync(saved, last);
  const raw = JSON.parse(bytes.toString()) as Record<string, unknown>; raw.after = null;
  assert.throws(() => parseStorageOperation(raw));
  fs.renameSync(safeJoin(f.cfg.output, `${storageOperationRoot(record.plan.id)}/000002.json`), path.join(f.base, "middle-journal.json"));
  assert.throws(() => statusStorageMaintenance(f.cfg, record.plan.id), /计划|日志/);
}));

test("维护主库和 sidecar 拒绝硬链接，身份缺失不自动创建", async () => fixture(async f => {
  fs.linkSync(path.join(f.cfg.output, "rag/vectors.sqlite"), path.join(f.base, "alias.sqlite"));
  await assert.rejects(() => planStorageMaintenance(f.cfg, "sqlite-maintain", f.backup));
  fs.unlinkSync(path.join(f.base, "alias.sqlite"));
  fs.renameSync(path.join(f.cfg.output, "knowledge/project-identity.json"), path.join(f.base, "identity.json"));
  await assert.rejects(() => planStorageMaintenance(f.cfg, "sqlite-maintain", f.backup));
  assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/project-identity.json")), false);
}));

test("维护 CLI 参数在索引前拒绝重复、跨动作、缺项和未实现种类", async () => fixture(async f => {
  const before = authority(f.cfg);
  for (const args of [
    ["storage-plan", "--config", f.config, "--kind", "sqlite-maintain"],
    ["storage-plan", "--config", f.config, "--kind", "sqlite-migrate", "--backup", f.backup],
    ["storage-status", "--config", f.config, "--operation-id", "../../bad"],
    ["storage-status", "--config", f.config, "--operation-id", "a".repeat(32), "--apply"],
    ["storage-status", "--config", f.config, "--config", f.config, "--operation-id", "a".repeat(32)],
    ["storage-review", "--config", f.config, "--id", "a".repeat(32), "--expected-hash", "a".repeat(64), "--decision", "revise", "--note", "test"],
  ]) await assert.rejects(() => projectMain(args));
  assert.deepEqual(authority(f.cfg), before);
  const record = await approved(f);
  assert.equal(await projectMain(["storage-status", "--config", f.config, "--operation-id", record.plan.id]), 0);
  assert.ok(fs.existsSync(safeJoin(f.cfg.output, storagePlanPath(record.plan.id))));
}));

test("停止全部连接后的 WAL 模式数据库可检查和维护，不把空 sidecar 误判为损坏", async () => fixture(async f => {
  f.db.close();
  const before = vectorFiles(f.cfg.output, 2048000000), names = fs.readdirSync(path.join(f.cfg.output, "rag")).sort();
  const inspected = await inspectVectorDatabase(f.cfg);
  assert.equal(inspected.rows, 1); assert.deepEqual(vectorFiles(f.cfg.output, 2048000000), before);
  assert.deepEqual(fs.readdirSync(path.join(f.cfg.output, "rag")).sort(), names);
  const prepared = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "closed-plan") });
  f.backup = (await runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.base, "closed-backup") })).directory;
  const record = await approved(f);
  assert.equal((await applyStorageMaintenance(f.cfg, input(record)))?.status, "complete");
}));

test("维护完成日志可进入 authority 备份并新目录恢复，不要求恢复派生数据库或原备份路径", async () => fixture(async f => {
  const record = await approved(f); await applyStorageMaintenance(f.cfg, input(record));
  const planned = planProjectBackup({ config: f.config, kind: "authority", output: path.join(f.base, "history-plan") });
  const backup = await runProjectBackup({ plan: planned.directory, expectedHash: planned.planHash, output: path.join(f.base, "history-backup") });
  const restore = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "restore-plan") });
  const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.base, "restored") });
  const status = statusStorageMaintenance({ ...f.cfg, output: restored.directory }, record.plan.id);
  assert.equal(status.status, "complete"); assert.equal(status.current, false);
  assert.equal(inspectProjectStorage({ ...f.cfg, output: restored.directory }).status, "complete");
}));

test("磁盘空间预检失败不会创建操作材料；临时写入失败保留已完成日志", async () => fixture(async f => {
  const record = await approved(f), nativeFs = require("node:fs") as typeof import("node:fs"), original = nativeFs.statfsSync;
  // 真实 SQLite 和日志仍在临时目录；只模拟系统报告磁盘已满，避免实际耗尽用户磁盘。
  Object.defineProperty(nativeFs, "statfsSync", { value: () => ({ bavail: 0n, bsize: 4096n }), configurable: true });
  try { await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)), /空间不足/); }
  finally { Object.defineProperty(nativeFs, "statfsSync", { value: original, configurable: true }); }
  assert.equal(fs.existsSync(safeJoin(f.cfg.output, storageOperationRoot(record.plan.id))), false);
  // 模拟最后一份回执不可写，保留原冲突文件；状态读取明确报告损坏，不将物理完成冒充成功。
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record), { point: point => {
    if (point === "before-complete") fs.mkdirSync(safeJoin(f.cfg.output, `${storageOperationRoot(record.plan.id)}/000003.json`));
  } }));
  assert.throws(() => statusStorageMaintenance(f.cfg, record.plan.id));
  assert.equal(vectorFiles(f.cfg.output, 2048000000).wal.bytes, 0);
}));

test("备份负载篡改和身份变化在执行前阻断；预备记录缺失不得自动补造", async () => fixture(async f => {
  const record = await approved(f), backupDb = path.join(f.backup, "output/rag/vectors.sqlite"), bytes = fs.readFileSync(backupDb);
  fs.appendFileSync(backupDb, "changed"); await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)));
  fs.writeFileSync(backupDb, bytes);
  const identity = path.join(f.cfg.output, "knowledge/project-identity.json"), original = fs.readFileSync(identity);
  fs.writeFileSync(identity, original.toString().replace(/"id": "[^"]+"/, '"id": "other-test-project"'));
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record))); fs.writeFileSync(identity, original);
  const operationRoot = safeJoin(f.cfg.output, storageOperationRoot(record.plan.id)); fs.mkdirSync(operationRoot, { recursive: true });
  await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record)), /不完整/);
  assert.deepEqual(fs.readdirSync(operationRoot), []);
}));

test("阻塞的 SQLite 子进程超时或取消后终止，结果保留 interrupted 而非 complete", async () => {
  for (const mode of ["timeout", "cancel"] as const) await fixture(async f => {
    const record = await approved(f), controller = new AbortController();
    const reader = new DatabaseSync(path.join(f.cfg.output, "rag/vectors.sqlite"));
    let timer: NodeJS.Timeout | undefined;
    try {
      await assert.rejects(() => applyStorageMaintenance(f.cfg, input(record), {
        signal: controller.signal, checkpointTimeoutMs: mode === "timeout" ? 200 : 120000,
        point: point => {
          if (point === "before-checkpoint-worker") {
            reader.exec("BEGIN; SELECT * FROM vectors;");
            if (mode === "cancel") timer = setTimeout(() => controller.abort(), 200);
          }
        },
      }));
    } finally { clearTimeout(timer); reader.close(); }
    assert.equal(statusStorageMaintenance(f.cfg, record.plan.id).status, "interrupted");
    assert.equal((await applyStorageMaintenance(f.cfg, input(record)))?.status, "interrupted");
  });
});

test("真实 CLI 完成计划、审核、checkpoint 和状态，stdout 保持可解析 JSON", async () => fixture(async f => {
  const cli = async (args: string[]) => {
    const result = await runExpect(process.execPath, [path.join(__dirname, "cli.js"), ...args, "--config", f.config], [0], { timeoutMs: 30000, maxBuffer: 1000000 });
    return JSON.parse(result.stdout) as Record<string, unknown>;
  };
  const planned = await cli(["storage-plan", "--kind", "sqlite-maintain", "--backup", f.backup]) as unknown as StoragePlanRecord;
  const reviewed = await cli(["storage-review", "--id", planned.plan.id, "--expected-hash", planned.planHash, "--decision", "accept", "--note", "CLI 合成验收材料"]) as unknown as StoragePlanRecord;
  const completed = await cli(["storage-apply", "--id", planned.plan.id, "--operation-id", planned.plan.id, "--expected-hash", planned.planHash, "--approval-hash", reviewed.reviews.at(-1)!.approvalHash]);
  assert.equal(completed.status, "complete");
  const status = await cli(["storage-status", "--operation-id", planned.plan.id]);
  assert.equal(status.status, "complete"); assert.equal(status.current, true);
}));
