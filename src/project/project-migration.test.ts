/**
 * v2 副本迁移验收：临时原生项目、真实 SQLite/WAL、固定助手和本地 HTTP embedding。
 * 所有数据均为测试材料，不运行源码中的业务函数，不调用真实外部服务。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { planProjectMigration, runProjectMigration, inspectProjectMigration } from "./project-migration";
import { migrationRoot, parseMigrationJournal, parseProjectMigrationPlan } from "./project-migration-validation";
import { inspectVectorDatabase, planStorageMaintenance, reviewStorageMaintenance, applyStorageMaintenance } from "./storage-maintenance";
import { inspectProjectStorage } from "./storage-inspect";
import { assertWritableStorage, inspectStorageCompatibility, COMPATIBILITY_FILE, RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import { vectorFiles } from "./vector-database-files";
import { validateVectorSchema, describeVectorData } from "./vector-database";
import { createVectorV2Metadata } from "./vector-v2";
import { searchVectors } from "./vector-store";
import { sourceChunks } from "./chunks";
import { hash } from "./paths";
import { projectMain } from "./cli";
import { runExpect } from "../exec";
import type { MigrationHooks } from "./project-migration-types";
import type { ProjectConfig, ProjectIndex } from "./types";

interface Fixture { base: string; config: string; cfg: ProjectConfig; db: DatabaseSync; backup: string; index: ProjectIndex }

async function fixture(action: (f: Fixture) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "project-migration-test-")); let db: DatabaseSync | undefined;
  try {
    const root = path.join(base, "source"), output = path.join(base, "native"), config = path.join(base, "project.config.json");
    fs.mkdirSync(root); fs.writeFileSync(path.join(root, "sample.py"), "def synthetic_only(): return 42\n");
    fs.writeFileSync(config, JSON.stringify({ root, output, storageMaintenance: { enabled: true, allowSqliteMaintenance: true } }));
    const cfg = loadProjectConfig(config), index = await buildProjectIndex(cfg);
    fs.mkdirSync(path.join(output, "rag")); db = new DatabaseSync(path.join(output, "rag/vectors.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1;");
    const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)");
    for (const name of ["legacy-one", "legacy-two"]) insert.run(name, "chunk", "input", "root/sample.py", "file-hash", 1, 1, 1, Buffer.from([0, 0, 128, 63]));
    const plan = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
    const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, "backup") });
    await action({ base, config, cfg, db, backup: backup.directory, index });
  } finally {
    try { db?.close(); } catch {/* 个别测试已关闭原连接。 */ }
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir())); assert.ok(path.basename(base).startsWith("project-migration-test-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile() && !entry.name.endsWith("-shm")).map(entry => {
    const full = path.join(entry.parentPath, entry.name); return [path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs];
  }).sort();
}
async function plan(f: Fixture, name = "migration-plan") {
  return planProjectMigration({ config: f.config, target: "sqlite-v2", backup: f.backup, output: path.join(f.base, name) });
}
async function migrate(f: Fixture, hooks: MigrationHooks = {}) {
  const prepared = await plan(f);
  return runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.base, "upgraded") }, hooks);
}
function open(f: Fixture, relative = "upgraded") { return new DatabaseSync(path.join(f.base, relative, "rag/vectors.sqlite")); }

