/**
 * STORAGE-1 的真实临时文件测试：只读性、容量、归属、引用和未知状态均以磁盘结果断言。
 * SQLite 内容故意不是数据库；若盘点错误地打开它会失败，因此可验证纯文件观测边界。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { inspectProjectStorage } from "./storage-inspect";
import { parseStorageInspection } from "./storage-config";
import { buildProjectIndex } from "./index";
import { parseArtifactManifest } from "./artifact-manifest";
import { projectMain } from "./cli";
import { writeCacheFile } from "./cache-storage";
import { recordNewMemoryCache } from "./cache-manifest-store";
import { projectIdentity } from "./identity";
import { hash } from "./paths";
import { embeddingNamespaceParts, embeddingProductionHash } from "./cache-producer-proof";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance, restoreCacheMaintenance } from "./cache-quarantine-operations";
import type { ProjectConfig } from "./types";

async function fixture(action: (cfg: ProjectConfig, directory: string) => Promise<void> | void): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "storage-inspect-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    const cfg = parseProjectConfig({ root, output: path.join(directory, "output") });
    await action(cfg, directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("storage-inspect-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function write(cfg: ProjectConfig, relative: string, body: string | Buffer): string {
  const file = path.join(cfg.output, relative); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, body); return file;
}

/** 内容及 mtime 保持一致，才能说明查询没有暗中迁移、初始化 SQLite 或创建项目锁。 */
function snapshot(root: string): unknown {
  if (!fs.existsSync(root)) return null;
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => {
    const full = path.join(entry.parentPath, entry.name);
    return [path.relative(root, full), fs.readFileSync(full).toString("hex"), fs.statSync(full).mtimeMs];
  });
}

test("storage-inspect does not create missing output, identity, project lock or SQLite", async () => fixture(cfg => {
  const report = inspectProjectStorage(cfg);
  assert.equal(report.status, "complete"); assert.equal(report.execution, "inspection-only");
  assert.equal(report.logicalBytes, 0); assert.equal(report.entries, 0);
  assert.equal(fs.existsSync(cfg.output), false);
}));

test("storage reports exact file bytes and categories while databases remain unopened and protected", async () => fixture(cfg => {
  write(cfg, "curated.md", "说明\n"); write(cfg, "other.dat", Buffer.from([1, 2, 3]));
  write(cfg, "rag/vectors.sqlite", "not a database"); write(cfg, "rag/vectors.sqlite-wal", "wal bytes");
  write(cfg, "rag/vectors.sqlite-shm", "shm bytes");
  const before = snapshot(cfg.output), report = inspectProjectStorage(cfg);
  assert.equal(report.status, "partial"); assert.ok(report.blockers.some(reason => reason.startsWith("unknown-file-format-retained")));
  assert.deepEqual(snapshot(cfg.output), before);
  assert.equal(report.logicalBytes, Buffer.byteLength("说明\nnot a databasewal bytesshm bytes") + 3);
  assert.ok(report.files.filter(file => file.category === "database").every(file => file.sha256 === null && file.protected && file.reasons.includes("database-not-opened")));
  assert.equal(report.files.find(file => file.path === "other.dat")!.ownership, "unmanaged");
  assert.equal(fs.existsSync(path.join(cfg.output, ".project.lock")), false);
}));

test("storage byte, directory-entry and reference budgets preserve partial coverage", async () => fixture(cfg => {
  write(cfg, "large.bin", Buffer.alloc(2048));
  const small = { ...cfg, storageInspection: parseStorageInspection({ maxReadBytes: 1024 }) };
  assert.equal(inspectProjectStorage(small).status, "partial");
  assert.ok(inspectProjectStorage(small).readBytes <= 1024);
  fs.mkdirSync(path.join(cfg.output, "nested/deep"), { recursive: true });
  const one = inspectProjectStorage({ ...cfg, storageInspection: parseStorageInspection({ maxEntries: 1 }) });
  assert.equal(one.enumerationComplete, false); assert.ok(one.entries <= 1);
  write(cfg, "runs/report.json", JSON.stringify({ version: 1, first: "large.bin", second: "large.bin" }));
  const limited = inspectProjectStorage({ ...cfg, storageInspection: parseStorageInspection({ maxReferences: 1 }) });
  assert.equal(limited.closure.complete, false);
  for (const raw of [{ maxEntries: 0 }, { maxReadBytes: "1024" }, { enabled: true }, { timeoutMs: null }]) assert.throws(() => parseStorageInspection(raw));
}));

