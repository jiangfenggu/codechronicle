/** 账本版本、治理边界和实际读写入口的行为回归；不调用真实模型或向量服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, acceptedKnowledgeContext, knowledgeMemoryCandidates, loadKnowledgeLedger,
  parseKnowledgeLedger, saveKnowledgeLedger, type KnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, acceptedExperienceContext, experienceMemoryCandidates, loadExperiences,
  parseExperienceLedger, saveExperiences, type ExperienceLedger, type ExperienceRevision } from "./experience-store";
import { extractKnowledge, listKnowledge, reviewKnowledge } from "./domain";
import { extractExperiences, listExperiences, reviewExperience } from "./experience";
import { loadEvents, recordArtifactEvents } from "./events";
import { initializeProjectIdentity, projectIdentity } from "./identity";
import { revisionMemoryStatus } from "./memory-ledger";
import type { MemoryAppliedOperation, Model, ProjectConfig, ProjectIndex, ScenarioRule } from "./types";

/** 有边界的临时工程；源码、记忆输出与清理目标分别固定。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex) => Promise<void> | void): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-memory-ledger-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "payment.ts"), "export const paymentMinimum = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "memory-ledger-fixture", contextChars: 16000 });
    const index = await buildProjectIndex(cfg);
    const artifact = path.join(cfg.output, "audit-fixture.json"); fs.writeFileSync(artifact, "{}");
    recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "memory-ledger-fixture",
      summary: "payment boundary evidence", outcome: "needs-verification", evidence: ["F:root/payment.ts"] }]);
    await action(cfg, index);
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-memory-ledger-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 固定规则只检验格式与强制隔离，不假装阶段 A 已接入任务场景引擎。 */
const conditions: ScenarioRule = { version: 1, mode: "conditions", requiresAll: [
  { id: "audit-only", field: "task.kind", operator: "eq", value: "audit" },
], forbidsAny: [], prefersAll: [] };
const scopeOnly: ScenarioRule = { version: 1, mode: "scope-only", requiresAll: [], forbidsAny: [], prefersAll: [] };

function knowledge(index: ProjectIndex, id = "a".repeat(24)): KnowledgeRevision {
  return { id, revision: 1, kind: "rule", title: "payment boundary", statement: "Payment requires a validated lower boundary.",
    evidence: ["F:root/payment.ts"], uncertainties: [], decision: "accepted", origin: "human", rationale: "checked source",
    createdAt: "2026-11-03T00:00:00.000Z", anchors: bindEvidence(index, ["F:root/payment.ts"]) };
}
function experience(cfg: ProjectConfig, index: ProjectIndex, id = "b".repeat(24)): ExperienceRevision {
  const draft = { title: "payment boundary lesson", problem: "payment boundary validation", conditions: ["current payment source"],
    solution: "Check the lower boundary.", contraindications: ["Not a general accounting rule."], repositories: ["root"],
    sourceEvents: [loadEvents(cfg)[0]!.id], evidence: ["F:root/payment.ts"] };
  return { ...draft, ...bindExperience(draft, index, cfg), id, revision: 1, project: projectIdentity(cfg),
    decision: "accepted", origin: "human", rationale: "checked event and source", createdAt: "2026-11-03T00:00:00.000Z" };
}
function operation(kind: "K" | "X", id: string): MemoryAppliedOperation {
  return { operationId: `fixture-${kind}`, proposalRef: "maintenance-fixture:1", planHash: "c".repeat(64),
    outputRevisions: [`${kind}:${id}:1`], approvalHash: "d".repeat(64) };
}
function extractor(entries: unknown[]): Model {
  let calls = 0; return async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries });
}

