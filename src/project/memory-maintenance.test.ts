/** C 阶段服务边界测试：使用真实索引和本地账本，证明提案、人审及失效检查不改写权威记忆。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Git } from "../git";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, domainFingerprint, knowledgeId, parseKnowledgeDraft, saveKnowledgeLedger,
  type KnowledgeDraft, type KnowledgeRevision } from "./domain-store";
import { bindExperience, experienceId, parseExperienceDraft, saveExperiences,
  type ExperienceDraft, type ExperienceRevision } from "./experience-store";
import { appendEvents, loadEvents, type EngineeringEvent } from "./events";
import { projectIdentity } from "./identity";
import { inspectMaintenanceProposal, listMemoryMaintenance, planMemoryMaintenance, reviewMemoryMaintenance,
  validateMaintenancePlan } from "./memory-maintenance";
import { loadMaintenanceProposal, maintenancePlanHash } from "./maintenance-store";
import { parseScenarioRule } from "./scenario-rules";
import { hash } from "./paths";
import type { MaintenanceProposalView, ProjectConfig, ProjectIndex, ScenarioRule } from "./types";

/** 固定规则与边界反例：条件 ID 改名不改变语义，移除禁用条件则会改变语义。 */
function rule(id = "develop"): ScenarioRule {
  return parseScenarioRule({ version: 1, mode: "conditions",
    requiresAll: [{ id, field: "task.kind", operator: "eq", value: "develop" }],
    forbidsAny: [{ id: "exclude", field: "task.intent", operator: "eq", value: "unrelated" }], prefersAll: [] });
}

/**
 * 创建独立源码与输出，按测试需要建立两个无提交的真实 Git 仓库。
 * @param action 在已创建源码目录中执行的测试动作。
 * @param multiple 是否需要两个不同仓库范围。
 * @returns 断言及安全清理完成，不访问项目实际账本。
 */
async function fixture(action: (cfg: ProjectConfig, directory: string) => Promise<void>, multiple = false): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-maintenance-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    const cfg = parseProjectConfig({ root, output: path.join(directory, "out"),
      memoryGovernance: { maintenance: { enabled: true } } });
    for (const name of multiple ? ["a", "b"] : [""]) {
      const target = path.join(root, name); fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "rules.ts"), "export const minimum = 1;\n");
      fs.writeFileSync(path.join(target, "extra.ts"), "export const extra = 1;\n");
      if (multiple) await new Git(cfg.gitExe, 30000).raw(target, ["init", "--quiet"]);
    }
    await action(cfg, directory);
  } finally {
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith("memory-maintenance-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 最小完整知识草稿；标题独立形成来源 ID，不能以标题差异阻止同正文重复检测。 */
function knowledge(title: string, overrides: Partial<KnowledgeDraft> = {}): KnowledgeDraft {
  return parseKnowledgeDraft({ kind: "rule", title, statement: "最低数量为1。", evidence: ["F:root/rules.ts"],
    uncertainties: [], lifecycle: "active", scenarioRule: rule(), ...overrides });
}

/**
 * 仅在测试准备时写入已审核的真实账本，随后服务测试以原字节作为不可变基线。
 * @param cfg 临时项目配置。
 * @param index 真实建立的当前索引。
 * @param drafts 已解析知识草稿。
 * @param version v1 夹具不带 v2 字段，v2 使用显式 lifecycle。
 * @returns 保存的完整来源修订，锚点由现有 bindEvidence 产生。
 */
function seedKnowledge(cfg: ProjectConfig, index: ProjectIndex, drafts: KnowledgeDraft[], version: 1 | 2 = 2): KnowledgeRevision[] {
  const revisions = drafts.map((draft) => ({ ...draft, id: knowledgeId(draft), revision: 1, decision: "accepted" as const,
    origin: "human" as const, rationale: "测试准备时人工核对", createdAt: "2026-11-03T00:00:00.000Z",
    anchors: bindEvidence(index, draft.evidence) }));
  saveKnowledgeLedger(cfg, { version, revisions, ...(version === 2 ? { appliedOperations: [] } : {}) });
  return revisions;
}

/** 创建真实产物与对应真实事件，仅用于夹具，不由整理服务制造验证记录。 */
function event(cfg: ProjectConfig, name: string): EngineeringEvent {
  const relative = `reports/${name}.txt`, target = path.join(cfg.output, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, `checked ${name}\n`);
  return appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: relative,
    occurredAt: "2026-11-03T00:00:00.000Z", summary: `本地审核 ${name}`, outcome: "reviewed-not-validation",
    evidence: ["F:root/rules.ts"], artifact: { path: relative, hash: hash(fs.readFileSync(target)) } }])[0]!;
}

