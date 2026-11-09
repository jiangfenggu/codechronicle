/** E3 实际文件与进程中断验收；Java 对照：应用服务集成测试，不只模拟日志状态。 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { hash } from "./paths";
import { projectIdentity } from "./identity";
import { cacheSettings, parseCacheMaintenance } from "./cache-config";
import { recordNewMemoryCache } from "./cache-manifest-store";
import { embeddingNamespaceParts, embeddingProductionHash } from "./cache-producer-proof";
import { writeCacheFile } from "./cache-storage";
import { inspectCacheMaintenance } from "./retained-reference-closure";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance, restoreCacheMaintenance, statusCacheMaintenance, parseCacheApplyInput, parseCacheRestoreInput } from "./cache-quarantine-operations";
import { cachePhysicalState, loadQuarantineRecords, parseCachePrepared, parseCacheJournal } from "./cache-quarantine-store";
import { embedTexts } from "./embeddings";
import { projectMain } from "./cli";
import { parseJobInput } from "./service-actions";
import type { ProjectConfig } from "./types";
import type { CachePrepared } from "./cache-quarantine-store";

async function fixture(action: (cfg: ProjectConfig, directory: string) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cache-e3-"));
  try {
    const root = path.join(directory, "source"), output = path.join(directory, "out");
    fs.mkdirSync(root); fs.mkdirSync(output);
    for (const [name, body] of [["main.py", "def check():\n    return 1\n"], ["main.go", "package main\n"],
      ["main.rs", "fn main() {}\n"], ["custom.xyz", "boundary => 1\n"], ["package.json", '{"version":"0.1.0"}']]) fs.writeFileSync(path.join(root, name!), body!);
    fs.mkdirSync(path.join(output, "knowledge"));
    fs.writeFileSync(path.join(output, "knowledge/domain.json"), JSON.stringify({ version: 2, revisions: [], appliedOperations: [] }));
    fs.writeFileSync(path.join(output, "curated.md"), "fixture authority\n");
    fs.writeFileSync(path.join(output, "vectors.sqlite-wal"), Buffer.from([0, 255]));
    const cfg = parseProjectConfig({ root, output, cacheMaintenance: { enabled: true, allowQuarantine: true },
      rag: { embedding: { baseUrl: "http://127.0.0.1:1/v1", model: "fixed-local-vector" } } });
    await action(cfg, directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("cache-e3-")); fs.rmSync(directory, { recursive: true, force: true });
  }
}

function fresh(cfg: ProjectConfig, input: string) {
  const parts = embeddingNamespaceParts(cfg.rag!.embedding!, `memory-v1:${projectIdentity(cfg)}`), key = hash(input);
  const relative = `rag/vectors/${hash(JSON.stringify(parts))}/${key}.json`;
  writeCacheFile(cfg.output, relative, JSON.stringify({ hash: key, vector: [1, 0] }));
  const manifestPath = recordNewMemoryCache(cfg, relative, embeddingProductionHash(parts, 2), [{ kind: "query", reference: null, hash: key }])!;
  return { relative, manifestPath };
}

async function approve(cfg: ProjectConfig) {
  const planned = await planCacheMaintenance(cfg);
  const record = await reviewCacheMaintenance(cfg, { id: planned.plan.id, expectedHash: planned.planHash, decision: "accept", note: "核对完整未引用缓存及原生资料" });
  const input = { id: record.plan.id, expectedHash: record.planHash, approvalHash: record.reviews.at(-1)!.approvalHash, operationId: record.plan.id };
  return { record, input };
}

function restoreInput(prepared: CachePrepared) { return { operationId: prepared.operationId, expectedHash: prepared.bindingHash }; }
function disk(cfg: ProjectConfig, relative: string) { return path.join(cfg.output, ...relative.split("/")); }
function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const pending = [root];
  while (pending.length) for (const entry of fs.readdirSync(pending.pop()!, { withFileTypes: true })) {
    const target = path.join(entry.parentPath, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) pending.push(target);
    else if (entry.isFile()) result[path.relative(root, target)] = hash(fs.readFileSync(target));
  }
  return result;
}

test("E3 independent quarantine permission defaults false and rejects nonboolean or unknown config", async () => fixture(async cfg => {
  assert.equal(cacheSettings({ ...cfg, cacheMaintenance: undefined }).allowQuarantine, false);
  assert.equal(parseCacheMaintenance({ enabled: true })!.allowQuarantine, false);
  for (const allowQuarantine of [null, 1, "true", [], {}]) assert.throws(() => parseCacheMaintenance({ allowQuarantine }));
  fresh(cfg, "permission"); const { input } = await approve(cfg);
  for (const patch of [{ enabled: false }, { allowQuarantine: false }]) {
    const disabled = { ...cfg, cacheMaintenance: { ...cfg.cacheMaintenance!, ...patch } }, before = snapshot(cfg.output);
    await assert.rejects(applyCacheMaintenance(disabled, input), /默认关闭/); assert.deepEqual(snapshot(cfg.output), before);
  }
}));

test("E3 exact apply input forbids rebinding operationId, digests, missing fields and arbitrary targets", async () => fixture(async cfg => {
  fresh(cfg, "input"); const { input } = await approve(cfg);
  for (const bad of [null, [], { ...input, operationId: "a".repeat(32) }, { ...input, id: "../x" }, { ...input, expectedHash: "A".repeat(64) },
    { ...input, target: "knowledge/domain.json" }, { ...input, approvalHash: undefined }]) assert.throws(() => parseCacheApplyInput(bad));
  assert.throws(() => parseCacheRestoreInput({ operationId: input.id, expectedHash: input.expectedHash, force: true }));
  const before = snapshot(cfg.output);
  for (const patch of [{ expectedHash: hash("wrong") }, { approvalHash: hash("wrong") }]) await assert.rejects(applyCacheMaintenance(cfg, { ...input, ...patch }), /完整批准/);
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("E3 actual quarantine, no authority changes, exact retry, protected replay and complete restore", async () => fixture(async cfg => {
  const a = fresh(cfg, "query A"), b = fresh(cfg, "query B"), source = snapshot(cfg.root), before = snapshot(cfg.output);
  const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input);
  assert.equal(applied.journal.status, "complete");
  for (const item of applied.prepared.record.plan.items) {
    assert.equal(fs.existsSync(disk(cfg, item.sourceRelative)), false); assert.equal(hash(fs.readFileSync(disk(cfg, item.targetRelative))), item.sourceHash);
  }
  for (const file of [a.manifestPath, b.manifestPath, "curated.md", "knowledge/domain.json", "vectors.sqlite-wal"]) assert.equal(hash(fs.readFileSync(disk(cfg, file))), before[file.replaceAll("/", path.sep)]);
  const retried = await applyCacheMaintenance(cfg, input); assert.equal(retried.prepared.bindingHash, applied.prepared.bindingHash); assert.equal(retried.journal.status, "complete");
  const report = inspectCacheMaintenance(cfg); assert.equal(report.complete, true, report.blockers.join(";"));
  assert.equal(report.files.filter(file => file.quarantineLocation && file.status === "protected").length, 2);
  await assert.rejects(planCacheMaintenance(cfg), /没有可维护文件/);
  const readBefore = snapshot(cfg.output); statusCacheMaintenance({ ...cfg, cacheMaintenance: undefined }); inspectCacheMaintenance(cfg); assert.deepEqual(snapshot(cfg.output), readBefore);
  cfg.rag = undefined;
  const restored = await restoreCacheMaintenance(cfg, restoreInput(applied.prepared)); assert.equal(restored.journal.status, "complete");
  assert.equal(inspectCacheMaintenance(cfg).complete, true);
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(applied.prepared))).journal.status, "complete");
  await assert.rejects(applyCacheMaintenance(cfg, input), /已经进入恢复/); assert.deepEqual(snapshot(cfg.root), source);
}));

for (const change of ["missing", "model", "namespace", "protocol", "key-env"] as const) test(`E3 rebuild proof refuses ${change} without writing preparation`, async () => fixture(async cfg => {
  fresh(cfg, "proof"); const { input } = await approve(cfg), before = snapshot(cfg.output);
  if (change === "missing") cfg.rag = undefined;
  else if (change === "model") cfg.rag!.embedding!.model = "different";
  else if (change === "namespace") cfg.rag!.embedding!.baseUrl = "http://127.0.0.1:2/v1";
  else if (change === "protocol") (cfg.rag!.embedding! as unknown as Record<string, unknown>).type = "future";
  else cfg.rag!.embedding!.apiKeyEnv = "OTHER_KEY";
  await assert.rejects(applyCacheMaintenance(cfg, input)); assert.deepEqual(snapshot(cfg.output), before);
}));

test("E3 first log failure saves preparation but moves nothing; exact retry safely starts", async () => fixture(async cfg => {
  fresh(cfg, "first journal"); const { input, record } = await approve(cfg);
  await assert.rejects(applyCacheMaintenance(cfg, input, { point(point) { if (point === "before-journal") throw new Error("injected first journal failure"); } }), /first journal/);
  const loaded = loadQuarantineRecords(cfg); assert.equal(loaded.operations.length, 1); assert.equal(loaded.operations[0]!.journal, undefined);
  assert.ok(record.plan.items.every(item => fs.existsSync(disk(cfg, item.sourceRelative)) && !fs.existsSync(disk(cfg, item.targetRelative))));
  assert.equal((await applyCacheMaintenance(cfg, input)).journal.status, "complete");
}));

test("E3 real log path write failure refuses the first file move and preserves unknown material", async () => fixture(async cfg => {
  fresh(cfg, "log I/O"); const { input, record } = await approve(cfg);
  await assert.rejects(applyCacheMaintenance(cfg, input, { point(point) {
    if (point === "before-journal") fs.mkdirSync(disk(cfg, `maintenance/quarantine/${input.id}/journal.json`));
  } }));
  assert.ok(record.plan.items.every(item => fs.existsSync(disk(cfg, item.sourceRelative)) && !fs.existsSync(disk(cfg, item.targetRelative))));
  assert.equal(inspectCacheMaintenance(cfg).complete, false);
}));

test("E3 insufficient preparation space leaves all files and creates no operation", async () => fixture(async cfg => {
  fresh(cfg, "space"); const { input } = await approve(cfg), before = snapshot(cfg.output);
  await assert.rejects(applyCacheMaintenance(cfg, input, { space() { throw new Error("space unavailable"); } }), /space/);
  assert.deepEqual(snapshot(cfg.output), before);
}));

for (const failure of ["unsupported-hardlink", "different-device"] as const) test(`E3 ${failure} refuses transfer with no copy/delete fallback`, async t => fixture(async cfg => {
  fresh(cfg, failure); const { input, record } = await approve(cfg), item = record.plan.items[0]!;
  const native = require("node:fs") as typeof fs;
  if (failure === "unsupported-hardlink") {
    const original = native.linkSync;
    t.mock.method(native, "linkSync", (source: fs.PathLike, target: fs.PathLike) => {
      if (String(source) === disk(cfg, item.sourceRelative)) throw Object.assign(new Error("hardlink unsupported"), { code: "ENOTSUP" });
      return original(source, target);
    });
  } else {
    const original = native.lstatSync;
    t.mock.method(native, "lstatSync", (target: fs.PathLike, options?: { bigint?: boolean }) => {
      const stat = options?.bigint ? original(target, { bigint: true }) : original(target), dev = stat.dev;
      return String(target) === path.dirname(disk(cfg, item.targetRelative)) ? Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof dev === "bigint" ? dev + 1n : dev + 1 }) : stat;
    });
  }
  try {
    const result = await applyCacheMaintenance(cfg, input); assert.equal(result.journal.status, "conflict");
    assert.equal(hash(fs.readFileSync(disk(cfg, item.sourceRelative))), item.sourceHash); assert.equal(fs.existsSync(disk(cfg, item.targetRelative)), false);
  } finally { t.mock.restoreAll(); }
}));

for (const race of ["replace-source-after-link", "new-source-after-unlink"] as const) test(`E3 ${race} is reported and preserves both actual files`, async () => fixture(async cfg => {
  fresh(cfg, race); const { input, record } = await approve(cfg), item = record.plan.items[0]!;
  const result = await applyCacheMaintenance(cfg, input, { point(point) {
    if (race === "replace-source-after-link" && point === "after-link") { fs.unlinkSync(disk(cfg, item.sourceRelative)); fs.writeFileSync(disk(cfg, item.sourceRelative), "independent new source"); }
    if (race === "new-source-after-unlink" && point === "after-unlink") fs.writeFileSync(disk(cfg, item.sourceRelative), "independent new source");
  } });
  assert.equal(result.journal.status, "conflict"); assert.equal(fs.readFileSync(disk(cfg, item.sourceRelative), "utf8"), "independent new source");
  assert.equal(hash(fs.readFileSync(disk(cfg, item.targetRelative))), item.sourceHash);
}));

test("E3 quarantined bytes and directories share total report budgets and blocking leaves store unchanged", async () => fixture(async cfg => {
  fresh(cfg, "budget"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input), before = snapshot(cfg.output);
  for (const patch of [{ maxScanBytes: 1024 }, { maxFiles: 7 }]) {
    const restricted = { ...cfg, cacheMaintenance: { ...cfg.cacheMaintenance!, ...patch } };
    assert.equal(inspectCacheMaintenance(restricted).complete, false);
    await assert.rejects(restoreCacheMaintenance(restricted, restoreInput(applied.prepared)));
  }
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("E3 scanning notices original path reappearing while reading quarantine replay", async () => fixture(async cfg => {
  fresh(cfg, "scan-race"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input), item = applied.prepared.record.plan.items[0]!;
  const report = inspectCacheMaintenance(cfg, () => fs.writeFileSync(disk(cfg, item.sourceRelative), fs.readFileSync(disk(cfg, item.targetRelative))));
  assert.equal(report.complete, false); assert.ok(report.blockers.some(reason => reason.includes("复核")));
  assert.ok(fs.existsSync(disk(cfg, item.targetRelative)) && fs.existsSync(disk(cfg, item.sourceRelative)));
}));

test("E3 changed production config after first item stops partial quarantine and restore needs no config", async () => fixture(async cfg => {
  fresh(cfg, "config A"); fresh(cfg, "config B"); const { input } = await approve(cfg);
  const result = await applyCacheMaintenance(cfg, input, { point(point, index) { if (point === "after-item" && index === 0) cfg.rag!.embedding!.model = "changed"; } });
  assert.equal(result.journal.status, "conflict"); assert.equal(cachePhysicalState(cfg, result.prepared, 0).state, "target");
  assert.equal(cachePhysicalState(cfg, result.prepared, 1).state, "source"); cfg.rag = undefined;
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(result.prepared))).journal.status, "complete");
}));

test("E3 later human rejection revokes apply retry while explicit restore remains available", async () => fixture(async cfg => {
  fresh(cfg, "revoked"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input);
  await reviewCacheMaintenance(cfg, { id: input.id, expectedHash: input.expectedHash, decision: "reject", note: "恢复原缓存" });
  await assert.rejects(applyCacheMaintenance(cfg, input), /完整批准/);
  await assert.rejects(restoreCacheMaintenance(cfg, { ...restoreInput(applied.prepared), expectedHash: hash("wrong") }), /bindingHash/);
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(applied.prepared))).journal.status, "complete");
}));

test("E3 partial space failure is recoverable and preserves already moved files", async () => fixture(async cfg => {
  fresh(cfg, "space A"); fresh(cfg, "space B"); const { input } = await approve(cfg); let calls = 0;
  const result = await applyCacheMaintenance(cfg, input, { space() { if (++calls === 3) throw new Error("space exhausted"); } });
  assert.equal(result.journal.status, "conflict"); assert.equal(cachePhysicalState(cfg, result.prepared, 0).state, "target");
  assert.equal(cachePhysicalState(cfg, result.prepared, 1).state, "source");
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(result.prepared))).journal.status, "complete");
}));

test("E3 newly retained reference before apply expires approval without physical changes", async () => fixture(async cfg => {
  const a = fresh(cfg, "protected"); const { input } = await approve(cfg);
  fs.writeFileSync(disk(cfg, "curated.md"), a.relative); const before = snapshot(cfg.output);
  await assert.rejects(applyCacheMaintenance(cfg, input), /计划过期/); assert.deepEqual(snapshot(cfg.output), before);
}));

test("E3 new reference after a partial move stops remaining work and remains resolvable through replay", async () => fixture(async cfg => {
  fresh(cfg, "reference A"); fresh(cfg, "reference B"); const { input, record } = await approve(cfg);
  const result = await applyCacheMaintenance(cfg, input, { point(point, index) {
    if (point === "after-item" && index === 0) fs.writeFileSync(disk(cfg, "curated.md"), record.plan.items[0]!.sourceRelative);
  } });
  assert.equal(result.journal.status, "conflict"); assert.equal(cachePhysicalState(cfg, result.prepared, 1).state, "source");
  const report = inspectCacheMaintenance(cfg); assert.equal(report.complete, true, report.blockers.join(";"));
  assert.ok(report.closure.edges.some(edge => edge.to === record.plan.items[0]!.sourceRelative));
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(result.prepared))).journal.status, "complete");
}));

test("E3 restore refuses original-path newly generated independent cache even when bytes match", async () => fixture(async cfg => {
  fresh(cfg, "new file"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input), item = applied.prepared.record.plan.items[0]!;
  fs.writeFileSync(disk(cfg, item.sourceRelative), fs.readFileSync(disk(cfg, item.targetRelative)));
  const a = hash(fs.readFileSync(disk(cfg, item.sourceRelative))), b = hash(fs.readFileSync(disk(cfg, item.targetRelative)));
  const result = await restoreCacheMaintenance(cfg, restoreInput(applied.prepared)); assert.equal(result.journal.status, "conflict");
  assert.equal(hash(fs.readFileSync(disk(cfg, item.sourceRelative))), a); assert.equal(hash(fs.readFileSync(disk(cfg, item.targetRelative))), b);
  assert.equal(inspectCacheMaintenance(cfg).complete, false);
}));

for (const defect of ["missing-both", "source-hash", "target-hash", "target-directory", "manifest-change"] as const) test(`E3 exact retry refuses ${defect} and preserves remaining bytes`, async () => fixture(async cfg => {
  fresh(cfg, "defect"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input), item = applied.prepared.record.plan.items[0]!;
  if (defect === "missing-both") fs.unlinkSync(disk(cfg, item.targetRelative));
  else if (defect === "source-hash") fs.writeFileSync(disk(cfg, item.sourceRelative), "changed source");
  else if (defect === "target-hash") fs.writeFileSync(disk(cfg, item.targetRelative), "changed target");
  else if (defect === "target-directory") { fs.unlinkSync(disk(cfg, item.targetRelative)); fs.mkdirSync(disk(cfg, item.targetRelative)); }
  else fs.writeFileSync(disk(cfg, item.manifestPath), "{}");
  const before = snapshot(cfg.output);
  if (defect === "target-directory") await assert.rejects(applyCacheMaintenance(cfg, input), /未知材料/);
  else assert.equal((await applyCacheMaintenance(cfg, input)).journal.status, "conflict");
  for (const [file, digest] of Object.entries(before)) if (!file.endsWith("journal.json")) assert.equal(snapshot(cfg.output)[file], digest);
}));

for (const defect of ["prepared", "journal", "unknown-file", "unknown-empty-directory", "missing-journal-after-move"] as const) test(`E3 corrupt store ${defect} is never automatically repaired`, async () => fixture(async cfg => {
  fresh(cfg, "corrupt"); const { input } = await approve(cfg), applied = await applyCacheMaintenance(cfg, input), rel = `maintenance/quarantine/${input.id}`;
  if (defect === "prepared" || defect === "journal") fs.writeFileSync(disk(cfg, `${rel}/${defect}.json`), "{}");
  else if (defect === "unknown-file") fs.writeFileSync(disk(cfg, `${rel}/other.txt`), "preserve");
  else if (defect === "unknown-empty-directory") fs.mkdirSync(disk(cfg, `${rel}/other`));
  else fs.unlinkSync(disk(cfg, `${rel}/journal.json`));
  const before = snapshot(cfg.output);
  await assert.rejects(applyCacheMaintenance(cfg, input)); await assert.rejects(restoreCacheMaintenance(cfg, restoreInput(applied.prepared)));
  assert.equal(inspectCacheMaintenance(cfg).complete, false); assert.deepEqual(snapshot(cfg.output), before);
}));

test("E3 preparation and journal parsers reject changed hashes, proof policy and arbitrary inventory", async () => fixture(async cfg => {
  fresh(cfg, "parsers"); const { input } = await approve(cfg), result = await applyCacheMaintenance(cfg, input);
  for (const bad of [{ ...result.prepared, bindingHash: hash("bad") }, { ...result.prepared, extra: true },
    { ...result.prepared, operationId: "a".repeat(32) }, { ...result.prepared, items: [] }]) assert.throws(() => parseCachePrepared(bad));
  const proof = { ...result.prepared, items: [{ ...result.prepared.items[0]!, proof: { ...result.prepared.items[0]!.proof, toolAvailability: "verified" } }] };
  const { bindingHash: _hash, ...body } = proof; assert.throws(() => parseCachePrepared({ ...body, bindingHash: hash(JSON.stringify(body)) }));
  for (const bad of [{ ...result.journal, journalHash: hash("bad") }, { ...result.journal, revision: 0 }, { ...result.journal, items: [] },
    { ...result.journal, status: "partial" }, { ...result.journal, bindingHash: hash("bad") }]) assert.throws(() => parseCacheJournal(bad, result.prepared));
}));

test("E3 new eligible caches can form another plan while earlier quarantines remain protected", async () => fixture(async cfg => {
  fresh(cfg, "old"); const a = await approve(cfg); await applyCacheMaintenance(cfg, a.input);
  const newest = fresh(cfg, "new"), b = await approve(cfg); assert.equal(b.record.plan.items.length, 1); assert.equal(b.record.plan.items[0]!.sourceRelative, newest.relative);
  assert.equal((await applyCacheMaintenance(cfg, b.input)).journal.status, "complete");
  assert.equal(inspectCacheMaintenance(cfg).complete, true); assert.equal(statusCacheMaintenance(cfg).length, 2);
}));

test("E3 restored cache can be quarantined by a new plan without historical operation breaking replay", async () => fixture(async cfg => {
  fresh(cfg, "reuse"); const first = await approve(cfg), applied = await applyCacheMaintenance(cfg, first.input);
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(applied.prepared))).journal.status, "complete");
  const second = await approve(cfg); assert.notEqual(second.input.id, first.input.id);
  const reapplied = await applyCacheMaintenance(cfg, second.input); assert.equal(reapplied.journal.status, "complete");
  assert.equal(inspectCacheMaintenance(cfg).complete, true); assert.equal(inspectCacheMaintenance(cfg).files.filter(file => file.quarantineLocation).length, 1);
  await assert.rejects(applyCacheMaintenance(cfg, first.input), /进入恢复/);
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(applied.prepared))).journal.status, "conflict");
  assert.equal(inspectCacheMaintenance(cfg).complete, true);
  assert.equal((await restoreCacheMaintenance(cfg, restoreInput(reapplied.prepared))).journal.status, "complete");
}));

test("E3 prepared pending sources are protected from a second plan while exact resume retains original baseline", async () => fixture(async cfg => {
  fresh(cfg, "reserved"); const { input } = await approve(cfg);
  await assert.rejects(applyCacheMaintenance(cfg, input, { point(point) { if (point === "after-prepared") throw new Error("paused test"); } }));
  assert.equal(inspectCacheMaintenance(cfg).complete, true);
  await assert.rejects(planCacheMaintenance(cfg), /没有可维护文件/);
  assert.equal((await applyCacheMaintenance(cfg, input)).journal.status, "complete");
}));

test("E3 actual local input replay cold-generates quarantined vector and restore preserves both", async () => fixture(async cfg => {
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    requests++; const inputs = JSON.parse(body).input as string[];
    res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 0] })) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cfg.rag!.embedding!.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const input = "private input never stored", scope = `memory-v1:${projectIdentity(cfg)}`;
  const ownership = { cfg, dependencies: [[{ kind: "query" as const, reference: null, hash: hash(input) }]] };
  try {
    await embedTexts(cfg.rag!.embedding!, cfg.output, [input], scope, ownership);
    const approved = await approve(cfg), applied = await applyCacheMaintenance(cfg, approved.input);
    const replayed = await embedTexts(cfg.rag!.embedding!, cfg.output, [input], scope, ownership);
    assert.equal(requests, 2); assert.equal(replayed.cacheHits, 0);
    assert.equal((await restoreCacheMaintenance(cfg, restoreInput(applied.prepared))).journal.status, "conflict");
    for (const file of ["prepared.json", "journal.json"]) {
      const text = fs.readFileSync(disk(cfg, `maintenance/quarantine/${approved.input.id}/${file}`), "utf8");
      assert.ok(!text.includes(input)); assert.ok(!text.includes(cfg.rag!.embedding!.baseUrl));
    }
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}));

const cutPoints = ["after-prepared", "after-first-journal", "after-link", "after-unlink", "after-item"] as const;
for (const phase of ["quarantine", "restore"] as const) for (const point of cutPoints) {
  if (phase === "restore" && point === "after-prepared") continue;
  test(`E3 real child process interruption: ${phase}/${point}`, async () => fixture(async (cfg, directory) => {
    fresh(cfg, "cut A"); fresh(cfg, "cut B"); const approved = await approve(cfg);
    const applied = phase === "restore" ? await applyCacheMaintenance(cfg, approved.input) : undefined;
    const input = applied ? restoreInput(applied.prepared) : approved.input;
    const configFile = path.join(directory, "config.json"), inputFile = path.join(directory, "input.json");
    fs.writeFileSync(configFile, JSON.stringify(cfg)); fs.writeFileSync(inputFile, JSON.stringify(input));
    const child = spawnSync(process.execPath, ["-e", `
      const fs = require('node:fs');
      const { parseProjectConfig } = require(process.argv[1] + '/config.js');
      const operations = require(process.argv[1] + '/cache-quarantine-operations.js');
      const cfg = parseProjectConfig(JSON.parse(fs.readFileSync(process.argv[2], 'utf8')));
      const input = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'));
      const action = process.argv[4] === 'restore' ? operations.restoreCacheMaintenance : operations.applyCacheMaintenance;
      action(cfg, input, { point(point, index) { if (point === process.argv[5] && (index === undefined || index === 0)) process.exit(93); } })
        .then(() => process.exit(0)).catch(e => { console.error(e.message); process.exit(2); });
    `, __dirname, configFile, inputFile, phase, point], { encoding: "utf8", timeout: 15000, windowsHide: true });
    assert.equal(child.status, 93, child.stderr);
    const loaded = loadQuarantineRecords(cfg).operations[0]!, actual = cachePhysicalState(cfg, loaded.prepared, 0);
    if (point === "after-link") {
      assert.equal(actual.state, "both-linked");
      if (phase === "quarantine") assert.equal((await applyCacheMaintenance(cfg, approved.input)).journal.status, "conflict");
      assert.equal((await restoreCacheMaintenance(cfg, restoreInput(loaded.prepared))).journal.status, "complete");
    } else if (phase === "quarantine") {
      assert.equal(actual.state, point === "after-unlink" || point === "after-item" ? "target" : "source");
      assert.equal((await applyCacheMaintenance(cfg, approved.input)).journal.status, "complete");
      assert.equal((await restoreCacheMaintenance(cfg, restoreInput(loaded.prepared))).journal.status, "complete");
    } else {
      assert.equal(actual.state, point === "after-first-journal" ? "target" : "source");
      await assert.rejects(applyCacheMaintenance(cfg, approved.input), /进入恢复/);
      assert.equal((await restoreCacheMaintenance(cfg, restoreInput(loaded.prepared))).journal.status, "complete");
    }
    assert.ok(loaded.prepared.record.plan.items.every(item => fs.existsSync(disk(cfg, item.sourceRelative)) && !fs.existsSync(disk(cfg, item.targetRelative))));
  }));
}

test("E3 junction targets are rejected without traversal or damage to outside bytes", async () => fixture(async (cfg, directory) => {
  fresh(cfg, "junction"); const { input, record } = await approve(cfg), outside = path.join(directory, "outside"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "outside");
  const result = await applyCacheMaintenance(cfg, input, { point(point) {
    if (point === "after-first-journal") fs.symlinkSync(outside, disk(cfg, `maintenance/quarantine/${input.id}/files`), "junction");
  } });
  assert.equal(result.journal.status, "conflict"); assert.ok(fs.existsSync(disk(cfg, record.plan.items[0]!.sourceRelative)));
  assert.equal(fs.readFileSync(path.join(outside, "keep"), "utf8"), "outside"); assert.equal(inspectCacheMaintenance(cfg).complete, false);
}));

test("E3 CLI exact input, default permissions, JSON receipt, status, restore and HTTP denial", async () => fixture(async (cfg, directory) => {
  for (const action of ["cache-maintenance-apply", "cache-maintenance-restore", "cache-maintenance-status"]) assert.throws(() => parseJobInput({ action }));
  await assert.rejects(projectMain(["cache-maintenance-apply", "--force"]));
  await assert.rejects(projectMain(["cache-maintenance-restore", "--operation-id", "a".repeat(32), "--expected-hash", hash("x"), "--question", "x"]));
  fresh(cfg, "cli"); const { input } = await approve(cfg), configFile = path.join(directory, "config.json"); fs.writeFileSync(configFile, JSON.stringify(cfg));
  const cli = (args: string[]) => spawnSync(process.execPath, [path.join(__dirname, "cli.js"), ...args, "--config", configFile], { encoding: "utf8", timeout: 15000, windowsHide: true });
  const applied = cli(["cache-maintenance-apply", "--id", input.id, "--expected-hash", input.expectedHash, "--approval-hash", input.approvalHash, "--operation-id", input.operationId]);
  assert.equal(applied.status, 0, applied.stderr); const result = JSON.parse(applied.stdout); assert.equal(result.journal.status, "complete");
  cfg.cacheMaintenance!.allowQuarantine = false; fs.writeFileSync(configFile, JSON.stringify(cfg)); const before = snapshot(cfg.output);
  assert.equal(cli(["cache-maintenance-status", "--operation-id", input.id]).status, 0); assert.deepEqual(snapshot(cfg.output), before);
  assert.equal(cli(["cache-maintenance-restore", "--operation-id", input.id, "--expected-hash", result.prepared.bindingHash]).status, 2);
  cfg.cacheMaintenance!.allowQuarantine = true; fs.writeFileSync(configFile, JSON.stringify(cfg));
  const restored = cli(["cache-maintenance-restore", "--operation-id", input.id, "--expected-hash", result.prepared.bindingHash]);
  assert.equal(restored.status, 0, restored.stderr); assert.equal(JSON.parse(restored.stdout).journal.status, "complete");
}));
