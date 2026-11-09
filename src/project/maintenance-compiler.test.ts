/** D 编译器的领域反例：事务候选保留历史与决定，拒绝范围/规则放宽，且不提交磁盘。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, parseKnowledgeDraft, type KnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, parseExperienceDraft, type ExperienceLedger, type ExperienceRevision } from "./experience-store";
import { projectIdentity } from "./identity";
import { appendEvents } from "./events";
import { hash } from "./paths";
import { maintenancePlanHash } from "./maintenance-store";
import { compileMaintenanceLedger, type MaintenanceLedger } from "./maintenance-compiler";
import type { MaintenancePlan, ProjectConfig, ProjectIndex, ScenarioRule } from "./types";

const rule: ScenarioRule = { version: 1, mode: "conditions", requiresAll: [
  { id: "audit", field: "task.kind", operator: "eq", value: "audit" },
], forbidsAny: [{ id: "exclude", field: "task.intent", operator: "eq", value: "unsafe" }], prefersAll: [] };
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** 只清理本测试明确创建且核对过的临时目录，不操作实际项目账本。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex) => void): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-compile-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "rules.ts"), "export const minimum = 1;\n");
    fs.writeFileSync(path.join(root, "extra.ts"), "export const extra = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(directory, "out"), projectId: "maintenance-compiler-tests" });
    action(cfg, await buildProjectIndex(cfg));
  } finally {
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith("maintenance-compile-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 创建完整已接受来源，ID 可独立于标题，用来检验保留旧身份。 */
function knowledge(index: ProjectIndex, letter = "a", overrides: Partial<KnowledgeRevision> = {}): KnowledgeRevision {
  const draft = parseKnowledgeDraft({ kind: "rule", title: `数量规则${letter}`, statement: "最低数量为1。", evidence: ["F:root/rules.ts"],
    uncertainties: [], lifecycle: "active", scenarioRule: rule });
  return { ...draft, id: letter.repeat(24), revision: 1, decision: "accepted", origin: "human", rationale: "人工来源",
    createdAt: "2026-11-03T00:00:00.000Z", anchors: bindEvidence(index, draft.evidence), ...overrides };
}

/** 用真实只读事件依据构造经验，整理本身不会产生新事件。 */
function experience(cfg: ProjectConfig, index: ProjectIndex, letter = "a"): ExperienceRevision {
  const relative = `compiler-source-${letter}.txt`, artifact = path.join(cfg.output, relative);
  fs.writeFileSync(artifact, `checked ${letter}\n`);
  const event = appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: `fixture-${letter}`, summary: `checked ${letter}`,
    occurredAt: "2026-11-03T00:00:00.000Z", outcome: "reviewed-not-validation", evidence: ["F:root/rules.ts"],
    artifact: { path: relative, hash: hash(fs.readFileSync(artifact)) } }])[0]!;
  const draft = parseExperienceDraft({ title: `数量经验${letter}`, problem: "数量约束", solution: "检查源码最低数量。",
    conditions: ["审查任务"], contraindications: ["非相关业务不使用"], repositories: ["root"], sourceEvents: [event.id],
    evidence: ["F:root/rules.ts"], lifecycle: "active", scenarioRule: rule });
  return { ...draft, id: letter.repeat(24), revision: 1, decision: "accepted", origin: "human", rationale: "人工來源",
    createdAt: "2026-11-03T00:00:00.000Z", project: projectIdentity(cfg), ...bindExperience(draft, index, cfg) };
}

/** 最小合法固定计划，测试直接检验编译器防线；审批与字节基线由应用服务另测。 */
function plan(kind: MaintenancePlan["kind"], action: MaintenancePlan["action"], sources: (KnowledgeRevision | ExperienceRevision)[],
  draft: object, relationChange?: MaintenancePlan["relationChange"]): MaintenancePlan {
  const references = sources.map((entry) => `${kind === "knowledge" ? "K" : "X"}:${entry.id}:${entry.revision}`);
  return { kind, action, sources: sources.map((entry, i) => ({ reference: references[i]!, contentHash: hash(JSON.stringify(entry)),
    current: true, record: copy(entry) as unknown as Record<string, unknown> })),
    baseline: { ledgerHash: "a".repeat(64), ledgerVersion: 2, indexHash: "b".repeat(64), dependencies: [] },
    survivorId: action === "exact-duplicate" ? sources[0]!.id : null, proposedDraft: copy(draft) as Record<string, unknown>,
    proposedDependencies: [], scope: ["root"], rationale: "人工完整审核该动作", validationErrors: [],
    impact: { retained: [references[0]!], retired: action === "exact-duplicate" ? references.slice(1) : [], potentiallyReselected: [], relations: [] },
    ...(relationChange ? { relationChange } : {}) };
}

