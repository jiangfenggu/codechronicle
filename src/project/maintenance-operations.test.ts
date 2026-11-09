/** 单账本提交与故障恢复的运行时回归；所有文件只在自建临时工程内写入。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, type KnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { saveExperiences } from "./experience-store";
import { hash } from "./paths";
import { commitMaintenanceLedger, readMaintenanceLedger, readMaintenancePrepared, recoverMaintenanceProjection } from "./maintenance-operations";
import type { MemoryAppliedOperation, ProjectConfig, ProjectIndex } from "./types";

const createdAt = "2026-11-04T00:00:00.000Z";

/** 临时目录删除前核验父级和固定名前缀，Windows 不通过另一 shell 删除文件。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex, ledger: KnowledgeLedger) => Promise<void> | void): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-operations-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "app.ts"), "export const value = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "out"), projectId: "operations-fixture" });
    const index = await buildProjectIndex(cfg);
    const entry: KnowledgeRevision = { id: "a".repeat(24), revision: 1, decision: "accepted", origin: "human",
      kind: "rule", title: "value rule", statement: "Value has a fixed initial value.", evidence: ["F:root/app.ts"],
      uncertainties: [], lifecycle: "active", rationale: "verified source", createdAt,
      anchors: bindEvidence(index, ["F:root/app.ts"]) };
    const ledger: KnowledgeLedger = { version: 2, revisions: [entry], appliedOperations: [] };
    saveKnowledgeLedger(cfg, ledger);
    await action(cfg, index, ledger);
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("maintenance-operations-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 纯构造固定已批准绑定和输出；模拟编译器，测试实际文件替换与恢复边界。 */
function target(ledger: KnowledgeLedger, id = "b".repeat(32)): { ledger: KnowledgeLedger; operation: MemoryAppliedOperation } {
  const operation: MemoryAppliedOperation = { operationId: id, proposalRef: `M:${"c".repeat(32)}:1`, planHash: "d".repeat(64),
    approvalHash: "e".repeat(64), outputRevisions: [`K:${ledger.revisions[0]!.id}:2`] };
  return { ledger: { ...ledger, revisions: [...ledger.revisions, { ...ledger.revisions[0]!, revision: 2, lifecycle: "archived",
    operationId: id, createdAt }], appliedOperations: [operation] }, operation };
}

test("operations: raw bytes preserved in backup and receipt committed in same ledger", async () => fixture(async (cfg, index, ledger) => {
  const file = path.join(cfg.output, "knowledge/domain.json");
  fs.writeFileSync(file, `\n${JSON.stringify(ledger, null, 2)}\n`);
  const before = readMaintenanceLedger(cfg, "knowledge"), compiled = target(ledger);
  commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: before.hash, createdAt });
  const current = readMaintenanceLedger(cfg, "knowledge");
  assert.deepEqual(current.ledger, compiled.ledger);
  const dir = path.join(cfg.output, "knowledge/maintenance/operations", compiled.operation.operationId);
  assert.deepEqual(fs.readFileSync(path.join(dir, "source-ledger.json")), before.bytes);
  const prepared = readMaintenancePrepared(cfg, "knowledge", compiled.operation.operationId)!;
  assert.equal(prepared.sourceHash, hash(before.bytes)); assert.equal(prepared.targetHash, current.hash);
  const eventFile = path.join(cfg.output, "knowledge/engineering-events.json");
  const events = fs.existsSync(eventFile) ? fs.readFileSync(eventFile) : null;
  assert.equal((await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation)).status, "complete");
  assert.deepEqual(fs.existsSync(eventFile) ? fs.readFileSync(eventFile) : null, events);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "result.json"), "utf8")).ledgerHash, current.hash);
}));