test("v1只读兼容保留正文引用锚点和文件字节，active与legacy仅存在于查看结果", async () => fixture(async (cfg, index) => {
  const k: KnowledgeLedger = { version: 1, revisions: [knowledge(index)] };
  const x: ExperienceLedger = { version: 1, revisions: [experience(cfg, index)] };
  saveKnowledgeLedger(cfg, k); saveExperiences(cfg, x);
  const kFile = path.join(cfg.output, "knowledge/domain.json"), xFile = path.join(cfg.output, "knowledge/experiences.json");
  const beforeK = fs.readFileSync(kFile), beforeX = fs.readFileSync(xFile);
  assert.strictEqual(parseKnowledgeLedger(k), k); assert.strictEqual(parseExperienceLedger(x, projectIdentity(cfg)), x);
  assert.deepEqual(loadKnowledgeLedger(cfg), k); assert.deepEqual(loadExperiences(cfg), x);
  assert.equal(revisionMemoryStatus(k.revisions[0]!).scenario, "legacy-text");
  assert.deepEqual(acceptedKnowledgeContext(index, cfg, "payment", 4000).evidence, [`K:${k.revisions[0]!.id}:1`]);
  assert.deepEqual(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000).evidence, [`X:${x.revisions[0]!.id}:1`]);
  const listedK = await listKnowledge(index, cfg) as { memoryStatus: { lifecycle: string; scenario: string } }[];
  const listedX = await listExperiences(index, cfg) as { memoryStatus: { lifecycle: string; scenario: string } }[];
  assert.equal(listedK[0]!.memoryStatus.lifecycle, "active"); assert.equal(listedX[0]!.memoryStatus.scenario, "legacy-text");
  assert.deepEqual(fs.readFileSync(kFile), beforeK); assert.deepEqual(fs.readFileSync(xFile), beforeX);
  assert.equal(Object.hasOwn(loadKnowledgeLedger(cfg).revisions[0]!, "lifecycle"), false);
}));

test("v1拒绝所有v2治理字段，v2拒绝缺失字段和未开放X关系", async () => fixture((cfg, index) => {
  const k = knowledge(index), x = experience(cfg, index);
  for (const field of ["lifecycle", "scenarioRule", "derivedFrom", "operationId", "appliedOperations"]) {
    assert.throws(() => parseKnowledgeLedger({ version: 1, revisions: [{ ...k, [field]: undefined }] }), /v1/);
    assert.throws(() => parseExperienceLedger({ version: 1, revisions: [{ ...x, [field]: null }] }, projectIdentity(cfg)), /v1/);
  }
  assert.throws(() => parseKnowledgeLedger({ version: 1, revisions: [k], appliedOperations: [] }), /v1/);
  assert.throws(() => parseKnowledgeLedger({ version: 2, revisions: [{ ...k, lifecycle: "active" }] }), /appliedOperations/);
  assert.throws(() => parseKnowledgeLedger({ version: 2, revisions: [k], appliedOperations: [] }), /lifecycle/);
  assert.throws(() => parseExperienceLedger({ version: 2, revisions: [{ ...x, lifecycle: "active", scenarioRule: null }], appliedOperations: [] }, projectIdentity(cfg)), /规则/);
  for (const version of [1, 2]) for (const field of ["supersedes", "conflicts"]) {
    assert.throws(() => parseExperienceLedger({ version, revisions: [{ ...x, ...(version === 2 ? { lifecycle: "active" } : {}), [field]: [] }],
      ...(version === 2 ? { appliedOperations: [] } : {}) }, projectIdentity(cfg)), /尚未开放/);
  }
  assert.throws(() => parseKnowledgeLedger({ version: 2, revisions: [{ ...k, lifecycle: "active", scenarioRule: scopeOnly, origin: "model" }], appliedOperations: [] }), /人工/);
}));

test("v2完整回执与规则可往返，非法回执和保存被拒绝且不覆盖原文件", async () => fixture((cfg, index) => {
  const entry = { ...knowledge(index), lifecycle: "active" as const, scenarioRule: scopeOnly, operationId: "fixture-K" };
  const ledger: KnowledgeLedger = { version: 2, revisions: [entry], appliedOperations: [operation("K", entry.id)] };
  saveKnowledgeLedger(cfg, ledger); assert.deepEqual(loadKnowledgeLedger(cfg), ledger);
  const file = path.join(cfg.output, "knowledge/domain.json"), before = fs.readFileSync(file);
  const badReceipt = { ...operation("K", entry.id), outputRevisions: [`X:${entry.id}:1`] };
  assert.throws(() => saveKnowledgeLedger(cfg, { ...ledger, appliedOperations: [badReceipt] }), /回执/);
  assert.throws(() => parseKnowledgeLedger({ ...ledger, appliedOperations: [...ledger.appliedOperations!, ...ledger.appliedOperations!] }), /重复/);
  assert.throws(() => parseKnowledgeLedger({ ...ledger, appliedOperations: [] }), /operationId/);
  assert.throws(() => saveKnowledgeLedger(cfg, { ...ledger, revisions: [{ ...entry, rationale: "x".repeat(8000001) }] }), /8 MB/);
  assert.deepEqual(fs.readFileSync(file), before);
  const wrongProject = { ...experience(cfg, index), project: "another-project" };
  assert.throws(() => saveExperiences(cfg, { version: 1, revisions: [wrongProject] }), /作用域/);
}));