/** 每次测试稳定绑定一份完整计划，不能绕过编译器的 operationId 与 planHash 校验。 */
function compile(cfg: ProjectConfig, index: ProjectIndex, value: MaintenancePlan, ledger: MaintenanceLedger) {
  return compileMaintenanceLedger(index, cfg, value, ledger, { operationId: "c".repeat(32), proposalRef: `M:${"d".repeat(32)}:1`,
    planHash: maintenancePlanHash(value), approvalHash: "e".repeat(64) }, "2026-11-04T00:00:00.000Z");
}

test("compiler: K精确合并保留ID、完整来源证据、旧历史与回执且不提交文件", async () => fixture((cfg, index) => {
  const a = knowledge(index), b = knowledge(index, "b", { evidence: ["F:root/extra.ts"], anchors: bindEvidence(index, ["F:root/extra.ts"]) });
  const ledger: KnowledgeLedger = { version: 2, revisions: [a, b], appliedOperations: [] }, before = copy(ledger);
  const draft = { ...parseKnowledgeDraft(a), title: "完整保留的数量定义", evidence: [...a.evidence, ...b.evidence], supersedes: [b.id], conflicts: [] };
  const result = compile(cfg, index, plan("knowledge", "exact-duplicate", [a, b], draft), ledger);
  const output = result.ledger as KnowledgeLedger;
  assert.equal(output.revisions.length, 3); assert.equal(output.revisions[2]!.id, a.id); assert.equal(output.revisions[2]!.decision, "accepted");
  assert.deepEqual(output.revisions[2]!.derivedFrom, [`K:${a.id}:1`, `K:${b.id}:1`]);
  assert.deepEqual(output.revisions[2]!.supersedes, [b.id]); assert.deepEqual(result.operation.outputRevisions, [`K:${a.id}:2`]);
  assert.deepEqual(output.appliedOperations, [result.operation]); assert.deepEqual(output.revisions.slice(0, 2), before.revisions);
  assert.deepEqual(ledger, before); assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/domain.json")), false);
}));

test("compiler: X合并保留所有真实事件与反例，被吸收条目仅新增archived修订", async () => fixture((cfg, index) => {
  const a = experience(cfg, index), b = experience(cfg, index, "b"), ledger: ExperienceLedger = { version: 2, revisions: [a, b], appliedOperations: [] };
  const events = fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json"));
  const draft = { ...parseExperienceDraft(a), sourceEvents: [...a.sourceEvents, ...b.sourceEvents] };
  const result = compile(cfg, index, plan("experience", "exact-duplicate", [a, b], draft), ledger), output = result.ledger as ExperienceLedger;
  assert.equal(output.revisions.length, 4); assert.deepEqual(output.revisions[2]!.sourceEvents, draft.sourceEvents);
  assert.deepEqual(output.revisions[2]!.contraindications, a.contraindications);
  assert.equal(output.revisions[3]!.id, b.id); assert.equal(output.revisions[3]!.lifecycle, "archived");
  assert.equal(output.revisions[3]!.decision, b.decision); assert.deepEqual(output.revisions[3]!.anchors, b.anchors);
  assert.deepEqual(result.operation.outputRevisions, [`X:${a.id}:2`, `X:${b.id}:2`]);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json")), events);
}));

test("compiler: 归档candidate/rejected/stale保留决定、原始空白正文、规则、关系与锚点", async () => fixture((cfg, index) => {
  for (const decision of ["candidate", "rejected", "accepted"] as const) {
    const a = knowledge(index, "a", { decision, statement: "  原始正文与空白\n", anchors: [{ evidence: "F:root/rules.ts", fingerprint: "f".repeat(64) }] });
    const ledger: KnowledgeLedger = { version: 2, revisions: [a], appliedOperations: [] };
    const draft = { ...parseKnowledgeDraft(a), statement: a.statement, lifecycle: "archived" };
    const output = compile(cfg, index, plan("knowledge", "archive", [a], draft), ledger).ledger as KnowledgeLedger;
    const next = output.revisions[1]!;
    assert.equal(next.decision, decision); assert.equal(next.statement, a.statement); assert.equal(next.lifecycle, "archived");
    assert.deepEqual(next.anchors, a.anchors); assert.deepEqual(next.scenarioRule, a.scenarioRule);
  }
}));