/** 最小完整经验草稿，保留文字条件与反例作为结构化审核的依据。 */
function experience(title: string, source: EngineeringEvent, overrides: Partial<ExperienceDraft> = {}): ExperienceDraft {
  return parseExperienceDraft({ title, problem: "最低数量的处理", conditions: ["执行 develop 任务"],
    solution: "先核对源码再调整最低数量。", contraindications: ["无关业务意图不使用"], repositories: ["root"],
    sourceEvents: [source.id], evidence: ["F:root/rules.ts"], lifecycle: "active", scenarioRule: rule(), ...overrides });
}

/** 测试准备时以真实源码、事件和产物绑定经验；服务本身不能调用此保存函数。 */
function seedExperiences(cfg: ProjectConfig, index: ProjectIndex, drafts: ExperienceDraft[]): ExperienceRevision[] {
  const revisions = drafts.map((draft) => ({ ...draft, id: experienceId(draft), revision: 1, project: projectIdentity(cfg),
    decision: "accepted" as const, origin: "human" as const, rationale: "测试准备时人工核对",
    createdAt: "2026-11-03T00:00:00.000Z", ...bindExperience(draft, index, cfg) }));
  saveExperiences(cfg, { version: 2, revisions, appliedOperations: [] });
  return revisions;
}

/** 权威数据与索引原字节快照，提案文件不参与 domainFingerprint。 */
function authority(cfg: ProjectConfig): { files: (string | null)[]; fingerprint: string } {
  return { files: ["knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json",
    "knowledge/project-identity.json", "index.json"].map((relative) => {
    const target = path.join(cfg.output, relative); return fs.existsSync(target) ? fs.readFileSync(target).toString("base64") : null;
  }), fingerprint: domainFingerprint(cfg) };
}

/** 审核必须使用操作者当前看到的完整修订和全文摘要。 */
function input(view: MaintenanceProposalView, decision: "accept" | "reject" | "revise", draft?: unknown, survivorId?: string) {
  return { id: view.proposal.id, revision: view.latest.revision, planHash: view.latest.planHash,
    decision, note: "人工核对完整差异", ...(draft === undefined ? {} : { draft }), ...(survivorId === undefined ? {} : { survivorId }) };
}

/** 独立提案的原文件字节，拒绝输入时不能产生隐含计划修订。 */
function proposalBytes(cfg: ProjectConfig, view: MaintenanceProposalView): Buffer {
  return fs.readFileSync(path.join(cfg.output, "knowledge/maintenance/proposals", `${view.proposal.id}.json`));
}