test("storage detects scan-time changes without modifying or repairing the native files", async () => fixture(cfg => {
  const file = write(cfg, "record.txt", "old");
  const report = inspectProjectStorage(cfg, { beforeVerify: () => fs.writeFileSync(file, "new-content") });
  assert.equal(report.status, "unstable"); assert.equal(report.closure.complete, false);
  assert.equal(fs.readFileSync(file, "utf8"), "new-content");
}));

test("storage does not follow junctions and counts hardlink bytes once without assuming reclaimability", async () => fixture((cfg, directory) => {
  const file = write(cfg, "first.bin", Buffer.alloc(10)), second = path.join(cfg.output, "second.bin"); fs.linkSync(file, second);
  let report = inspectProjectStorage(cfg);
  assert.equal(report.logicalBytes, 20); assert.equal(report.uniqueFileBytes, 10);
  assert.ok(report.files.filter(file => file.kind === "file").every(file => file.protected));
  const outside = path.join(directory, "external-link.bin"); fs.linkSync(file, outside);
  report = inspectProjectStorage(cfg);
  assert.equal(report.closure.complete, false); assert.ok(report.blockers.some(reason => reason.startsWith("hardlink-outside-inventory")));
  const externalDir = path.join(directory, "private"); fs.mkdirSync(externalDir); fs.writeFileSync(path.join(externalDir, "secret.txt"), "not-read");
  fs.symlinkSync(externalDir, path.join(cfg.output, "linked-dir"), "junction");
  report = inspectProjectStorage(cfg);
  assert.equal(report.status, "partial"); assert.ok(!report.files.some(file => file.path.endsWith("secret.txt")));
}));

