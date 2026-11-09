/** D 协调器集成回归：真实本地索引、批准、单账本提交及中断恢复，不调用外部模型。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, acceptedKnowledgeContext, loadKnowledgeLedger, saveKnowledgeLedger,
  type KnowledgeRevision } from "./domain-store";
import { reviewKnowledge } from "./domain";
import { bindExperience, loadExperiences, saveExperiences, type ExperienceRevision } from "./experience-store";
import { appendEvents, loadEvents } from "./events";
import { projectIdentity } from "./identity";
import { applyMemoryMaintenance, parseMaintenanceApplyInput } from "./memory-apply";
import { listMemoryMaintenance, planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { readMaintenanceLedger } from "./maintenance-operations";
import { hash } from "./paths";
import { parseScenarioRule } from "./scenario-rules";
import type { MaintenanceApplyInput, MaintenanceKind, MaintenanceProposalView, ProjectConfig, ProjectIndex } from "./types";

/**
 * 每例创建独立源码与输出，所有删除先核对绝对临时路径归属。
 * @param action 测试动作，不接触用户现有输出目录。
 * @returns 断言与清理完成；失败仍清理自己创建的临时目录。
 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-apply-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "rule.ts"), "export const minimum = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(directory, "out"),
      memoryGovernance: { maintenance: { enabled: true } } });
    await action(cfg, await buildProjectIndex(cfg));
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("memory-apply-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 最小已审核 K 夹具，正文相同、历史 ID 不同，以检验完整来源保留。 */
function seedK(cfg: ProjectConfig, index: ProjectIndex, decisions: KnowledgeRevision["decision"][] = ["accepted", "accepted"]): KnowledgeRevision[] {
  const revisions: KnowledgeRevision[] = decisions.map((decision, i) => ({ id: String(i + 1).repeat(24), revision: 1,
    kind: "rule", title: `minimum ${i}`, statement: "Check the minimum boundary.", evidence: ["F:root/rule.ts"],
    uncertainties: [], lifecycle: "active", scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }),
    decision, origin: "human", rationale: "fixture approval", createdAt: "2026-11-03T00:00:00.000Z",
    anchors: bindEvidence(index, ["F:root/rule.ts"]) }));
  saveKnowledgeLedger(cfg, { version: 2, revisions, appliedOperations: [] });
  return revisions;
}

/** 最小已审核 X 夹具，真实事件由显式建库生成，整理应用不追加事件。 */
function seedX(cfg: ProjectConfig, index: ProjectIndex): ExperienceRevision[] {
  const artifact = path.join(cfg.output, "reports/seed-audit.txt");
  fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, "fixture audit\n");
  appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: "reports/seed-audit.txt",
    occurredAt: "2026-11-03T00:00:00.000Z", summary: "fixture audited minimum", outcome: "reviewed-not-validation",
    evidence: ["F:root/rule.ts"], artifact: { path: "reports/seed-audit.txt", hash: hash(fs.readFileSync(artifact)) } }]);
  const revisions: ExperienceRevision[] = ["7", "8"].map((id, i) => {
    const draft = { title: `minimum experience ${i}`, problem: "minimum boundary", conditions: ["current source"],
      solution: "Check the minimum boundary.", contraindications: ["unrelated scope"], repositories: ["root"],
      sourceEvents: [loadEvents(cfg)[0]!.id], evidence: ["F:root/rule.ts"], lifecycle: "active" as const,
      scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) };
    return { ...draft, ...bindExperience(draft, index, cfg), id: id.repeat(24), revision: 1, project: projectIdentity(cfg),
      decision: "accepted", origin: "human", rationale: "fixture approval", createdAt: "2026-11-03T00:00:00.000Z" };
  });
  saveExperiences(cfg, { version: 2, revisions, appliedOperations: [] });
  return revisions;
}