test("maintenance: K/X 提案、改保留 ID、修订、批准及驳回均保持权威字节和有效域不变", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), source = event(cfg, "source");
  const records = seedKnowledge(cfg, index, [knowledge("最低数量"), knowledge("重复数量", { scenarioRule: rule("renamed") })]);
  seedExperiences(cfg, index, [experience("数量经验", source), experience("重复经验", source)]);
  const before = authority(cfg);
  const result = await planMemoryMaintenance(index, cfg, { kind: "knowledge" });
  assert.equal(result.scanned, 2); assert.equal(result.pairs, 1); assert.equal(result.proposals.length, 1);
  let view = result.proposals[0]!;
  assert.equal(view.latest.plan.action, "exact-duplicate"); assert.equal(view.state, "pending_review");
  assert.equal(view.latest.plan.sources.length, 2); assert.ok(view.latest.plan.proposedDraft);
  assert.equal(view.latest.planHash, maintenancePlanHash(view.latest.plan));
  assert.deepEqual(authority(cfg), before);
  const revised = { ...view.latest.plan.proposedDraft, title: "人工整合数量", supersedes: [records[0]!.id] };
  view = await reviewMemoryMaintenance(index, cfg, input(view, "revise", revised, records[1]!.id));
  assert.equal(view.latest.revision, 2); assert.equal(view.latest.plan.survivorId, records[1]!.id);
  assert.deepEqual(view.latest.plan.baseline, result.proposals[0]!.latest.plan.baseline);
  view = await reviewMemoryMaintenance(index, cfg, input(view, "accept"));
  assert.equal(view.state, "approved"); assert.equal(view.proposal.reviews.length, 1);
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(view, "accept"))).state, "approved");
  const approvedHash = view.latest.planHash;
  view = await reviewMemoryMaintenance(index, cfg, input(view, "revise", { ...view.latest.plan.proposedDraft, statement: "人工补充完整定义。" }));
  assert.equal(view.state, "pending_review"); assert.equal(view.latest.revision, 3);
  assert.equal(view.proposal.reviews[0]!.planHash, approvedHash);
  assert.equal(view.proposal.reviews[0]!.revision, 2);
  assert.deepEqual(authority(cfg), before);
  const x = (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!;
  assert.equal(x.latest.plan.action, "exact-duplicate");
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(x, "reject"))).state, "rejected");
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance: 同正文仍不能跨知识种类、历史定位、范围或硬规则合并", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const a = { evidence: ["F:a/rules.ts"] };
  const records = seedKnowledge(cfg, index, [knowledge("同正文一", a), knowledge("同正文二", { ...a, scenarioRule: rule("renamed") }),
    knowledge("不同类型", { ...a, kind: "contract" }), knowledge("不同历史定位", { ...a, applicability: "historical" }),
    knowledge("不同仓库", { evidence: ["F:b/rules.ts"] }),
    knowledge("更宽规则", { ...a, scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) }),
    knowledge("不同禁用条件", { ...a, scenarioRule: parseScenarioRule({ version: 1, mode: "conditions",
      requiresAll: [{ id: "develop", field: "task.kind", operator: "eq", value: "develop" }], forbidsAny: [], prefersAll: [] }) }),
    knowledge("不同内部空白", { ...a, statement: "最低数量 为1。" }), knowledge("前导缩进不同", a)]);
  // 完整账本保留原始正文；纯解析器的规范化草稿不能反向改写来源历史。
  records.at(-1)!.statement = " 最低数量为1。";
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const result = await planMemoryMaintenance(index, cfg, { kind: "knowledge" });
  assert.equal(result.proposals.length, 1); assert.equal(result.proposals[0]!.latest.plan.sources.length, 2);
  assert.deepEqual(result.proposals[0]!.latest.plan.scope, ["a"]);
  const filtered = await planMemoryMaintenance(index, cfg, { kind: "knowledge", scope: "b" });
  assert.equal(filtered.scanned, 1); assert.deepEqual(filtered.proposals, []);
  await assert.rejects(planMemoryMaintenance(index, cfg, { kind: "knowledge", scope: "../a" }), /scope/);
}, true));

test("maintenance: 失效来源优先重新验证，完整新草稿固定新依据且不重绑旧锚点", async () => fixture(async (cfg) => {
  let index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("已失效数量")]);
  fs.writeFileSync(path.join(cfg.root, "rules.ts"), "export const minimum = 2;\n");
  index = await buildProjectIndex(cfg);
  const before = authority(cfg);
  const first = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  assert.equal(first.latest.plan.action, "revalidate"); assert.equal(first.latest.plan.sources[0]!.current, false);
  assert.equal(first.latest.plan.proposedDraft, null); assert.deepEqual(first.latest.plan.proposedDependencies, []);
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(first, "accept")), /revise|阻断/);
  let view = await reviewMemoryMaintenance(index, cfg, input(first, "revise", knowledge("已失效数量", { statement: "最低数量为2。" })));
  assert.deepEqual(view.latest.plan.baseline, first.latest.plan.baseline);
  assert.deepEqual(view.latest.plan.sources[0]!.record.anchors, records[0]!.anchors);
  assert.equal(view.latest.plan.proposedDependencies[0]!.available, true);
  assert.notEqual(view.latest.plan.proposedDependencies[0]!.hash, records[0]!.anchors[0]!.fingerprint);
  view = await reviewMemoryMaintenance(index, cfg, input(view, "accept"));
  assert.equal(view.state, "approved"); assert.deepEqual(authority(cfg), before);
}));