test("词法正文与语义候选共用生命周期和强制条件门禁，归档替代者不复活旧K", async () => fixture((cfg, index) => {
  const old = { ...knowledge(index, "1".repeat(24)), lifecycle: "active" as const };
  const replacement = { ...knowledge(index, "2".repeat(24)), lifecycle: "archived" as const, supersedes: [old.id] };
  const blocked = { ...knowledge(index, "3".repeat(24)), lifecycle: "active" as const, scenarioRule: conditions };
  const allowed = { ...knowledge(index, "4".repeat(24)), lifecycle: "active" as const, scenarioRule: scopeOnly };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [old, replacement, blocked, allowed], appliedOperations: [] });
  const xBlocked = { ...experience(cfg, index, "5".repeat(24)), lifecycle: "active" as const, scenarioRule: conditions };
  const xArchived = { ...experience(cfg, index, "6".repeat(24)), lifecycle: "archived" as const };
  const xAllowed = { ...experience(cfg, index, "7".repeat(24)), lifecycle: "active" as const, scenarioRule: scopeOnly };
  saveExperiences(cfg, { version: 2, revisions: [xBlocked, xArchived, xAllowed], appliedOperations: [] });
  assert.deepEqual(knowledgeMemoryCandidates(index, cfg, "payment").map((e) => e.reference), [`K:${allowed.id}:1`]);
  assert.deepEqual(experienceMemoryCandidates(index, cfg, "payment", new Set(["root"])).map((e) => e.reference), [`X:${xAllowed.id}:1`]);
  assert.deepEqual(acceptedKnowledgeContext(index, cfg, "payment", 8000).evidence, [`K:${allowed.id}:1`]);
  assert.deepEqual(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 8000).evidence, [`X:${xAllowed.id}:1`]);
  assert.equal(revisionMemoryStatus(blocked).bodyAllowed, false); assert.match(revisionMemoryStatus(blocked).note, /尚未接入/);
  assert.equal(revisionMemoryStatus(replacement).lifecycle, "archived");
}));

test("人工v2修订保留规则生命周期和回执，新规则须候选再审核，普通修订不继承操作ID", async () => fixture(async (cfg, index) => {
  const k = { ...knowledge(index), lifecycle: "active" as const, scenarioRule: scopeOnly, operationId: "fixture-K" };
  const x = { ...experience(cfg, index), lifecycle: "active" as const, scenarioRule: scopeOnly, operationId: "fixture-X" };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [operation("K", k.id)] });
  saveExperiences(cfg, { version: 2, revisions: [x], appliedOperations: [operation("X", x.id)] });
  const kDraft = { kind: k.kind, title: k.title, statement: k.statement, evidence: k.evidence, uncertainties: k.uncertainties };
  const xDraft = { title: x.title, problem: x.problem, conditions: x.conditions, solution: x.solution,
    contraindications: x.contraindications, repositories: x.repositories, sourceEvents: x.sourceEvents, evidence: x.evidence };
  const kRevised = await reviewKnowledge(index, cfg, { id: k.id, revision: 1, decision: "revise", note: "正文修订，保留原条件", draft: kDraft });
  const xRevised = await reviewExperience(index, cfg, { id: x.id, revision: 1, decision: "revise", note: "正文修订，保留原条件", draft: xDraft });
  assert.deepEqual(kRevised.scenarioRule, scopeOnly); assert.deepEqual(xRevised.scenarioRule, scopeOnly);
  assert.equal(kRevised.lifecycle, "active"); assert.equal(xRevised.lifecycle, "active");
  assert.equal(kRevised.operationId, undefined); assert.equal(xRevised.operationId, undefined);
  const kRule = await reviewKnowledge(index, cfg, { id: k.id, revision: 2, decision: "revise", note: "只允许审查场景", draft: { ...kDraft, scenarioRule: conditions } });
  const xRule = await reviewExperience(index, cfg, { id: x.id, revision: 2, decision: "revise", note: "只允许审查场景", draft: { ...xDraft, scenarioRule: conditions } });
  assert.equal(kRule.decision, "candidate"); assert.equal(xRule.decision, "candidate");
  const acceptedK = await reviewKnowledge(index, cfg, { id: k.id, revision: 3, decision: "accept", note: "规则与正文已核对" });
  const acceptedX = await reviewExperience(index, cfg, { id: x.id, revision: 3, decision: "accept", note: "规则与条件一致" });
  assert.deepEqual(acceptedK.scenarioRule, conditions); assert.deepEqual(acceptedX.scenarioRule, conditions);
  assert.equal(acceptedKnowledgeContext(index, cfg, "payment", 4000).evidence.length, 0);
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000).evidence.length, 0);
  assert.equal(loadKnowledgeLedger(cfg).version, 2); assert.equal(loadExperiences(cfg).version, 2);
  assert.deepEqual(loadKnowledgeLedger(cfg).appliedOperations, [operation("K", k.id)]);
  assert.deepEqual(loadExperiences(cfg).appliedOperations, [operation("X", x.id)]);
}));