/** 将实际所见提案批准并绑定 DTO，不能省略批准哈希或沿用旧修订。 */
async function approve(cfg: ProjectConfig, index: ProjectIndex, view: MaintenanceProposalView,
  operationId = "a".repeat(32)): Promise<MaintenanceApplyInput> {
  const approved = await reviewMemoryMaintenance(index, cfg, { id: view.proposal.id, revision: view.latest.revision,
    planHash: view.latest.planHash, decision: "accept", note: "逐项核对来源、规则和影响" });
  assert.equal(approved.state, "approved");
  return { kind: approved.latest.plan.kind, id: approved.proposal.id, revision: approved.latest.revision,
    planHash: approved.latest.planHash, approvalHash: approved.proposal.reviews.at(-1)!.approvalHash, operationId };
}

test("D apply input rejects unknown, missing, noncanonical and unbounded authorization fields before writes", () => {
  const valid: MaintenanceApplyInput = { kind: "knowledge", id: "a".repeat(32), revision: 1,
    planHash: "b".repeat(64), approvalHash: "c".repeat(64), operationId: "d".repeat(32) };
  assert.deepEqual(parseMaintenanceApplyInput(valid), valid);
  for (const raw of [null, [], { ...valid, revision: 101 }, { ...valid, revision: "1" }, { ...valid, revision: 1.2 },
    { ...valid, approvalHash: undefined }, { ...valid, planHash: "B".repeat(64) }, { ...valid, operationId: "legacy-id" },
    { ...valid, kind: "K" }, { ...valid, apply: true }, { ...valid, outputRevisions: [] }]) assert.throws(() => parseMaintenanceApplyInput(raw));
});

for (const kind of ["knowledge", "experience"] as MaintenanceKind[]) {
  test(`D ${kind} merge preserves original history, all sources and authoritative receipt; exact replay writes no revisions`, async () => fixture(async (cfg, index) => {
    const entries = kind === "knowledge" ? seedK(cfg, index) : seedX(cfg, index);
    const eventsFile = path.join(cfg.output, "knowledge/engineering-events.json");
    const events = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
    const selected = (await planMemoryMaintenance(index, cfg, { kind })).proposals.find((view) => view.latest.plan.action === "exact-duplicate")!;
    assert.ok(selected);
    const input = await approve(cfg, index, selected);
    const applied = await applyMemoryMaintenance(index, cfg, input);
    assert.equal(applied.status, "applied"); assert.equal(applied.replayed, false);
    const data = readMaintenanceLedger(cfg, kind);
    assert.deepEqual(data.ledger.revisions.slice(0, entries.length), entries);
    assert.deepEqual(data.ledger.appliedOperations, [applied.operation]);
    assert.equal(applied.operation.proposalRef, `M:${input.id}:1`);
    for (const output of data.ledger.revisions.slice(entries.length)) {
      assert.equal(output.operationId, input.operationId);
      assert.equal(output.derivedFrom?.length, 2);
    }
    if (kind === "knowledge") assert.equal(acceptedKnowledgeContext(index, cfg, "minimum", 4000).evidence.length, 1);
    else assert.equal(loadExperiences(cfg).revisions.filter((entry) => entry.revision > 1 && entry.lifecycle === "archived").length, 1);
    assert.equal((await listMemoryMaintenance(index, cfg, input.id))[0]!.state, "applied");
    const again = await applyMemoryMaintenance(index, cfg, input);
    assert.equal(again.replayed, true); assert.deepEqual(again.operation, applied.operation);
    assert.deepEqual(readMaintenanceLedger(cfg, kind).bytes, data.bytes);
    assert.deepEqual(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null, events);
    for (const altered of [{ ...input, planHash: "e".repeat(64) }, { ...input, approvalHash: "f".repeat(64) },
      { ...input, revision: 2 }]) await assert.rejects(applyMemoryMaintenance(index, cfg, altered), /绑定/);
    assert.deepEqual(readMaintenanceLedger(cfg, kind).bytes, data.bytes);
  }));
}