test("maintenance: legacy 当前条目必须人工给完整 conditions，候选和归档不进入整理", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const { scenarioRule: _omitted, ...legacy } = knowledge("旧文字知识");
  const records = seedKnowledge(cfg, index, [legacy, knowledge("已归档", { lifecycle: "archived" }), knowledge("尚未接受")]);
  records[2]!.decision = "candidate";
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const before = authority(cfg);
  const view = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  assert.equal(view.latest.plan.action, "structure-conditions"); assert.equal(view.latest.plan.sources.length, 1);
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(view, "revise", legacy)), /conditions/);
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(view, "revise", { ...legacy, scenarioRule: { version: 1, mode: "scope-only" } })), /conditions/);
  const revised = await reviewMemoryMaintenance(index, cfg, input(view, "revise", { ...legacy, scenarioRule: rule() }));
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(revised, "accept"))).state, "approved");
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance: v1 提案不能偷偷迁移，人工草稿仍留迁移阻断", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const { scenarioRule: _omitted, lifecycle: _lifecycle, ...legacy } = knowledge("v1文字知识");
  seedKnowledge(cfg, index, [legacy], 1);
  const before = authority(cfg), view = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  const revised = await reviewMemoryMaintenance(index, cfg, input(view, "revise", { ...legacy, scenarioRule: rule() }));
  assert.ok(revised.latest.plan.validationErrors.some((message) => /迁移/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(revised, "accept")), /阻断/);
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance: 精确摘要、正文系统字段、范围、历史定位和已审核规则的放宽均拒绝且不写", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  seedKnowledge(cfg, index, [knowledge("相同正文一"), knowledge("相同正文二")]);
  const before = authority(cfg), view = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  const bytes = proposalBytes(cfg, view), draft = view.latest.plan.proposedDraft!;
  const invalidInputs = [
    { ...input(view, "accept"), planHash: undefined }, { ...input(view, "accept"), planHash: "a".repeat(64) },
    { ...input(view, "accept"), revision: 2 }, { ...input(view, "accept"), draft },
    ...[{ ...draft, id: "a".repeat(24) }, { ...draft, anchors: [] }, { ...draft, decision: "accepted" },
      { ...draft, project: projectIdentity(cfg) }, { ...draft, operationId: "forged" },
      { ...draft, evidence: ["F:other/rules.ts"] }, { ...draft, kind: "contract" },
      { ...draft, applicability: "historical" }, { ...draft, supersedes: [] },
      { ...draft, scenarioRule: { version: 1, mode: "scope-only" } },
    ].map((raw) => input(view, "revise", raw)),
  ];
  for (const value of invalidInputs) {
    await assert.rejects(reviewMemoryMaintenance(index, cfg, value as Parameters<typeof reviewMemoryMaintenance>[2]));
    assert.deepEqual(proposalBytes(cfg, view), bytes);
  }
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance: 来源之间已有替代/冲突不能因正文相同获得可批准的合并", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("一"), knowledge("二")]);
  records[1]!.conflicts = [records[0]!.id];
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const view = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  assert.ok(view.latest.plan.validationErrors.some((message) => /冲突/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(view, "accept")), /阻断/);
  const revised = await reviewMemoryMaintenance(index, cfg, input(view, "revise", view.latest.plan.proposedDraft));
  assert.ok(revised.latest.plan.validationErrors.some((message) => /冲突/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(revised, "accept")), /阻断/);
}));