test("operations: replacement-before fault leaves original and deterministic prepared retry succeeds", async () => fixture((cfg, _index, ledger) => {
  const before = readMaintenanceLedger(cfg, "knowledge"), compiled = target(ledger);
  const input = { ...compiled, sourceHash: before.hash, createdAt };
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", input, (point) => {
    if (point === "before-replace") throw new Error("injected-before-replace");
  }), /injected/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before.bytes);
  const preparedBytes = fs.readFileSync(path.join(cfg.output, "knowledge/maintenance/operations", compiled.operation.operationId, "prepared.json"));
  assert.equal(readMaintenancePrepared(cfg, "knowledge", compiled.operation.operationId)!.createdAt, createdAt);
  commitMaintenanceLedger(cfg, "knowledge", input);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/maintenance/operations", compiled.operation.operationId, "prepared.json")), preparedBytes);
  assert.equal(readMaintenanceLedger(cfg, "knowledge").ledger.revisions.length, 2);
}));

test("operations: replacement-after fault proves committed receipt and projection failure is recoverable", async () => fixture(async (cfg, index, ledger) => {
  const before = readMaintenanceLedger(cfg, "knowledge"), compiled = target(ledger);
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: before.hash, createdAt }, (point) => {
    if (point === "after-replace") throw new Error("injected-after-replace");
  }), /injected/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").ledger.appliedOperations, [compiled.operation]);
  const fault = await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation, (point) => {
    if (point === "projection") throw new Error("injected-projection");
  });
  assert.equal(fault.status, "pending"); assert.match(fault.warning!, /已提交/);
  assert.equal((await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation)).status, "complete");
  assert.equal(readMaintenanceLedger(cfg, "knowledge").ledger.revisions.length, 2);
}));

test("operations: projection uses current ledger after later ordinary revision", async () => fixture(async (cfg, index, ledger) => {
  const compiled = target(ledger), before = readMaintenanceLedger(cfg, "knowledge");
  commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: before.hash, createdAt });
  const { operationId: _operationId, ...previous } = compiled.ledger.revisions[1]!;
  const current: KnowledgeLedger = { ...compiled.ledger, revisions: [...compiled.ledger.revisions, { ...previous, revision: 3,
    statement: "Later reviewed statement is retained.", createdAt: "2026-11-04T00:01:00.000Z" }] };
  saveKnowledgeLedger(cfg, current);
  const bytes = readMaintenanceLedger(cfg, "knowledge").bytes;
  assert.equal((await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation)).status, "complete");
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, bytes);
  const catalog = JSON.parse(fs.readFileSync(path.join(cfg.output, "knowledge/catalog.json"), "utf8"));
  const snapshots = fs.readdirSync(path.join(cfg.output, "knowledge/snapshots"));
  assert.ok(snapshots.some((name) => name.endsWith(`-${catalog.domain}.json`)));
  const manifest = JSON.parse(fs.readFileSync(path.join(cfg.output, "knowledge/snapshots", `${catalog.baseline}-${catalog.curated}-${catalog.domain}.json`), "utf8"));
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.output, manifest.domain), "utf8")).revisions.at(-1).revision, 3);
}));

test("operations: invalid source hash, history mutation and output binding do not write", async () => fixture((cfg, _index, ledger) => {
  const compiled = target(ledger), before = readMaintenanceLedger(cfg, "knowledge");
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: "f".repeat(64), createdAt }), /变化/);
  const altered: KnowledgeLedger = { ...compiled.ledger, revisions: [{ ...ledger.revisions[0]!, statement: "overwritten history" }, compiled.ledger.revisions[1]!] };
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", { ...compiled, ledger: altered, sourceHash: before.hash, createdAt }), /历史/);
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", { ...compiled, operation: { ...compiled.operation, proposalRef: "arbitrary" }, sourceHash: before.hash, createdAt }), /绑定/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before.bytes);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/operations")), false);
}));

test("operations: recovery cannot claim committed without a matching authoritative receipt", async () => fixture(async (cfg, index, ledger) => {
  const compiled = target(ledger);
  await assert.rejects(recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation), /未证明/);
  const before = readMaintenanceLedger(cfg, "knowledge");
  commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: before.hash, createdAt });
  await assert.rejects(recoverMaintenanceProjection(index, cfg, "knowledge", { ...compiled.operation, approvalHash: "f".repeat(64) }), /未证明/);
}));