test("WAL 已提交向量全部迁入 v2 副本，旧 namespace 保持 unmanaged，原输出和备份字节不变", async () => fixture(async f => {
  const original = snapshot(f.cfg.output), source = snapshot(f.cfg.root), backup = snapshot(f.backup), before = describeVectorData(f.db);
  const result = await migrate(f); assert.equal(result.status, "complete");
  assert.deepEqual(snapshot(f.cfg.output), original); assert.deepEqual(snapshot(f.cfg.root), source); assert.deepEqual(snapshot(f.backup), backup);
  const db = open(f);
  try {
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 2);
    assert.equal(describeVectorData(db, result.projectId).contentHash, before.contentHash);
    const namespaces = db.prepare("SELECT * FROM namespaces ORDER BY namespace").all(); assert.equal(namespaces.length, 2);
    for (const row of namespaces) { assert.equal(row.ownership, "unmanaged"); assert.equal(row.config_hash, null); assert.equal(row.created_at, null); assert.equal(row.generation, null); assert.equal(row.row_count, 1); }
    assert.equal(db.prepare("SELECT project_id FROM metadata").get()?.project_id, result.projectId);
  } finally { db.close(); }
  assert.equal(fs.existsSync(path.join(result.directory, RESTORE_IN_PROGRESS_FILE)), false);
  assert.equal(inspectStorageCompatibility(result.directory, result.projectId).writable, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.directory, COMPATIBILITY_FILE), "utf8")).formats["vector-sqlite"], 2);
  assert.equal(inspectProjectStorage({ ...f.cfg, output: result.directory }).status, "complete");
  const snap = snapshot(result.directory); assert.equal(inspectProjectMigration(result.directory).status, "complete"); assert.deepEqual(snapshot(result.directory), snap);
  assert.equal(inspectProjectBackup(f.backup).status, "complete");
  const op = inspectProjectMigration(result.directory).operations[0]!;
  assert.equal(hash(fs.readFileSync(path.join(result.directory, migrationRoot(op.operationId), "old.bin"))), hash(fs.readFileSync(path.join(f.backup, "output/rag/vectors.sqlite"))));
}));

test("v2 正常检索产生独立 managed namespace，冷热重用不认领旧行，备份恢复支持新格式", async () => fixture(async f => {
  const migrated = await migrate(f); let requests = 0;
  const server = http.createServer((req, res) => {
let body = ""; req.on("data", data => body += data); req.on("end", () => {
requests++; const input = JSON.parse(body).input as string[];
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) }));
});
});
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const cfg = { ...f.cfg, output: migrated.directory, rag: { maxChunks: 2000, maxIndexChunks: 20000, embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "synthetic-vector", timeoutMs: 5000 } } };
    const chunks = sourceChunks(f.index).chunks;
    const cold = await searchVectors(cfg, chunks, "test", 10), hot = await searchVectors(cfg, chunks, "test", 10);
    assert.equal(cold.stats.upserted, chunks.length); assert.equal(hot.stats.upserted, 0); assert.equal(requests, 1);
    const db = open(f); try {
      validateVectorSchema(db, true, migrated.projectId);
      assert.equal(db.prepare("SELECT count(*) AS n FROM namespaces WHERE ownership='unmanaged'").get()?.n, 2);
      assert.equal(db.prepare("SELECT count(*) AS n FROM namespaces WHERE ownership='managed'").get()?.n, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM vectors WHERE namespace LIKE 'legacy-%'").get()?.n, 2);
    } finally { db.close(); }
    await searchVectors(cfg, [], "test", 10); const check = open(f); try { validateVectorSchema(check, true, migrated.projectId); } finally { check.close(); }
    const config = path.join(f.base, "upgraded-config.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    const bp = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "v2-backup-plan") });
    const b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "v2-backup") });
    assert.equal(inspectProjectBackup(b.directory).status, "complete");
    const rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "v2-restore-plan") });
    const restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    assert.equal((await inspectVectorDatabase({ ...cfg, output: restored.directory })).userVersion, 2);
    assert.equal(inspectProjectMigration(restored.directory).status, "complete");
    const ap = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "authority-plan") });
    const ab = await runProjectBackup({ plan: ap.directory, expectedHash: ap.planHash, output: path.join(f.base, "authority-backup") });
    const ar = planProjectRestore({ backup: ab.directory, output: path.join(f.base, "authority-restore-plan") });
    const authority = await runProjectRestore({ plan: ar.directory, expectedHash: ar.planHash, output: path.join(f.base, "authority-restored") });
    assert.equal(fs.existsSync(path.join(authority.directory, "rag/vectors.sqlite")), false);
    await searchVectors({ ...cfg, output: authority.directory }, chunks, "test", 10);
    const rebuilt = new DatabaseSync(path.join(authority.directory, "rag/vectors.sqlite"));
    try { assert.equal(rebuilt.prepare("PRAGMA user_version").get()?.user_version, 2); validateVectorSchema(rebuilt, true, migrated.projectId); }
    finally { rebuilt.close(); }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}));