test("maintenance: 原始账本空白变化与实时源码变化均使旧批准 obsolete", async () => fixture(async (cfg) => {
  let index = await buildProjectIndex(cfg);
  seedKnowledge(cfg, index, [knowledge("一"), knowledge("二")]);
  const initial = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  let approved = await reviewMemoryMaintenance(index, cfg, input(initial, "accept"));
  const file = path.join(cfg.output, "knowledge/domain.json"), original = fs.readFileSync(file);
  fs.appendFileSync(file, "\n");
  let listed = (await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!;
  assert.equal(listed.state, "obsolete"); assert.ok(listed.freshness.reasons.some((message) => /字节/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(approved, "accept")), /obsolete/);
  fs.writeFileSync(file, original);
  assert.equal((await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!.state, "approved");
  fs.writeFileSync(path.join(cfg.root, "rules.ts"), "export const minimum = 3;\n");
  listed = (await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!;
  assert.equal(listed.state, "obsolete");
  index = await buildProjectIndex(cfg);
  approved = (await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!;
  assert.equal(approved.state, "obsolete"); assert.ok(approved.freshness.reasons.some((message) => /索引/.test(message)));
}));

test("maintenance: 无关事件不使提案过期，实际来源事件或产物变化会使提案 obsolete", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), source = event(cfg, "source");
  seedExperiences(cfg, index, [experience("一", source), experience("二", source)]);
  const initial = (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!;
  event(cfg, "unrelated");
  assert.equal((await listMemoryMaintenance(index, cfg, initial.proposal.id))[0]!.state, "pending_review");
  const approved = await reviewMemoryMaintenance(index, cfg, input(initial, "accept"));
  fs.writeFileSync(path.join(cfg.output, source.artifact!.path), "changed\n");
  assert.equal((await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!.state, "obsolete");
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(approved, "accept")), /obsolete/);
  fs.writeFileSync(path.join(cfg.output, source.artifact!.path), "checked source\n");
  const events = loadEvents(cfg).filter((value) => value.id !== source.id);
  fs.writeFileSync(path.join(cfg.output, "knowledge/engineering-events.json"), JSON.stringify({ version: 1, events }));
  assert.equal((await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!.state, "obsolete");
}));

test("maintenance: 人工修订新增的 E 与产物单独固定，后续变化不能沿用旧批准", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), old = event(cfg, "old"), added = event(cfg, "added");
  seedExperiences(cfg, index, [experience("一", old), experience("二", old)]);
  const first = (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!;
  const before = authority(cfg);
  const revised = await reviewMemoryMaintenance(index, cfg, input(first, "revise", {
    ...first.latest.plan.proposedDraft, sourceEvents: [old.id, added.id], evidence: ["F:root/rules.ts", "F:root/extra.ts"],
  }));
  assert.deepEqual(revised.latest.plan.baseline, first.latest.plan.baseline);
  assert.equal(revised.latest.plan.baseline.dependencies.some((value) => value.reference === added.id), false);
  assert.equal(revised.latest.plan.proposedDependencies.some((value) => value.reference === added.id), true);
  assert.equal(revised.latest.plan.proposedDependencies.some((value) => value.reference === "F:root/extra.ts"), true);
  const approved = await reviewMemoryMaintenance(index, cfg, input(revised, "accept"));
  assert.deepEqual(authority(cfg), before);
  fs.writeFileSync(path.join(cfg.output, added.artifact!.path), "modified new evidence\n");
  const listed = (await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!;
  assert.equal(listed.state, "obsolete");
  assert.ok(listed.freshness.reasons.some((message) => /新证据/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(approved, "accept")), /obsolete/);
}));

test("maintenance: X 草稿必须保留原文字条件与反例，不能借结构化移除边界", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), source = event(cfg, "source");
  seedExperiences(cfg, index, [experience("一", source), experience("二", source)]);
  const view = (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!;
  const bytes = proposalBytes(cfg, view);
  for (const draft of [{ ...view.latest.plan.proposedDraft, conditions: ["任意任务"] },
    { ...view.latest.plan.proposedDraft, contraindications: [] }, { ...view.latest.plan.proposedDraft, supersedes: ["a".repeat(24)] }]) {
    await assert.rejects(reviewMemoryMaintenance(index, cfg, input(view, "revise", draft)), /边界|字段/);
    assert.deepEqual(proposalBytes(cfg, view), bytes);
  }
}));

test("maintenance: maxEntries/maxPairs/maxProposals 超限均先于首次提案写入", async () => {
  for (const budget of ["maxEntries", "maxPairs", "maxProposals"] as const) await fixture(async (cfg) => {
    const index = await buildProjectIndex(cfg);
    const drafts = budget === "maxProposals" ? ["一", "二"].map((title) => {
      const { scenarioRule: _omitted, ...legacy } = knowledge(title); return legacy;
    }) : ["一", "二", "三"].map((title) => knowledge(title));
    seedKnowledge(cfg, index, drafts);
    const before = authority(cfg);
    const limited = parseProjectConfig({ ...cfg, memoryGovernance: { maintenance: { enabled: true, [budget]: 1 } } });
    await assert.rejects(planMemoryMaintenance(index, limited, { kind: "knowledge" }), new RegExp(budget));
    assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
    assert.deepEqual(authority(cfg), before);
  });
});

test("maintenance: 单文件容量失败在完整批次保存前发现，原账本容量先检查后读取", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const uncertainties = Array.from({ length: 100 }, (_unused, i) => `${i}:${"不确定".repeat(500)}`);
  seedKnowledge(cfg, index, [knowledge("一", { uncertainties }), knowledge("二", { uncertainties })]);
  const before = authority(cfg);
  await assert.rejects(planMemoryMaintenance(index, cfg, { kind: "knowledge" }), /容量/);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
  assert.deepEqual(authority(cfg), before);
  fs.writeFileSync(path.join(cfg.output, "knowledge/domain.json"), Buffer.alloc(8000001, 32));
  await assert.rejects(planMemoryMaintenance(index, cfg, { kind: "knowledge" }), /8MB/);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
}));