test("compiler: 恢复candidate/rejected不接受正文，失效accepted必须先revalidate", async () => fixture((cfg, index) => {
  for (const decision of ["candidate", "rejected", "accepted"] as const) {
    const a = knowledge(index, "a", { decision, lifecycle: "archived", anchors: [{ evidence: "F:root/rules.ts", fingerprint: "f".repeat(64) }] });
    const value = plan("knowledge", "restore", [a], { ...parseKnowledgeDraft(a), lifecycle: "active" });
    const ledger: KnowledgeLedger = { version: 2, revisions: [a], appliedOperations: [] };
    if (decision === "accepted") assert.throws(() => compile(cfg, index, value, ledger), /失效.*先重新核验/);
    else assert.equal((compile(cfg, index, value, ledger).ledger as KnowledgeLedger).revisions[1]!.decision, decision);
  }
}));

test("compiler: stale archived revalidate只接受完整新内容并保留归档，后续才能restore", async () => fixture((cfg, index) => {
  const a = knowledge(index, "a", { lifecycle: "archived", anchors: [{ evidence: "F:root/rules.ts", fingerprint: "f".repeat(64) }] });
  const ledger: KnowledgeLedger = { version: 2, revisions: [a], appliedOperations: [] };
  const output = compile(cfg, index, plan("knowledge", "revalidate", [a], parseKnowledgeDraft(a)), ledger).ledger as KnowledgeLedger;
  assert.equal(output.revisions[1]!.lifecycle, "archived"); assert.deepEqual(output.revisions[1]!.anchors, bindEvidence(index, a.evidence));
}));

test("compiler: 关系变更只修改明确关系，candidate不顺带接受，正文依据不得改写", async () => fixture((cfg, index) => {
  const a = knowledge(index, "a", { decision: "candidate" }), b = knowledge(index, "b"), ledger: KnowledgeLedger = { version: 2, revisions: [a, b], appliedOperations: [] };
  const draft = { ...parseKnowledgeDraft(a), supersedes: [b.id] }, value = plan("knowledge", "supersede", [a, b], draft, { relation: "supersedes", targetId: b.id, enabled: true });
  const next = (compile(cfg, index, value, ledger).ledger as KnowledgeLedger).revisions[2]!;
  assert.equal(next.decision, "candidate"); assert.equal(next.statement, a.statement); assert.deepEqual(next.anchors, a.anchors);
  assert.deepEqual(next.supersedes, [b.id]);
  const tampered = copy(value); tampered.proposedDraft!.statement = "未经内容审核的修改";
  assert.throws(() => compile(cfg, index, tampered, ledger), /不能改变原正文/);
}));

test("compiler: 撤销关系保留原正文决定，替代环与跨知识类型被拒绝", async () => fixture((cfg, index) => {
  const b = knowledge(index, "b"), a = knowledge(index, "a", { supersedes: [b.id] });
  const ledger: KnowledgeLedger = { version: 2, revisions: [a, b], appliedOperations: [] };
  const value = plan("knowledge", "remove-relation", [a, b], { ...parseKnowledgeDraft(a), supersedes: [] }, { relation: "supersedes", targetId: b.id, enabled: false });
  assert.deepEqual((compile(cfg, index, value, ledger).ledger as KnowledgeLedger).revisions[2]!.supersedes, []);
  const reverse = plan("knowledge", "supersede", [b, a], { ...parseKnowledgeDraft(b), supersedes: [a.id] }, { relation: "supersedes", targetId: a.id, enabled: true });
  assert.throws(() => compile(cfg, index, reverse, ledger), /循环/);
  const other = { ...b, kind: "concept" as const };
  const cross = plan("knowledge", "conflict", [a, other], { ...parseKnowledgeDraft(a), conflicts: [b.id] }, { relation: "conflicts", targetId: b.id, enabled: true });
  assert.throws(() => compile(cfg, index, cross, { version: 2, revisions: [a, other], appliedOperations: [] }), /同知识类型/);
}));

test("compiler: 精确重复不得遗漏证据、内部关系、放宽规则或以大小写差异冒充等价", async () => fixture((cfg, index) => {
  const a = knowledge(index), b = knowledge(index, "b", { evidence: ["F:root/extra.ts"], anchors: bindEvidence(index, ["F:root/extra.ts"]) });
  const ledger: KnowledgeLedger = { version: 2, revisions: [a, b], appliedOperations: [] };
  const draft = { ...parseKnowledgeDraft(a), supersedes: [b.id], conflicts: [] };
  assert.throws(() => compile(cfg, index, plan("knowledge", "exact-duplicate", [a, b], draft), ledger), /所有来源证据/);
  const full = { ...draft, evidence: [...a.evidence, ...b.evidence] };
  const weakened = { ...full, scenarioRule: { ...rule, forbidsAny: [] } };
  assert.throws(() => compile(cfg, index, plan("knowledge", "exact-duplicate", [a, b], weakened), ledger), /不能放宽/);
  const related = { ...b, conflicts: [a.id] };
  assert.throws(() => compile(cfg, index, plan("knowledge", "exact-duplicate", [a, related], full), { version: 2, revisions: [a, related], appliedOperations: [] }), /内部关系/);
  const changed = { ...b, statement: "最低数量为1。EXAMPLE" };
  assert.throws(() => compile(cfg, index, plan("knowledge", "exact-duplicate", [a, changed], full), { version: 2, revisions: [a, changed], appliedOperations: [] }), /不能证明精确重复/);
}));