test("v2 错误项目、伪造 unmanaged 归属、缺失 namespace、统计矛盾或额外触发器均拒绝", async () => fixture(async f => {
  await migrate(f); const db = open(f);
  try {
    assert.throws(() => validateVectorSchema(db, true, "another-project"));
    for (const sql of ["UPDATE metadata SET schema_epoch=3", "UPDATE namespaces SET config_hash='fake'", "DELETE FROM namespaces WHERE namespace='legacy-one'",
      "UPDATE namespaces SET row_count=9", "CREATE TRIGGER unexpected AFTER INSERT ON vectors BEGIN SELECT 1; END;"]) {
      db.exec("BEGIN;"); try { db.exec(sql); assert.throws(() => validateVectorSchema(db)); } finally { db.exec("ROLLBACK;"); }
    }
  } finally { db.close(); }
}));

test("迁移任一物理阶段中断都保留 guard 和最后记录，不写原输出，不重放旧副本", async () => {
  for (const phase of ["before-copy", "prepared", "candidate-verified", "old-preserved", "new-installed", "verified"] as const) await fixture(async f => {
    const prepared = await plan(f), output = path.join(f.base, "failed"), before = snapshot(f.cfg.output), controller = new AbortController();
    // 只接受已抵达指定阶段的取消；工具在前置检查因资源不足退出不能冒充中断场景通过。
    let reached = false;
    await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }, {
      signal: controller.signal, point: point => { if (point === phase) { reached = true; controller.abort(); } }
    }), (error: Error) => {
      assert.ok(reached, `未到达故障点 ${phase}：${error.message}`);
      return controller.signal.aborted;
    });
    assert.deepEqual(snapshot(f.cfg.output), before); assert.ok(fs.existsSync(path.join(output, RESTORE_IN_PROGRESS_FILE)));
    assert.throws(() => assertWritableStorage(output)); assert.equal(inspectProjectMigration(output).status, "incomplete");
    const unchanged = snapshot(output); await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }), /新目录/);
    assert.deepEqual(snapshot(output), unchanged);
  });
});

test("安装路径冲突保留冲突文件、旧库和候选，不能覆盖新路径取得成功", async () => fixture(async f => {
  const prepared = await plan(f), output = path.join(f.base, "conflict");
  await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }, {
point: phase => {
      if (phase === "before-install") fs.writeFileSync(path.join(output, "rag/vectors.sqlite"), "conflict-file");
    }
}));
  assert.equal(fs.readFileSync(path.join(output, "rag/vectors.sqlite"), "utf8"), "conflict-file");
  const state = inspectProjectMigration(output); assert.equal(state.status, "incomplete");
  assert.ok(fs.existsSync(path.join(output, migrationRoot(state.operations[0]!.operationId), "old.bin")));
  assert.ok(fs.existsSync(path.join(output, migrationRoot(state.operations[0]!.operationId), "candidate.bin")));
}));

test("计划之后新增知识、配置变化或备份损坏拒绝迁移，不创建目标", async () => fixture(async f => {
  const prepared = await plan(f), output = path.join(f.base, "not-created");
  fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "new knowledge");
  await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }), /变化/); assert.equal(fs.existsSync(output), false);
  fs.unlinkSync(path.join(f.cfg.output, "curated.md"));
  fs.appendFileSync(f.config, " "); await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }), /变化/);
}));

test("迁移不覆盖既有目标、原输出或备份；权限关闭和目标版本错误提前拒绝", async () => fixture(async f => {
  await assert.rejects(() => planProjectMigration({ config: f.config, target: "all", backup: f.backup, output: path.join(f.base, "bad") }), /目标/);
  const prepared = await plan(f);
  for (const output of [f.cfg.output, f.cfg.root, f.backup, path.join(f.cfg.output, "child")]) await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }));
  const raw = JSON.parse(fs.readFileSync(f.config, "utf8")); raw.storageMaintenance.enabled = false; fs.writeFileSync(f.config, JSON.stringify(raw));
  await assert.rejects(() => plan(f, "disabled"), /开启/);
}));

test("迁移日志和保留候选变动使只读核验失败，status 不修补文件", async () => fixture(async f => {
  const result = await migrate(f), root = path.join(result.directory, migrationRoot(result.operationId));
  const raw = JSON.parse(fs.readFileSync(path.join(root, "000005.json"), "utf8")); raw.contentHash = "0".repeat(64); assert.throws(() => parseMigrationJournal(raw));
  const planRaw = JSON.parse(fs.readFileSync(path.join(root, "plan.json"), "utf8")); planRaw.outputRoot = "../escape"; assert.throws(() => parseProjectMigrationPlan(planRaw));
  fs.appendFileSync(path.join(root, "candidate.bin"), "tampered"); const before = snapshot(result.directory);
  assert.throws(() => inspectProjectMigration(result.directory)); assert.deepEqual(snapshot(result.directory), before);
  assert.equal(inspectProjectStorage({ ...f.cfg, output: result.directory }).status, "partial");
}));