test("maintenance: 关闭后允许列表但禁止计划与审核，损坏提案不得自动覆盖", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  seedKnowledge(cfg, index, [knowledge("一"), knowledge("二")]);
  const view = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  const disabled = parseProjectConfig({ ...cfg, memoryGovernance: { maintenance: { enabled: false } } });
  assert.equal((await listMemoryMaintenance(index, disabled))[0]!.state, "pending_review");
  const bytes = proposalBytes(cfg, view);
  await assert.rejects(planMemoryMaintenance(index, disabled, { kind: "knowledge" }), /启用/);
  await assert.rejects(reviewMemoryMaintenance(index, disabled, input(view, "accept")), /启用/);
  assert.deepEqual(proposalBytes(cfg, view), bytes);
  const file = path.join(cfg.output, "knowledge/maintenance/proposals", `${view.proposal.id}.json`);
  fs.writeFileSync(file, "{broken");
  await assert.rejects(listMemoryMaintenance(index, cfg));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(view, "accept")));
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  assert.throws(() => loadMaintenanceProposal(cfg, view.proposal.id));
}));

test("maintenance: 链接输出在创建项目锁前拒绝", async () => fixture(async (cfg, directory) => {
  const index = await buildProjectIndex(cfg), alias = path.join(directory, "linked-out");
  fs.symlinkSync(cfg.output, alias, process.platform === "win32" ? "junction" : "dir");
  try {
    await assert.rejects(planMemoryMaintenance(index, { ...cfg, output: alias }, { kind: "knowledge" }), /链接|联接/);
    assert.equal(fs.existsSync(path.join(cfg.output, ".project.lock")), false);
    assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
  } finally { fs.unlinkSync(alias); }
}));

test("maintenance D: 显式旧action只过滤真实检测结果，id不制造提案", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("一"), knowledge("二"), knowledge("三", { statement: "其他正文" })]);
  assert.equal((await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "exact-duplicate", id: records[0]!.id })).proposals.length, 1);
  assert.deepEqual((await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "exact-duplicate", id: records[2]!.id })).proposals, []);
  assert.deepEqual((await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "revalidate", id: records[0]!.id })).proposals, []);
  assert.deepEqual((await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "structure-conditions" })).proposals, []);
}));

test("maintenance D: 手工参数白名单和来源要求在任何提案写入前拒绝", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg); const [first, second] = seedKnowledge(cfg, index, [knowledge("一"), knowledge("二")]);
  const before = authority(cfg);
  for (const options of [{ kind: "knowledge", action: "archive" },
    { kind: "knowledge", id: first!.id }, { kind: "knowledge", action: "restore", id: first!.id, targetId: second!.id },
    { kind: "knowledge", action: "revalidate", targetId: second!.id },
    { kind: "knowledge", action: "supersede", id: first!.id },
    { kind: "knowledge", action: "conflict", id: first!.id, targetId: first!.id },
    { kind: "knowledge", action: "remove-relation", id: first!.id, targetId: second!.id },
    { kind: "knowledge", action: "supersede", id: first!.id, targetId: second!.id, relation: "supersedes" },
    { kind: "experience", action: "conflict", id: first!.id, targetId: second!.id },
    { kind: "knowledge", action: "unknown", id: first!.id }]) {
    await assert.rejects(planMemoryMaintenance(index, cfg, options as Parameters<typeof planMemoryMaintenance>[2]));
  }
  assert.deepEqual(authority(cfg), before);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
}));