test("普通v2提取保留账本版本和回执，模型不能自动赋予scope-only", async () => fixture(async (cfg, index) => {
  const k = { ...knowledge(index), lifecycle: "active" as const, operationId: "fixture-K" };
  const x = { ...experience(cfg, index), lifecycle: "active" as const, operationId: "fixture-X" };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [operation("K", k.id)] });
  saveExperiences(cfg, { version: 2, revisions: [x], appliedOperations: [operation("X", x.id)] });
  const kDraft = { kind: "rule", title: "payment new rule", statement: "A new payment boundary rule.", evidence: k.evidence, uncertainties: [] };
  const xDraft = { title: "payment new lesson", problem: x.problem, conditions: x.conditions, solution: x.solution,
    contraindications: x.contraindications, repositories: x.repositories, sourceEvents: x.sourceEvents, evidence: x.evidence };
  assert.equal((await extractKnowledge(index, cfg, "payment", extractor([kDraft]))).created.length, 1);
  assert.equal((await extractExperiences(index, cfg, "root", "payment", extractor([xDraft]))).created.length, 1);
  assert.equal(loadKnowledgeLedger(cfg).version, 2); assert.equal(loadExperiences(cfg).version, 2);
  assert.equal(loadKnowledgeLedger(cfg).revisions[1]!.lifecycle, "active"); assert.equal(loadExperiences(cfg).revisions[1]!.lifecycle, "active");
  assert.equal(loadKnowledgeLedger(cfg).revisions[1]!.scenarioRule, undefined);
  assert.deepEqual(loadKnowledgeLedger(cfg).appliedOperations, [operation("K", k.id)]);
  assert.deepEqual(loadExperiences(cfg).appliedOperations, [operation("X", x.id)]);
  await assert.rejects(() => extractKnowledge(index, cfg, "payment", extractor([{ ...kDraft, title: "forged scope", scenarioRule: scopeOnly }])), /模型提取不能/);
  await assert.rejects(() => extractExperiences(index, cfg, "root", "payment", extractor([{ ...xDraft, title: "forged scope", scenarioRule: scopeOnly }])), /模型提取不能/);
}));

test("v1普通修订不能偷偷升级规则，身份初始化接受Xv2及混合K2X1", async () => fixture(async (cfg, index) => {
  const k = knowledge(index), x = experience(cfg, index);
  saveKnowledgeLedger(cfg, { version: 1, revisions: [k] });
  await assert.rejects(() => reviewKnowledge(index, cfg, { id: k.id, revision: 1, decision: "revise", note: "规则需迁移", draft: { ...k, scenarioRule: scopeOnly } }), /显式迁移/);
  saveExperiences(cfg, { version: 2, revisions: [{ ...x, lifecycle: "active" }], appliedOperations: [] });
  fs.unlinkSync(path.join(cfg.output, "knowledge/project-identity.json"));
  assert.equal(initializeProjectIdentity(cfg), cfg.projectId);
  saveKnowledgeLedger(cfg, { version: 2, revisions: [{ ...k, lifecycle: "active" }], appliedOperations: [] });
  saveExperiences(cfg, { version: 1, revisions: [x] });
  assert.equal((await buildProjectIndex(cfg)).projectId, cfg.projectId);
  assert.equal(loadKnowledgeLedger(cfg).version, 2); assert.equal(loadExperiences(cfg).version, 1);
}));