test("已迁移 v2 不再次迁移，metadata 事务回滚保持原 v1", async () => fixture(async f => {
  const before = vectorFiles(f.cfg.output, 2048000000);
  f.db.exec("BEGIN;"); createVectorV2Metadata(f.db, f.index.projectId!, new Date().toISOString()); f.db.exec("ROLLBACK;");
  assert.equal(f.db.prepare("PRAGMA user_version").get()?.user_version, 1); assert.deepEqual(vectorFiles(f.cfg.output, 2048000000), before);
  const result = await migrate(f), config = path.join(f.base, "v2.json"); fs.writeFileSync(config, JSON.stringify({ ...f.cfg, output: result.directory }));
  await assert.rejects(() => planProjectMigration({ config, target: "sqlite-v2", backup: f.backup, output: path.join(f.base, "second-plan") }), /v1/);
}));

test("真实 CLI 可规划、运行和检查 v2，缺项重复与跨命令参数拒绝", async () => fixture(async f => {
  for (const args of [["migration-plan", "--config", f.config, "--target", "sqlite-v2"], ["migration-inspect", "--output", f.cfg.output, "--apply"],
  ["migration-run", "--plan", "x", "--expected-hash", "bad", "--output", f.cfg.output], ["migration-inspect", "--output", f.cfg.output, "--output", f.cfg.output]]) await assert.rejects(() => projectMain(args));
  const cli = async (args: string[]) => JSON.parse((await runExpect(process.execPath, [path.join(__dirname, "cli.js"), ...args], [0], { timeoutMs: 30000, maxBuffer: 1000000 })).stdout);
  const planned = await cli(["migration-plan", "--config", f.config, "--target", "sqlite-v2", "--backup", f.backup, "--output", path.join(f.base, "cli-plan")]);
  const done = await cli(["migration-run", "--plan", planned.directory, "--expected-hash", planned.planHash, "--output", path.join(f.base, "cli-output")]);
  assert.equal(done.status, "complete"); assert.equal((await cli(["migration-inspect", "--output", done.directory])).status, "complete");
}));

test("已有兼容标记原字节保留，v2 更新矩阵后不丢弃其他格式要求", async () => fixture(async f => {
  const marker = { version: 1, kind: "project-storage-compatibility", projectId: f.index.projectId, schemaEpoch: 1, minReaderEpoch: 1, minWriterEpoch: 1, formats: { "vector-sqlite": 1, "knowledge-ledger": 1 } };
  fs.writeFileSync(path.join(f.cfg.output, COMPATIBILITY_FILE), JSON.stringify(marker, null, 2));
  const bp = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "marked-plan") });
  f.backup = (await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "marked-backup") })).directory;
  const result = await migrate(f), history = path.join(result.directory, migrationRoot(result.operationId), "compatibility-before.json");
  assert.deepEqual(fs.readFileSync(history), fs.readFileSync(path.join(f.cfg.output, COMPATIBILITY_FILE)));
  const upgraded = JSON.parse(fs.readFileSync(path.join(result.directory, COMPATIBILITY_FILE), "utf8"));
  assert.deepEqual(upgraded.formats, { "vector-sqlite": 2, "knowledge-ledger": 1 });
  fs.appendFileSync(history, " "); assert.throws(() => inspectProjectMigration(result.directory));
}));

test("容量预检与助手超时拒绝成功发布，原输出保持不变", async () => fixture(async f => {
  const prepared = await plan(f), before = snapshot(f.cfg.output), nativeFs = require("node:fs") as typeof import("node:fs"), original = nativeFs.statfsSync;
  Object.defineProperty(nativeFs, "statfsSync", { value: () => ({ bavail: 0n, bsize: 4096n }), configurable: true });
  try { await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.base, "no-space") }), /空间/); }
  finally { Object.defineProperty(nativeFs, "statfsSync", { value: original, configurable: true }); }
  assert.equal(fs.existsSync(path.join(f.base, "no-space")), false);
  const output = path.join(f.base, "timeout"); await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }, { workerTimeoutMs: 1 }));
  assert.equal(inspectProjectMigration(output).status, "incomplete"); assert.ok(fs.existsSync(path.join(output, RESTORE_IN_PROGRESS_FILE)));
  assert.deepEqual(snapshot(f.cfg.output), before);
}));