test("maintenance D: archive允许stale/candidate/rejected且保持完整决定、原文和失效锚点", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("一"), knowledge("二"), knowledge("三")]);
  records[0]!.anchors[0]!.fingerprint = "0".repeat(64); records[0]!.statement = " 最低数量为1。 ";
  records[1]!.decision = "candidate"; records[2]!.decision = "rejected";
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const before = authority(cfg);
  for (const record of records) {
    const planned = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "archive", id: record.id })).proposals[0]!;
    assert.equal(planned.latest.plan.proposedDraft!.lifecycle, "archived");
    assert.equal(planned.latest.plan.proposedDraft!.statement, record.statement);
    assert.equal(planned.latest.plan.sources[0]!.record.decision, record.decision);
    assert.deepEqual(planned.latest.plan.sources[0]!.record.anchors, record.anchors);
    assert.deepEqual(planned.latest.plan.impact.retired, [`K:${record.id}:1`]);
    assert.equal((await reviewMemoryMaintenance(index, cfg, input(planned, "accept"))).state, "approved");
    const changed = { ...planned.latest.plan.proposedDraft, statement: "顺带改变正文" };
    await assert.rejects(reviewMemoryMaintenance(index, cfg, input(planned, "revise", changed)), /仅|只能修改|保留/);
  }
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance D: accepted restore拒绝stale；候选和驳回恢复保持原决定", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("stale", { lifecycle: "archived" }),
    knowledge("candidate", { lifecycle: "archived" }), knowledge("rejected", { lifecycle: "archived" }), knowledge("current", { lifecycle: "archived" })]);
  for (const record of records.slice(0, 3)) record.anchors[0]!.fingerprint = "0".repeat(64);
  records[1]!.decision = "candidate"; records[2]!.decision = "rejected";
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const before = authority(cfg);
  for (const [position, record] of records.entries()) {
    const planned = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "restore", id: record.id })).proposals[0]!;
    assert.equal(planned.latest.plan.proposedDraft!.lifecycle, "active");
    if (position === 0) {
      assert.ok(planned.latest.plan.validationErrors.some((message) => /revalidate/.test(message)));
      await assert.rejects(reviewMemoryMaintenance(index, cfg, input(planned, "accept")), /阻断/);
    } else assert.equal((await reviewMemoryMaintenance(index, cfg, input(planned, "accept"))).state, "approved");
    assert.equal(planned.latest.plan.sources[0]!.record.decision, record.decision);
  }
  assert.deepEqual(authority(cfg), before);
}));

test("maintenance D: 显式revalidate可核验已归档stale而不顺带恢复", async () => fixture(async (cfg) => {
  let index = await buildProjectIndex(cfg); const [record] = seedKnowledge(cfg, index, [knowledge("旧数量", { lifecycle: "archived" })]);
  fs.writeFileSync(path.join(cfg.root, "rules.ts"), "export const minimum = 2;\n"); index = await buildProjectIndex(cfg);
  assert.deepEqual((await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals, []);
  const planned = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "revalidate", id: record!.id })).proposals[0]!;
  const draft = knowledge("旧数量", { statement: "最低数量为2。", lifecycle: "archived" });
  const revised = await reviewMemoryMaintenance(index, cfg, input(planned, "revise", draft));
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(revised, "accept"))).state, "approved");
  assert.equal(revised.latest.plan.proposedDraft!.lifecycle, "archived");
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(revised, "revise", { ...draft, lifecycle: "active" })), /生命周期/);
}));

test("maintenance D: K关系预览保持决定和正文，撤销显示可能重入选，循环拒绝", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg); const records = seedKnowledge(cfg, index, [knowledge("一"), knowledge("二")]);
  records[0]!.decision = "candidate";
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const before = authority(cfg);
  const added = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "supersede", id: records[0]!.id, targetId: records[1]!.id })).proposals[0]!;
  assert.deepEqual(added.latest.plan.relationChange, { relation: "supersedes", targetId: records[1]!.id, enabled: true });
  assert.equal(added.latest.plan.sources[0]!.record.decision, "candidate");
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(added, "accept"))).state, "approved");
  validateMaintenancePlan(index, cfg, added.latest.plan);
  assert.deepEqual(authority(cfg), before);
  records[1]!.supersedes = [records[0]!.id]; records[0]!.conflicts = [records[1]!.id];
  saveKnowledgeLedger(cfg, { version: 2, revisions: records, appliedOperations: [] });
  const cyclic = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "supersede", id: records[0]!.id, targetId: records[1]!.id })).proposals[0]!;
  assert.ok(cyclic.latest.plan.validationErrors.some((message) => /循环/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(cyclic, "accept")), /阻断/);
  const removed = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "remove-relation", id: records[0]!.id, targetId: records[1]!.id, relation: "conflicts" })).proposals[0]!;
  assert.equal(removed.latest.plan.relationChange!.enabled, false);
  assert.ok(removed.latest.plan.impact.potentiallyReselected.includes(`K:${records[1]!.id}:1`));
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(removed, "accept"))).state, "approved");
}));