test("D receipt takes priority after ordinary review and proposal disappearance; projection uses current ledger", async () => fixture(async (cfg, index) => {
  seedK(cfg, index);
  const input = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
  const first = await applyMemoryMaintenance(index, cfg, input);
  const survivor = loadKnowledgeLedger(cfg).revisions.at(-1)!;
  const revised = await reviewKnowledge(index, cfg, { id: survivor.id, revision: survivor.revision, decision: "revise",
    note: "随后普通正文修订", draft: { kind: survivor.kind, title: survivor.title, statement: "A subsequent manual rule.",
      evidence: survivor.evidence, uncertainties: survivor.uncertainties } });
  assert.equal(revised.operationId, undefined);
  const before = readMaintenanceLedger(cfg, "knowledge");
  const proposalFile = path.join(cfg.output, "knowledge/maintenance/proposals", `${input.id}.json`);
  assert.ok(proposalFile.startsWith(path.resolve(cfg.output) + path.sep)); fs.unlinkSync(proposalFile);
  const replay = await applyMemoryMaintenance(index, cfg, input);
  assert.equal(replay.replayed, true); assert.deepEqual(replay.operation, first.operation);
  assert.equal(replay.ledgerHash, before.hash); assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before.bytes);
  const snapshots = path.join(cfg.output, "knowledge/snapshots");
  const bodies = fs.readdirSync(snapshots).map((file) => JSON.parse(fs.readFileSync(path.join(snapshots, file), "utf8")) as { domain: string });
  assert.ok(bodies.some((body) => body.domain === `knowledge/objects/${hash(JSON.stringify(loadKnowledgeLedger(cfg)))}.json`));
}));

test("D before-replace fault retains exact bytes and prepared retry preserves timestamp", async () => fixture(async (cfg, index) => {
  seedK(cfg, index);
  const input = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
  const before = readMaintenanceLedger(cfg, "knowledge").bytes;
  await assert.rejects(applyMemoryMaintenance(index, cfg, input, (point) => { if (point === "before-replace") throw new Error("injected-before"); }), /injected-before/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before);
  const preparedFile = path.join(cfg.output, "knowledge/maintenance/operations", input.operationId, "prepared.json");
  const prepared = fs.readFileSync(preparedFile);
  const result = await applyMemoryMaintenance(index, cfg, input);
  assert.equal(result.status, "applied"); assert.equal(result.replayed, false);
  assert.deepEqual(fs.readFileSync(preparedFile), prepared);
  assert.equal(loadKnowledgeLedger(cfg).appliedOperations?.length, 1);
}));

for (const point of ["after-replace", "projection"] as const) {
  test(`D ${point} fault reports authoritative commit and retry recovers without appending`, async () => fixture(async (cfg, index) => {
    seedK(cfg, index);
    const input = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
    const pending = await applyMemoryMaintenance(index, cfg, input, (current) => { if (current === point) throw new Error("injected-post-commit"); });
    assert.equal(pending.status, "applied-projection-pending"); assert.equal(pending.projection, "pending");
    assert.equal(loadKnowledgeLedger(cfg).appliedOperations?.length, 1);
    const before = readMaintenanceLedger(cfg, "knowledge").bytes;
    const recovered = await applyMemoryMaintenance(index, cfg, input);
    assert.equal(recovered.status, "applied"); assert.equal(recovered.replayed, true);
    assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before);
  }));
}

test("D stale index preserves committed receipt and allows recovery after explicit reindex", async () => fixture(async (cfg, index) => {
  seedK(cfg, index);
  const input = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
  await applyMemoryMaintenance(index, cfg, input);
  fs.writeFileSync(path.join(cfg.root, "rule.ts"), "export const minimum = 2;\n");
  const before = readMaintenanceLedger(cfg, "knowledge").bytes;
  const replay = await applyMemoryMaintenance(index, cfg, input);
  assert.equal(replay.status, "applied-projection-pending"); assert.equal(replay.replayed, true);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before);
  const updated = await buildProjectIndex(cfg);
  assert.equal((await applyMemoryMaintenance(updated, cfg, input)).status, "applied");
}));