test("operations: corrupt prepared/backup and mismatching approval are never overwritten", async () => fixture((cfg, _index, ledger) => {
  const compiled = target(ledger), before = readMaintenanceLedger(cfg, "knowledge"), input = { ...compiled, sourceHash: before.hash, createdAt };
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", input, () => { throw new Error("pause-before"); }), /pause/);
  const dir = path.join(cfg.output, "knowledge/maintenance/operations", compiled.operation.operationId), manifest = path.join(dir, "prepared.json");
  const prepared = fs.readFileSync(manifest);
  const changed = { ...compiled.operation, approvalHash: "f".repeat(64) };
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", { ...input, operation: changed,
    ledger: { ...compiled.ledger, appliedOperations: [changed] } }), /不匹配/);
  assert.deepEqual(fs.readFileSync(manifest), prepared);
  fs.writeFileSync(manifest, "broken");
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", input)); assert.equal(fs.readFileSync(manifest, "utf8"), "broken");
  fs.writeFileSync(manifest, prepared); fs.appendFileSync(path.join(dir, "source-ledger.json"), " ");
  assert.throws(() => readMaintenancePrepared(cfg, "knowledge", compiled.operation.operationId), /摘要/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before.bytes);
}));

test("operations: corrupt ledger, invalid UTF-8, missing and nonregular files fail closed", async () => fixture((cfg, _index, ledger) => {
  const file = path.join(cfg.output, "knowledge/domain.json");
  fs.writeFileSync(file, "broken"); assert.throws(() => readMaintenanceLedger(cfg, "knowledge"));
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe])); assert.throws(() => readMaintenanceLedger(cfg, "knowledge"));
  fs.unlinkSync(file); assert.throws(() => readMaintenanceLedger(cfg, "knowledge"), /存在/);
  fs.mkdirSync(file); assert.throws(() => readMaintenanceLedger(cfg, "knowledge"), /普通/);
  fs.rmdirSync(file); saveKnowledgeLedger(cfg, ledger);
}));

test("operations: operation namespace binds kind and rejects junction recovery material", async () => fixture((cfg, _index, ledger) => {
  const compiled = target(ledger), before = readMaintenanceLedger(cfg, "knowledge"), input = { ...compiled, sourceHash: before.hash, createdAt };
  assert.throws(() => commitMaintenanceLedger(cfg, "knowledge", input, () => { throw new Error("pause"); }), /pause/);
  saveExperiences(cfg, { version: 2, revisions: [], appliedOperations: [] });
  assert.throws(() => readMaintenancePrepared(cfg, "experience", compiled.operation.operationId));
  const root = path.dirname(cfg.output), foreign = path.join(root, "foreign"); fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, "sentinel"), "untouched");
  const dir = path.join(cfg.output, "knowledge/maintenance/operations", "1".repeat(32));
  fs.symlinkSync(foreign, dir, "junction");
  assert.throws(() => readMaintenancePrepared(cfg, "knowledge", "1".repeat(32)), /链接|联接/);
  assert.equal(fs.readFileSync(path.join(foreign, "sentinel"), "utf8"), "untouched");
}));

test("operations: stale index and corrupt existing objects keep projection pending without writes", async () => fixture(async (cfg, index, ledger) => {
  const compiled = target(ledger), before = readMaintenanceLedger(cfg, "knowledge");
  commitMaintenanceLedger(cfg, "knowledge", { ...compiled, sourceHash: before.hash, createdAt });
  const object = path.join(cfg.output, "knowledge/objects", `${hash(index.files[0]!.text)}.txt`);
  fs.writeFileSync(object, "corrupt retained evidence");
  assert.equal((await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation)).status, "pending");
  assert.equal(fs.readFileSync(object, "utf8"), "corrupt retained evidence");
  fs.writeFileSync(object, index.files[0]!.text);
  fs.writeFileSync(path.join(cfg.root, "app.ts"), "export const value = 2;\n");
  assert.equal((await recoverMaintenanceProjection(index, cfg, "knowledge", compiled.operation)).status, "pending");
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").ledger, compiled.ledger);
}));