test("storage preserves broken latest pointers and unknown retained formats as blockers", async () => fixture(cfg => {
  write(cfg, "latest-ask.json", JSON.stringify({ file: "runs/missing/report.md" }));
  write(cfg, "runs/new-version.json", JSON.stringify({ version: 99 }));
  const before = snapshot(cfg.output), report = inspectProjectStorage(cfg);
  assert.equal(report.closure.complete, false);
  assert.ok(report.blockers.some(reason => reason.includes("latest-ask.json")));
  assert.ok(report.blockers.some(reason => reason.includes("new-version.json")));
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("storage rejects malformed authority ledgers and unrecognized retained schemas without repairing them", async () => fixture(cfg => {
  write(cfg, "knowledge/domain.json", JSON.stringify({ version: 1, revisions: [{ id: "forged" }] }));
  write(cfg, "knowledge/experiences.json", JSON.stringify({ version: 1, revisions: [{ project: "another-project" }] }));
  write(cfg, "knowledge/engineering-events.json", JSON.stringify({ version: 1, events: [{ id: "E:forged" }] }));
  write(cfg, "knowledge/future-format.json", JSON.stringify({ version: 1, payload: [] }));
  const before = snapshot(cfg.output), report = inspectProjectStorage(cfg);
  assert.equal(report.closure.complete, false);
  for (const name of ["domain.json", "experiences.json", "engineering-events.json", "future-format.json"]) {
    assert.ok(report.blockers.some(reason => reason.includes(name)));
  }
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("semantic publication records new artifact ownership and current pointers protect it; old files are not adopted", async () => fixture(async cfg => {
  fs.writeFileSync(path.join(cfg.root, "app.py"), "def answer(): return 42\nanswer()\n");
  const configured = { ...cfg, semanticAnalysis: parseProjectConfig({ root: cfg.root, output: cfg.output,
    semanticAnalysis: { enabled: true, providers: ["python"] } }).semanticAnalysis };
  await buildProjectIndex(configured);
  const before = snapshot(cfg.output), report = inspectProjectStorage(configured);
  assert.equal(report.status, "complete", report.blockers.join("\n"));
  const graph = report.files.find(file => file.producer === "native-semantic-graph")!;
  assert.ok(graph); assert.equal(graph.ownership, "managed"); assert.equal(graph.protected, true);
  assert.ok(report.references.some(edge => edge.to === graph.path && edge.reason === "semantic-current-pointer"));
  assert.deepEqual(snapshot(cfg.output), before);
  const old = write(cfg, "graph/legacy.json", "{}");
  assert.equal(inspectProjectStorage(configured).files.find(file => file.path === "graph/legacy.json")!.ownership, "unmanaged");
  const manifestDir = path.join(cfg.output, "storage/artifacts"), manifestFile = path.join(manifestDir, fs.readdirSync(manifestDir)[0]!);
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  assert.ok(parseArtifactManifest(manifest));
  fs.writeFileSync(manifestFile, JSON.stringify({ ...manifest, files: [{ ...manifest.files[0], path: path.relative(cfg.output, old).replace(/\\/g, "/") }] }));
  const invalid = inspectProjectStorage(configured);
  assert.equal(invalid.closure.complete, false); assert.ok(invalid.files.some(file => file.ownership === "invalid"));
}));

test("storage CLI stays before indexing and rejects unrelated or duplicate options", async () => fixture(async (cfg, directory) => {
  const config = path.join(directory, "project.json"); fs.writeFileSync(config, JSON.stringify(cfg));
  await assert.rejects(() => projectMain(["storage-inspect", "--config", config, "--apply"]));
  await assert.rejects(() => projectMain(["storage-inspect", "--config", config, "--config", config]), /重复/);
  assert.equal(await projectMain(["storage-inspect", "--config", config]), 0);
  assert.equal(fs.existsSync(cfg.output), false);
}));

test("storage reuses real E3 preparation and journals to protect quarantined bytes and report conflicts", async () => fixture(async cfg => {
  const configured = parseProjectConfig({ root: cfg.root, output: cfg.output,
    cacheMaintenance: { enabled: true, allowQuarantine: true },
    rag: { embedding: { baseUrl: "http://127.0.0.1:1/v1", model: "storage-test-no-network" } } });
  const parts = embeddingNamespaceParts(configured.rag!.embedding!, `memory-v1:${projectIdentity(configured)}`), key = hash("test query");
  const relative = `rag/vectors/${hash(JSON.stringify(parts))}/${key}.json`;
  const bytes = JSON.stringify({ hash: key, vector: [1, 0] });
  writeCacheFile(cfg.output, relative, bytes);
  recordNewMemoryCache(configured, relative, embeddingProductionHash(parts, 2), [{ kind: "query", reference: null, hash: key }]);
  const planned = await planCacheMaintenance(configured);
  const reviewed = await reviewCacheMaintenance(configured, { id: planned.plan.id, expectedHash: planned.planHash, decision: "accept", note: "测试材料：仅验收存储观察" });
  const applied = await applyCacheMaintenance(configured, { id: planned.plan.id, expectedHash: planned.planHash,
    approvalHash: reviewed.reviews.at(-1)!.approvalHash, operationId: planned.plan.id });
  const before = snapshot(cfg.output), report = inspectProjectStorage(configured);
  assert.equal(report.status, "complete", report.blockers.join("\n"));
  const target = applied.prepared.record.plan.items[0]!.targetRelative;
  assert.equal(report.files.find(file => file.path === target)!.ownership, "managed");
  assert.equal(report.files.find(file => file.path === target)!.protected, true);
  assert.deepEqual(snapshot(cfg.output), before);
  write(cfg, relative, "conflicting new cache");
  const conflict = inspectProjectStorage(configured);
  assert.equal(conflict.closure.complete, false);
  assert.ok(conflict.blockers.some(reason => reason.startsWith("e3-source-target-conflict")));
  assert.equal(fs.readFileSync(path.join(cfg.output, target), "utf8"), bytes);
  fs.unlinkSync(path.join(cfg.output, relative));
  await restoreCacheMaintenance(configured, { operationId: applied.prepared.operationId, expectedHash: applied.prepared.bindingHash });
  const restored = inspectProjectStorage(configured);
  assert.equal(restored.status, "complete", restored.blockers.join("\n"));
}));