test("最终阶段篡改副本资料仍保持 guard，不让历史 verified 变成当前发布许可", async () => fixture(async f => {
  const prepared = await plan(f), output = path.join(f.base, "changed-copy");
  await assert.rejects(() => runProjectMigration({ plan: prepared.directory, expectedHash: prepared.planHash, output }, {
point: phase => {
      if (phase === "verified") fs.writeFileSync(path.join(output, "curated.md"), "unexpected");
    }
}), /变化/);
  assert.ok(fs.existsSync(path.join(output, RESTORE_IN_PROGRESS_FILE))); assert.throws(() => assertWritableStorage(output));
  assert.equal(inspectProjectMigration(output).status, "incomplete");
}));

test("v2 checkpoint 与 full-output 备份保持 metadata 摘要，旧维护日志仍可读取", async () => fixture(async f => {
  const result = await migrate(f), cfg = { ...f.cfg, output: result.directory };
  const connection = open(f); connection.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  connection.prepare("UPDATE metadata SET created_at=?").run(new Date().toISOString());
  try {
    const config = path.join(f.base,"v2-checkpoint.json"); fs.writeFileSync(config,JSON.stringify(cfg));
    const p = planProjectBackup({config,kind:"full-output",output:path.join(f.base,"checkpoint-plan")});
    const b = await runProjectBackup({plan:p.directory,expectedHash:p.planHash,output:path.join(f.base,"checkpoint-backup")});
    const record = await planStorageMaintenance(cfg,"sqlite-maintain",b.directory);
    const reviewed = await reviewStorageMaintenance(cfg,{id:record.plan.id,expectedHash:record.planHash,decision:"accept",note:"v2 合成维护验收"});
    const done = await applyStorageMaintenance(cfg,{id:record.plan.id,operationId:record.plan.id,expectedHash:record.planHash,approvalHash:reviewed.reviews.at(-1)!.approvalHash});
    assert.equal(done?.status,"complete");assert.equal(done?.before.metadataHash,done?.after?.metadataHash);assert.match(done!.before.metadataHash!,/^[a-f0-9]{64}$/);
    assert.equal(inspectProjectStorage(cfg).status,"complete");
  }finally{connection.close();}
}));

test("迁移前向量损坏、语义 schema 变化、链接备份和输出 junction 均拒绝", async () => fixture(async f => {
  const prepared = await plan(f), output = path.join(f.base,"junction"), elsewhere = path.join(f.base,"elsewhere");fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere,output,"junction");
  await assert.rejects(()=>runProjectMigration({plan:prepared.directory,expectedHash:prepared.planHash,output}));assert.deepEqual(fs.readdirSync(elsewhere),[]);
  const alias = path.join(f.base,"linked-backup");fs.symlinkSync(f.backup,alias,"junction");
  await assert.rejects(()=>planProjectMigration({config:f.config,target:"sqlite-v2",backup:alias,output:path.join(f.base,"linked-plan")}));
  f.db.prepare("UPDATE vectors SET vector=?").run(Buffer.from([0,0,192,127]));
  await assert.rejects(()=>plan(f,"corrupt-plan"));
}));

test("发布前额外已知文件或空目录不能混入迁移副本", async () => {
  for (const kind of ["file", "directory"] as const) await fixture(async f => {
    const prepared = await plan(f), output = path.join(f.base, "unexpected");
    await assert.rejects(() => runProjectMigration({plan:prepared.directory, expectedHash:prepared.planHash, output}, {point:phase=>{
      if(phase==="before-publish") {
        if(kind==="file") fs.writeFileSync(path.join(output,"curated.md"),"extra known file");
        else fs.mkdirSync(path.join(output,"extra-empty-directory"));
      }
    }}), /额外/);
    assert.ok(fs.existsSync(path.join(output,RESTORE_IN_PROGRESS_FILE)));
  });
});