test("D pending or stale approval and disabled maintenance fail without authoritative writes", async () => fixture(async (cfg, index) => {
  seedK(cfg, index);
  const proposal = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  const raw: MaintenanceApplyInput = { kind: "knowledge", id: proposal.proposal.id, revision: proposal.latest.revision,
    planHash: proposal.latest.planHash, approvalHash: "b".repeat(64), operationId: "c".repeat(32) };
  const before = readMaintenanceLedger(cfg, "knowledge").bytes;
  await assert.rejects(applyMemoryMaintenance(index, cfg, raw), /批准/);
  const input = await approve(cfg, index, proposal);
  const disabled = { ...cfg, memoryGovernance: undefined };
  await assert.rejects(applyMemoryMaintenance(index, disabled, input), /启用/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before);
  const ledger = loadKnowledgeLedger(cfg);
  saveKnowledgeLedger(cfg, { ...ledger, revisions: [...ledger.revisions, { ...ledger.revisions[0]!, revision: 2, rationale: "unrelated change" }] });
  const changed = readMaintenanceLedger(cfg, "knowledge").bytes;
  await assert.rejects(applyMemoryMaintenance(index, cfg, input), /过期/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, changed);
}));

for (const point of ["before-replace", "after-replace"] as const) {
  test(`D real child process exit at ${point}: abandoned local lock and operation recover safely`, async () => fixture(async (cfg, index) => {
    seedK(cfg, index);
    const input = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
    const before = readMaintenanceLedger(cfg, "knowledge").bytes;
    const script = `const cfg = JSON.parse(process.argv[1]); const input = JSON.parse(process.argv[2]);
      const { loadMaintenanceIndex } = require(${JSON.stringify(path.join(__dirname, "maintenance-index.js"))});
      const { applyMemoryMaintenance } = require(${JSON.stringify(path.join(__dirname, "memory-apply.js"))});
      (async () => { const index = await loadMaintenanceIndex(cfg, { verifyLive: false });
        await applyMemoryMaintenance(index, cfg, input, point => { if (point === process.argv[3]) process.exit(73); });
      })().catch(error => { process.stderr.write(error.message); process.exit(74); });`;
    const exited = await run(process.execPath, ["-e", script, JSON.stringify(cfg), JSON.stringify(input), point]);
    assert.equal(exited.code, 73, exited.stderr);
    assert.equal(fs.existsSync(path.join(cfg.output, ".project.lock")), true);
    if (point === "before-replace") assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, before);
    else assert.equal(loadKnowledgeLedger(cfg).appliedOperations?.length, 1);
    const recovered = await applyMemoryMaintenance(index, cfg, input);
    assert.equal(recovered.status, "applied"); assert.equal(recovered.replayed, point === "after-replace");
    assert.equal(loadKnowledgeLedger(cfg).appliedOperations?.length, 1);
    assert.equal(fs.existsSync(path.join(cfg.output, ".project.lock")), false);
  }));
}

test("D operation namespace refuses same ID across K/X and another ID for the already applied proposal", async () => fixture(async (cfg, index) => {
  seedK(cfg, index); seedX(cfg, index);
  const k = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!);
  const x = await approve(cfg, index, (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!);
  await applyMemoryMaintenance(index, cfg, k);
  const before = readMaintenanceLedger(cfg, "experience").bytes;
  await assert.rejects(applyMemoryMaintenance(index, cfg, x), /绑定|不符/);
  assert.deepEqual(readMaintenanceLedger(cfg, "experience").bytes, before);
  const current = readMaintenanceLedger(cfg, "knowledge").bytes;
  await assert.rejects(applyMemoryMaintenance(index, cfg, { ...k, operationId: "b".repeat(32) }), /已应用|过期/);
  assert.deepEqual(readMaintenanceLedger(cfg, "knowledge").bytes, current);
}));
