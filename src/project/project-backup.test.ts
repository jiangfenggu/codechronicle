/**
 * RELEASE-2 集成验收：真实文件、SQLite/WAL、原生审核和锁；所有材料均为临时合成项目。
 * 测试证明字节/身份保留及失败语义，不通过模拟回执宣称真实备份完成。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Git } from "../git";
import { buildProjectIndex } from "./index";
import { inspectProjectStorage } from "./storage-inspect";
import { loadProjectConfig } from "./config";
import { planProjectBackup, runProjectBackup, inspectProjectBackup, loadCompleteBackup, assertBackupSpace } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { hash } from "./paths";
import { projectMain } from "./cli";
import { developProject } from "./review";
import { acquireLock } from "./lock";
import { startProjectServer } from "./server";
import { parseBackupManifest, parseBackupPlan, parseRestorePlan } from "./project-backup-validation";
import { backupJoin, createBackupDirectory } from "./project-backup-files";
import { migrateMemory } from "./memory-migration";
import { saveKnowledgeLedger, loadKnowledgeLedger, bindEvidence } from "./domain-store";
import { planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { applyMemoryMaintenance } from "./memory-apply";
import { parseScenarioRule } from "./scenario-rules";
import { assertWritableStorage, RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import { recordNewMemoryCache } from "./cache-manifest-store";
import { writeCacheFile } from "./cache-storage";
import { projectIdentity } from "./identity";
import { embeddingNamespaceParts, embeddingProductionHash } from "./cache-producer-proof";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance, restoreCacheMaintenance } from "./cache-quarantine-operations";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { BackupManifest } from "./project-backup-types";

test("真实源码Markdown和代码路径是原文，备份不把它们当输出依赖；正文篡改仍拒绝", async () => fixture(async f => {
  const content = '# 文档\n[相对源码](../src/missing.ts)\n[绝对示例](/api/tasks)\n' + `示例缓存 rag/vectors/${"a".repeat(64)}/${"b".repeat(64)}.json\n`;
  fs.writeFileSync(path.join(f.cfg.root, "README.md"), content);
  await buildProjectIndex(f.cfg);
  const report = inspectProjectStorage(f.cfg); assert.equal(report.status, "complete", report.blockers.join("\n"));
  const plan = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.directory, "source-backup-plan") });
  const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.directory, "source-backup") });
  assert.equal(inspectProjectBackup(backup.directory).status, "complete");
  const indexPath=path.join(f.cfg.output,"index.json"),indexBytes=fs.readFileSync(indexPath),index=JSON.parse(indexBytes.toString());
  fs.writeFileSync(indexPath,JSON.stringify({...index,cacheReferences:[`rag/vectors/${"a".repeat(64)}/${"b".repeat(64)}.json`]}));
  try{assert.equal(inspectProjectStorage(f.cfg).closure.complete,false,"未知顶层引用不能借源码容器绕过保护");}finally{fs.writeFileSync(indexPath,indexBytes);}
  const object = path.join(f.cfg.output, `knowledge/objects/${hash(content)}.txt`), saved = fs.readFileSync(object);
  fs.appendFileSync(object, "tampered");
  try { assert.equal(inspectProjectStorage(f.cfg).closure.complete, false); assert.throws(() => planProjectBackup({ config:f.config, kind:"full-output",output:path.join(f.directory,"damaged-plan") })); }
  finally { fs.writeFileSync(object, saved); }
}));

test("相同文本同时属于源码与人工说明时继续保护真实产物，历史说明相对输出根解析", async () => fixture(async f => {
  const content = '[操作报告](runs/missing/report.md)\n';
  fs.writeFileSync(path.join(f.cfg.root,"README.md"), content); fs.writeFileSync(path.join(f.cfg.output,"curated.md"),content);
  await buildProjectIndex(f.cfg);
  assert.equal(inspectProjectStorage(f.cfg).closure.complete, false);
  fs.writeFileSync(path.join(f.cfg.output,"curated.md"), "新的无引用人工说明\n"); await buildProjectIndex(f.cfg);
  const report = inspectProjectStorage(f.cfg);
  assert.equal(report.closure.complete, false, "历史curated对象不能因为同时是源码就取消引用保护");
  assert.ok(report.blockers.some(reason=>reason.includes(`knowledge/objects/${hash(content)}.txt`)));
}));

interface Fixture { directory: string; config: string; cfg: ProjectConfig; index: ProjectIndex }

async function fixture(action: (f: Fixture) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "project-backup-test-"));
  try {
    const root = path.join(directory, "source"), output = path.join(directory, "native"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "example.py"), "def sample(): return 42\n");
    const config = path.join(directory, "project.config.json");
    fs.writeFileSync(config, JSON.stringify({ root, output, memoryGovernance: { maintenance: { enabled: true } } }));
    const cfg = loadProjectConfig(config); await action({ directory, config, cfg, index: await buildProjectIndex(cfg) });
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("project-backup-test-")); fs.rmSync(directory, { recursive: true, force: true });
  }
}

function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs];
  }).sort(([a], [b]) => String(a).localeCompare(String(b)));
}

function plan(f: Fixture, kind: "authority" | "full-output" = "full-output", suffix = "") {
  return planProjectBackup({ config: f.config, kind, output: path.join(f.directory, `plan${suffix}`) });
}
async function backup(f: Fixture, kind: "authority" | "full-output" = "full-output") {
  const prepared = plan(f, kind);
  return runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.directory, "backup") });
}

function openVectors(f: Fixture): DatabaseSync {
  const directory = path.join(f.cfg.output, "rag"); fs.mkdirSync(directory, { recursive: true });
  const db = new DatabaseSync(path.join(directory, "vectors.sqlite"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1;");
  db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)").run("fixture", "chunk", "input", "root/example.py", "hash", 1, 1, 1, Buffer.from([0, 0, 128, 63]));
  return db;
}

test("backup plan is read-only and full backup/restore preserves identity and files when original sources disappear", async () => fixture(async f => {
  const before = snapshot(f.cfg.output), source = snapshot(f.cfg.root), prepared = plan(f);
  assert.deepEqual(snapshot(f.cfg.output), before); assert.deepEqual(snapshot(f.cfg.root), source);
  const result = await runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.directory, "backup") });
  assert.deepEqual(snapshot(f.cfg.output), before); assert.deepEqual(snapshot(f.cfg.root), source);
  const inspected = inspectProjectBackup(result.directory); assert.equal(inspected.status, "complete");
  const saved = snapshot(result.directory); assert.equal(inspectProjectBackup(result.directory).status, "complete"); assert.deepEqual(snapshot(result.directory), saved);
  fs.renameSync(f.cfg.root, path.join(f.directory, "source-offline"));
  fs.renameSync(f.cfg.output, path.join(f.directory, "native-offline"));
  const restore = planProjectRestore({ backup: result.directory, output: path.join(f.directory, "restore-plan") });
  const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.directory, "restored") });
  const original = loadCompleteBackup(result.directory).manifest;
  for (const file of original.files) assert.equal(hash(fs.readFileSync(backupJoin(restored.directory, file.path))), file.sha256);
  assert.equal(JSON.parse(fs.readFileSync(path.join(restored.directory, "knowledge/project-identity.json"), "utf8")).id, result.projectId);
  assert.equal(restored.tasks, "not-replayed"); assert.deepEqual(snapshot(result.directory), saved);
}));

test("SQLite backup contains committed WAL rows and restores a standalone verified database", async () => fixture(async f => {
  const db = openVectors(f);
  try {
    const main = path.join(f.cfg.output, "rag/vectors.sqlite"), wal = main + "-wal";
    const mainBefore = hash(fs.readFileSync(main)), walBefore = hash(fs.readFileSync(wal));
    const result = await backup(f); assert.equal(result.databases, 1);
    assert.equal(hash(fs.readFileSync(main)), mainBefore); assert.equal(hash(fs.readFileSync(wal)), walBefore);
    const loaded = loadCompleteBackup(result.directory); assert.ok(!loaded.manifest.files.some(file => /-wal$|-shm$/.test(file.path)));
    const restoredPlan = planProjectRestore({ backup: result.directory, output: path.join(f.directory, "restore-plan") });
    const restored = await runProjectRestore({ plan: restoredPlan.directory, expectedHash: restoredPlan.planHash, output: path.join(f.directory, "restored") });
    const copy = new DatabaseSync(path.join(restored.directory, "rag/vectors.sqlite"), { readOnly: true });
    try { assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM vectors").get()!.n, 1); assert.equal(copy.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok"); }
    finally { copy.close(); }
  } finally { db.close(); }
}));

test("authority backup excludes derived SQLite while keeping all native identity, memory and source snapshots", async () => fixture(async f => {
  const db = openVectors(f);
  try {
    const result = await backup(f, "authority"), manifest = loadCompleteBackup(result.directory).manifest;
    assert.equal(manifest.databases.length, 0); assert.ok(!manifest.files.some(file => /vectors.sqlite/.test(file.path)));
    assert.ok(manifest.files.some(file => file.path.startsWith("knowledge/snapshots/")));
    assert.ok(manifest.exclusions.some(row => row.path === "rag/vectors.sqlite" && row.reason === "derived-not-selected"));
  } finally { db.close(); }
}));

test("backup refuses changed configuration, source output and wrong hashes before creating a result", async () => fixture(async f => {
  const prepared = plan(f), output = path.join(f.directory, "rejected");
  await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: "0".repeat(64), output }));
  fs.appendFileSync(f.config, "\n");
  await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output }), /配置/);
  assert.equal(fs.existsSync(output), false);
  const current = plan(f, "full-output", "-current"); fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "changed after plan");
  await assert.rejects(() => runProjectBackup({ plan: current.directory, expectedHash: current.planHash, output }), /偏离/);
  assert.equal(fs.existsSync(output), false);
}));

test("backup publication detects mid-copy mutation, preserves partial bytes and never publishes manifest", async () => fixture(async f => {
  const prepared = plan(f), output = path.join(f.directory, "interrupted"); let changed = false;
  await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output }, {
    point(point) { if (point === "after-copy" && !changed) { changed = true; fs.appendFileSync(path.join(f.cfg.output, "knowledge.md"), "\nchanged"); } },
  }));
  assert.equal(inspectProjectBackup(output).status, "incomplete"); assert.equal(fs.existsSync(path.join(output, "manifest.json")), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(output, "failure.json"), "utf8")).status, "failed");
  assert.equal(fs.existsSync(path.join(output, "output")), true);
}));

test("cancellation retains incomplete backup and new restore destination without replay", async () => fixture(async f => {
  const prepared = plan(f), controller = new AbortController(), partial = path.join(f.directory, "partial");
  await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: partial }, {
    signal: controller.signal, point(point) { if (point === "after-copy") controller.abort(); },
  }));
  assert.equal(JSON.parse(fs.readFileSync(path.join(partial, "failure.json"), "utf8")).status, "interrupted");
  const good = await runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.directory, "good") });
  const restore = planProjectRestore({ backup: good.directory, output: path.join(f.directory, "restore-plan") });
  const restoreController = new AbortController(), target = path.join(f.directory, "restore-partial");
  await assert.rejects(() => runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: target }, {
    signal: restoreController.signal, point(point) { if (point === "after-copy") restoreController.abort(); },
  }));
  assert.ok(fs.readdirSync(path.join(target, "storage/restores")).length > 0);
  assert.ok(fs.existsSync(path.join(target, RESTORE_IN_PROGRESS_FILE)));
  assert.throws(() => assertWritableStorage(target), /不兼容/);
  await assert.rejects(() => runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: target }), /新目录/);
}));

test("service lifetime gate prevents backups during active service and service starts during offline copy", async () => fixture(async f => {
  const env = "BACKUP_TEST_SERVER_TOKEN"; const previous = process.env[env]; process.env[env] = "backup-test-token-".repeat(3);
  const cfg = { ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: env, allowedActions: ["index" as const], maxQueue: 1, maxJobs: 10, maxBodyBytes: 1024, maxResultBytes: 4000 } };
  try {
    const server = await startProjectServer(cfg); try { assert.throws(() => plan(f), /停止/); } finally { await server.close(); }
    const prepared = plan(f);
    await runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.directory, "backup") }, {
      async point(point) { if (point === "locked") await assert.rejects(() => startProjectServer(cfg)); },
    });
  } finally { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; }
}));

test("active project lock and unsupported linked output are never force-recovered by planning", async () => fixture(async f => {
  const release = acquireLock(path.join(f.cfg.output, ".project.lock"));
  try { assert.throws(() => plan(f), /进程锁/); } finally { release(); }
  const link = path.join(f.cfg.output, "linked.txt"); fs.linkSync(path.join(f.cfg.output, "knowledge.md"), link);
  assert.throws(() => plan(f), /链接/);
}));

test("full backup preserves normal review .git storage but rejects external Git alternates and never executes hooks", async () => fixture(async f => {
  const workspace = path.join(f.cfg.output, "reviews/test/workspace/root"); fs.mkdirSync(workspace, { recursive: true });
  const client = new Git(f.cfg.gitExe, 30000); await client.raw(workspace, ["-c", "init.templateDir=", "init", "--quiet"]);
  fs.writeFileSync(path.join(workspace, "code.py"), "def fixture(): return 1\n");
  await client.raw(workspace, ["add", "--", "code.py"]);
  await client.raw(workspace, ["-c", "user.name=Backup Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "synthetic fixture"]);
  const git = path.join(workspace, ".git"); fs.mkdirSync(path.join(git, "hooks"), { recursive: true });
  fs.writeFileSync(path.join(git, "hooks/pre-commit"), "exit 99\n");
  const result = await backup(f); assert.ok(loadCompleteBackup(result.directory).manifest.files.some(file => file.path.endsWith(".git/hooks/pre-commit")));
  fs.mkdirSync(path.join(git, "objects/info"), { recursive: true }); fs.writeFileSync(path.join(git, "objects/info/alternates"), "../outside");
  assert.throws(() => plan(f, "full-output", "-bad"), /外部对象/);
}));

test("develop 产物（计划、提案、补丁、验证副本）不阻断盘点与备份，恢复后逐字节一致；损坏的计划文件仍阻断", async () => fixture(async f => {
  // 模型输出里带有形似输出路径的 file/path 字段和代码片段：它们是数据，不能被当成缺失的产物依赖。
  let calls = 0;
  const result = await developProject(f.index, f.cfg, "sample 返回 43", async () => ++calls === 1
    ? JSON.stringify({ summary: "修改返回值，参考 runs/unknown/answer.md 这样的路径文本", readFiles: [{ id: "root/example.py" }], keywords: ["sample"], questions: [] })
    : JSON.stringify({ summary: "返回 43", questions: [], edits: [{ file: "root/example.py", operation: "replace", search: "return 42", replace: "return 43  # knowledge/missing.json",
      reason: "需求", evidence: ["F:root/example.py"] }] }));
  assert.equal(result.status, "unverified", result.error);
  const relative = path.relative(f.cfg.output, result.directory).split(path.sep).join("/");
  for (const name of ["plan.json", "proposal.json", "patches/root.patch", "workspace/root/example.py"]) assert.ok(fs.existsSync(path.join(result.directory, name)), name);

  const inspection = inspectProjectStorage(f.cfg);
  // 验证副本里的 .git 仍按原规则只在 full-output 备份中整体保留，盘点如实报告它不可解释。
  assert.deepEqual(inspection.blockers.filter(blocker => !blocker.startsWith("opaque-git-storage:") && !blocker.startsWith("opaque-retained-format:") && blocker !== "verification-incomplete"), []);
  assert.ok(!inspection.blockers.some(blocker => blocker.includes("/plan.json") || blocker.includes("/proposal.json") || blocker.includes("/patches/")));

  const saved = await backup(f), manifest = loadCompleteBackup(saved.directory).manifest;
  for (const name of ["plan.json", "proposal.json", "patches/root.patch", "workspace/root/example.py", "retrieval.json", "manifest.json"]) {
    assert.ok(manifest.files.some(file => file.path === `${relative}/${name}`), name);
  }
  const restore = planProjectRestore({ backup: saved.directory, output: path.join(f.directory, "restore-plan") });
  const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.directory, "restored") });
  for (const name of ["plan.json", "proposal.json", "patches/root.patch"]) {
    assert.deepEqual(fs.readFileSync(path.join(restored.directory, relative, name)), fs.readFileSync(path.join(result.directory, name)), name);
  }
  // 放宽的只是“把模型输出里的路径当依赖”，不是格式：不是 JSON 对象的计划文件仍然阻断。
  for (const bad of ["[1,2]", "{\"truncated\":"]) {
    fs.writeFileSync(path.join(result.directory, "plan.json"), bad);
    assert.ok(inspectProjectStorage(f.cfg).blockers.some(blocker => blocker === `retained-reference-unverified:${relative}/plan.json`), bad);
    assert.throws(() => plan(f, "full-output", `-bad-${bad.length}`), /引用闭包不完整/);
  }
}));

test("backup sanitized config never stores command arguments, endpoints or environment credential values", async () => fixture(async f => {
  const raw = JSON.parse(fs.readFileSync(f.config, "utf8"));
  raw.ai = { type: "command", command: "never-run-tool", args: ["PRIVATE_CONFIG_LITERAL"], timeoutMs: 1000 };
  raw.rag = { embedding: { baseUrl: "http://127.0.0.1:1/v1", model: "not-called", apiKeyEnv: "BACKUP_FIXTURE_KEY" } };
  fs.writeFileSync(f.config, JSON.stringify(raw));
  const prepared = plan(f);
  const text = fs.readFileSync(path.join(prepared.directory, "plan.json"), "utf8");
  assert.ok(text.includes("BACKUP_FIXTURE_KEY")); assert.ok(!text.includes("PRIVATE_CONFIG_LITERAL"));
  assert.ok(!text.includes("never-run-tool")); assert.ok(!text.includes("http://127.0.0.1:1"));
}));

test("database writes after snapshot and disk-space rejection never publish a complete backup", async () => fixture(async f => {
  const oversized = path.join(f.directory, "no-space");
  assert.throws(() => assertBackupSpace(oversized, Number.MAX_SAFE_INTEGER), /空间不足/); assert.equal(fs.existsSync(oversized), false);
  const db = openVectors(f);
  try {
    const prepared = plan(f), output = path.join(f.directory, "changed-db");
    await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output }, {
      point(point, relative) { if (point === "after-copy" && relative === "rag/vectors.sqlite") db.exec("DELETE FROM vectors"); },
    }), /变化/);
    assert.equal(inspectProjectBackup(output).status, "incomplete");
  } finally { db.close(); }
}));

test("restored queued/running jobs keep original bytes until explicit service startup and are never replayed", async () => fixture(async f => {
  const id = "11111111-1111-4111-8111-111111111111", jobs = path.join(f.cfg.output, "service-jobs"); fs.mkdirSync(jobs);
  const job = JSON.stringify({ id, action: "index", status: "running", createdAt: "2026-11-06T00:00:00.000Z" });
  fs.writeFileSync(path.join(jobs, id + ".json"), job);
  const result = await backup(f), prepared = planProjectRestore({ backup: result.directory, output: path.join(f.directory, "restore-plan") });
  const restored = await runProjectRestore({ plan: prepared.directory, expectedHash: prepared.planHash, output: path.join(f.directory, "restored") });
  const restoredJob = path.join(restored.directory, "service-jobs", id + ".json"); assert.equal(fs.readFileSync(restoredJob, "utf8"), job);
  const tokenName = "RESTORE_TEST_SERVER_TOKEN", previous = process.env[tokenName]; process.env[tokenName] = "restore-test-token-".repeat(3);
  let executed = 0;
  try {
    const server = await startProjectServer({ ...f.cfg, output: restored.directory,
      server: { host: "127.0.0.1", port: 0, tokenEnv: tokenName, allowedActions: ["index"], maxQueue: 1, maxJobs: 10, maxBodyBytes: 1024, maxResultBytes: 4000 } }, async () => { executed++; });
    await server.close(); assert.equal(executed, 0); assert.equal(JSON.parse(fs.readFileSync(restoredJob, "utf8")).status, "interrupted");
    assert.equal(fs.readFileSync(path.join(result.directory, "output/service-jobs", id + ".json"), "utf8"), job);
  } finally { if (previous === undefined) delete process.env[tokenName]; else process.env[tokenName] = previous; }
}));

test("backup inspection rejects corruption, unexpected files, future authority and malformed traversal plans", async () => fixture(async f => {
  const result = await backup(f), loaded = loadCompleteBackup(result.directory);
  const file = path.join(result.directory, "output/knowledge.md"), original = fs.readFileSync(file); fs.appendFileSync(file, "bad");
  assert.equal(inspectProjectBackup(result.directory).status, "invalid"); fs.writeFileSync(file, original);
  fs.writeFileSync(path.join(result.directory, "unknown.txt"), "extra"); assert.equal(inspectProjectBackup(result.directory).status, "invalid"); fs.unlinkSync(path.join(result.directory, "unknown.txt"));
  const raw: BackupManifest = loaded.manifest;
  assert.throws(() => parseBackupManifest({ ...raw, files: [{ ...raw.files[0], path: "../escape" }] }));
  assert.throws(() => parseBackupManifest({ ...raw, files: [...raw.files, { ...raw.files[0], path: raw.files[0]!.path.toUpperCase() }] }));
  assert.throws(() => parseBackupPlan({ ...loaded.plan, selected: ["not-in-plan"] }));
  fs.writeFileSync(path.join(f.cfg.output, "knowledge/domain.json"), '{"version":99,"revisions":[]}');
  assert.throws(() => plan(f, "full-output", "-future"), /权威账本/);
}));

test("original knowledge migration and applied maintenance receipts survive full backup and restore", async () => fixture(async f => {
  const evidence = [`F:${f.index.files[0]!.id}`];
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "测试材料", statement: "sample returns 42",
    evidence, anchors: bindEvidence(f.index, evidence), uncertainties: [], applicability: "current", origin: "human", decision: "accepted", rationale: "test review", createdAt: "2026-11-06T00:00:00.000Z" }] });
  const preview = await migrateMemory(f.cfg, "knowledge"); await migrateMemory(f.cfg, "knowledge", { apply: true, expectedHash: preview.sourceHash });
  const ledger = loadKnowledgeLedger(f.cfg); ledger.revisions[0]!.scenarioRule = parseScenarioRule({ version: 1, mode: "scope-only" }); saveKnowledgeLedger(f.cfg, ledger);
  const proposed = await planMemoryMaintenance(f.index, f.cfg, { kind: "knowledge", action: "archive", id: "a".repeat(24) });
  const proposal = proposed.proposals[0]!;
  const reviewed = await reviewMemoryMaintenance(f.index, f.cfg, { id: proposal.proposal.id, revision: proposal.latest.revision,
    planHash: proposal.latest.planHash, decision: "accept", note: "测试材料：完整备份历史回执" });
  await applyMemoryMaintenance(f.index, f.cfg, { kind: "knowledge", id: reviewed.proposal.id, revision: reviewed.latest.revision,
    planHash: reviewed.latest.planHash, approvalHash: reviewed.proposal.reviews.at(-1)!.approvalHash, operationId: "d".repeat(32) });
  const result = await backup(f); const restore = planProjectRestore({ backup: result.directory, output: path.join(f.directory, "restore-plan") });
  const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.directory, "restored") });
  assert.deepEqual(fs.readFileSync(path.join(restored.directory, "knowledge/domain.json")), fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")));
  assert.ok(loadKnowledgeLedger({ ...f.cfg, output: restored.directory }).appliedOperations?.some(op => op.operationId === "d".repeat(32)));
}));

test("backup/restore CLI rejects incomplete flags and unsupported arguments without indexing", async () => fixture(async f => {
  for (const args of [["backup-plan", "--config", f.config], ["backup-inspect", "--backup", f.cfg.output, "--apply"],
    ["restore-run", "--plan", "x", "--expected-hash", "x", "--output", "x", "--probe-tools"],
    ["backup-plan", "--config", f.config, "--config", f.config, "--kind", "full-output", "--output", "x"]]) {
    await assert.rejects(() => projectMain(args));
  }
  assert.throws(() => planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.cfg.output, "nested") }), /独立新目录/);
  assert.throws(() => parseRestorePlan({ version: 1, kind: "project-restore-plan" }));
}));

test("authority retains historical semantic graphs when their ownership manifests are retained", async () => fixture(async f => {
  const configured = { ...JSON.parse(fs.readFileSync(f.config, "utf8")), semanticAnalysis: { enabled: true, providers: ["python"] } };
  fs.writeFileSync(f.config, JSON.stringify(configured));
  await buildProjectIndex(loadProjectConfig(f.config));
  fs.writeFileSync(path.join(f.cfg.root, "example.py"), "def newer(): return 43\n");
  await buildProjectIndex(loadProjectConfig(f.config));
  const result = await backup(f, "authority"), loaded = loadCompleteBackup(result.directory);
  assert.equal(loaded.manifest.files.filter(file => /^graph\/semantic\/.+\/graph.json$/.test(file.path)).length, 2);
  assert.equal(loaded.manifest.files.filter(file => file.path.startsWith("storage/artifacts/")).length, 2);
}));

test("new directory ownership is exclusive and full-output plans cannot hide omissions behind a fresh hash", async () => fixture(async f => {
  const directory = path.join(f.directory, "claimed"); createBackupDirectory(directory);
  fs.writeFileSync(path.join(directory, "keep.txt"), "another creator");
  assert.throws(() => createBackupDirectory(directory)); assert.equal(fs.readFileSync(path.join(directory, "keep.txt"), "utf8"), "another creator");
  const prepared = plan(f), raw = JSON.parse(fs.readFileSync(path.join(prepared.directory, "plan.json"), "utf8"));
  const dropped = raw.selected.find((name: string) => name !== "knowledge/project-identity.json");
  assert.throws(() => parseBackupPlan({ ...raw, selected: raw.selected.filter((name: string) => name !== dropped),
    exclusions: [...raw.exclusions, { path: dropped, reason: "derived-not-selected" }] }), /完整备份/);
}));

test("E3 quarantined cache bytes and approvals survive backup and remain restorable in the new native output", async () => fixture(async f => {
  const raw = JSON.parse(fs.readFileSync(f.config, "utf8"));
  raw.cacheMaintenance = { enabled: true, allowQuarantine: true };
  raw.rag = { embedding: { baseUrl: "http://127.0.0.1:1/v1", model: "backup-fixture-no-network" } };
  fs.writeFileSync(f.config, JSON.stringify(raw)); const cfg = loadProjectConfig(f.config);
  const parts = embeddingNamespaceParts(cfg.rag!.embedding!, `memory-v1:${projectIdentity(cfg)}`), key = hash("backup fixture query");
  const relative = `rag/vectors/${hash(JSON.stringify(parts))}/${key}.json`, bytes = JSON.stringify({ hash: key, vector: [1, 0] });
  writeCacheFile(cfg.output, relative, bytes);
  recordNewMemoryCache(cfg, relative, embeddingProductionHash(parts, 2), [{ kind: "query", reference: null, hash: key }]);
  const cachePlan = await planCacheMaintenance(cfg);
  const review = await reviewCacheMaintenance(cfg, { id: cachePlan.plan.id, expectedHash: cachePlan.planHash, decision: "accept", note: "测试材料备份隔离缓存" });
  const isolated = await applyCacheMaintenance(cfg, { id: cachePlan.plan.id, expectedHash: cachePlan.planHash,
    approvalHash: review.reviews.at(-1)!.approvalHash, operationId: cachePlan.plan.id });
  const result = await backup(f), restore = planProjectRestore({ backup: result.directory, output: path.join(f.directory, "restore-plan") });
  const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.directory, "restored") });
  const resumed = await restoreCacheMaintenance({ ...cfg, output: restored.directory }, {
    operationId: isolated.prepared.operationId, expectedHash: isolated.prepared.bindingHash,
  });
  assert.equal(resumed.journal.status, "complete"); assert.equal(fs.readFileSync(path.join(restored.directory, relative), "utf8"), bytes);
  assert.equal(fs.existsSync(path.join(f.cfg.output, relative)), false);
}));

test("unknown SQLite schema and triggers fail without publishing or touching source rows", async () => fixture(async f => {
  const db = openVectors(f);
  try {
    db.exec("CREATE TRIGGER unsupported AFTER INSERT ON vectors BEGIN DELETE FROM vectors WHERE id = 'other'; END;");
    const prepared = plan(f), output = path.join(f.directory, "unsupported-backup");
    await assert.rejects(() => runProjectBackup({ plan: prepared.directory, expectedHash: prepared.planHash, output }));
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM vectors").get()!.count, 1);
    assert.equal(inspectProjectBackup(output).status, "incomplete");
    assert.equal(fs.existsSync(path.join(output, "manifest.json")), false);
  } finally { db.close(); }
}));