test("compiler: 错误operation绑定、v1与源变更拒绝且输入账本不变", async () => fixture((cfg, index) => {
  const a = knowledge(index), ledger: KnowledgeLedger = { version: 2, revisions: [a], appliedOperations: [] };
  const value = plan("knowledge", "archive", [a], { ...parseKnowledgeDraft(a), lifecycle: "archived" }), before = copy(ledger);
  assert.throws(() => compileMaintenanceLedger(index, cfg, value, ledger, { operationId: "wrong", proposalRef: `M:${"d".repeat(32)}:1`,
    planHash: maintenancePlanHash(value), approvalHash: "e".repeat(64) }, "2026-11-04T00:00:00.000Z"), /操作ID/);
  const sourceChanged = { ...a, statement: "实际最新内容" };
  assert.throws(() => compile(cfg, index, value, { version: 2, revisions: [sourceChanged], appliedOperations: [] }), /最新完整修订/);
  assert.deepEqual(ledger, before);
  const legacy = copy(a); delete legacy.lifecycle; delete legacy.scenarioRule;
  assert.throws(() => compile(cfg, index, value, { version: 1, revisions: [legacy] }), /显式迁移/);
}));

test("compiler: 跨仓库关系与scope-only冒充条件结构化不能进入事务候选", async () => fixture((cfg, index) => {
  const a = knowledge(index), b = knowledge(index, "b", { evidence: ["F:other/rules.ts"], anchors: [{ evidence: "F:other/rules.ts", fingerprint: "f".repeat(64) }] });
  const cross = plan("knowledge", "conflict", [a, b], { ...parseKnowledgeDraft(a), conflicts: [b.id] }, { relation: "conflicts", targetId: b.id, enabled: true });
  assert.throws(() => compile(cfg, index, cross, { version: 2, revisions: [a, b], appliedOperations: [] }), /同仓库范围/);
  const legacy = copy(a); delete legacy.scenarioRule;
  const scopeOnly = { version: 1 as const, mode: "scope-only" as const, requiresAll: [], forbidsAny: [], prefersAll: [] };
  const structure = plan("knowledge", "structure-conditions", [legacy], { ...parseKnowledgeDraft(legacy), scenarioRule: scopeOnly });
  assert.throws(() => compile(cfg, index, structure, { version: 2, revisions: [legacy], appliedOperations: [] }), /完整 conditions/);
}));

test("compiler: 新旧操作回执保留；修订容量超限在事务候选验证阶段失败", async () => fixture((cfg, index) => {
  const first = knowledge(index), second = { ...copy(first), revision: 2, operationId: "a".repeat(32) };
  const prior = { operationId: "a".repeat(32), proposalRef: `M:${"b".repeat(32)}:1`, planHash: "d".repeat(64), approvalHash: "e".repeat(64), outputRevisions: [`K:${first.id}:2`] };
  const ledger: KnowledgeLedger = { version: 2, revisions: [first, second], appliedOperations: [prior] };
  const value = plan("knowledge", "archive", [second], { ...parseKnowledgeDraft(second), lifecycle: "archived" });
  const next = compile(cfg, index, value, ledger).ledger as KnowledgeLedger;
  assert.deepEqual(next.appliedOperations![0], prior); assert.equal(next.appliedOperations!.length, 2);
  assert.equal(next.revisions[2]!.operationId, "c".repeat(32)); assert.deepEqual(next.revisions[2]!.derivedFrom, [`K:${first.id}:2`]);
  const tooMany = { version: 2 as const, revisions: Array.from({ length: 10000 }, (_, i) => ({ ...copy(first), revision: i + 1 })), appliedOperations: [] };
  const end = tooMany.revisions.at(-1)!;
  assert.throws(() => compile(cfg, index, plan("knowledge", "archive", [end], { ...parseKnowledgeDraft(end), lifecycle: "archived" }), tooMany), /容量|8 MB/);
}));