test("maintenance D: 关系禁止跨知识种类、范围和历史定位", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg);
  const records = seedKnowledge(cfg, index, [knowledge("来源", { evidence: ["F:a/rules.ts"] }),
    knowledge("类型", { kind: "contract", evidence: ["F:a/rules.ts"] }), knowledge("仓库", { evidence: ["F:b/rules.ts"] }),
    knowledge("历史", { applicability: "historical", evidence: ["F:a/rules.ts"] })]);
  for (const target of records.slice(1)) await assert.rejects(planMemoryMaintenance(index, cfg,
    { kind: "knowledge", action: "conflict", id: records[0]!.id, targetId: target.id }), /同类|范围|历史/);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/maintenance/proposals")), false);
}, true));

test("maintenance D: applied仅来自精确批准绑定的账本回执，优先于已变化源基线", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg); const records = seedKnowledge(cfg, index, [knowledge("一")]);
  const planned = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "archive", id: records[0]!.id })).proposals[0]!;
  const approved = await reviewMemoryMaintenance(index, cfg, input(planned, "accept"));
  const operationId = "f".repeat(32);
  const output = { ...records[0]!, lifecycle: "archived" as const, revision: 2, operationId };
  const operation = { operationId, proposalRef: `M:${approved.proposal.id}:1`, planHash: approved.latest.planHash,
    approvalHash: approved.proposal.reviews[0]!.approvalHash, outputRevisions: [`K:${output.id}:2`] };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [...records, output], appliedOperations: [operation] });
  const view = inspectMaintenanceProposal(index, cfg, approved.proposal, "实时源码已变化");
  assert.equal(view.state, "applied"); assert.deepEqual(view.appliedOperation, operation);
  assert.equal((await listMemoryMaintenance(index, cfg, approved.proposal.id))[0]!.state, "applied");
  operation.planHash = "0".repeat(64);
  saveKnowledgeLedger(cfg, { version: 2, revisions: [...records, output], appliedOperations: [operation] });
  assert.throws(() => inspectMaintenanceProposal(index, cfg, approved.proposal), /绑定不一致/);
}));

test("maintenance D: 精确合并必须证明原来源等价并保留每份来源有效证据和事件", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), firstEvent = event(cfg, "first"), secondEvent = event(cfg, "second");
  seedKnowledge(cfg, index, [knowledge("一"), knowledge("二", { evidence: ["F:root/extra.ts"] })]);
  seedExperiences(cfg, index, [experience("一", firstEvent), experience("二", secondEvent)]);
  const k = (await planMemoryMaintenance(index, cfg, { kind: "knowledge" })).proposals[0]!;
  const altered = JSON.parse(JSON.stringify(k.latest.plan)) as typeof k.latest.plan;
  altered.sources[1]!.record.statement = "其他规则";
  altered.sources[1]!.contentHash = hash(JSON.stringify(altered.sources[1]!.record));
  assert.throws(() => validateMaintenancePlan(index, cfg, altered), /精确重复来源/);
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(k, "revise", { ...k.latest.plan.proposedDraft, evidence: ["F:root/rules.ts"] })), /所有来源/);
  const x = (await planMemoryMaintenance(index, cfg, { kind: "experience" })).proposals[0]!;
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(x, "revise", { ...x.latest.plan.proposedDraft, sourceEvents: [firstEvent.id] })), /所有来源事件/);
}));

test("maintenance D: v1手工动作保留显式迁移阻断，X归档预览保留事件及反例", async () => fixture(async (cfg) => {
  const index = await buildProjectIndex(cfg), source = event(cfg, "source");
  const { scenarioRule: _rule, lifecycle: _lifecycle, ...legacy } = knowledge("v1");
  const [record] = seedKnowledge(cfg, index, [legacy], 1);
  const v1 = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "archive", id: record!.id })).proposals[0]!;
  assert.ok(v1.latest.plan.validationErrors.some((message) => /迁移/.test(message)));
  await assert.rejects(reviewMemoryMaintenance(index, cfg, input(v1, "accept")), /阻断/);
  const [experienceRecord] = seedExperiences(cfg, index, [experience("经验", source)]);
  const x = (await planMemoryMaintenance(index, cfg, { kind: "experience", action: "archive", id: experienceRecord!.id })).proposals[0]!;
  assert.deepEqual(x.latest.plan.proposedDraft!.sourceEvents, experienceRecord!.sourceEvents);
  assert.deepEqual(x.latest.plan.proposedDraft!.contraindications, experienceRecord!.contraindications);
  assert.equal((await reviewMemoryMaintenance(index, cfg, input(x, "accept"))).state, "approved");
}));
