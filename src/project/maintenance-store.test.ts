import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { hash } from "./paths";
import {
  loadMaintenanceProposal, listMaintenanceProposals, saveMaintenanceProposal, parseMaintenanceProposal,
  maintenancePlanHash, maintenanceApprovalHash,
} from "./maintenance-store";
import type { MaintenanceKind, MaintenancePlan, MaintenanceProposal, MaintenanceReview, ProjectConfig } from "./types";

const nativeFs = require("node:fs") as typeof fs;
const project = "maintenance-store-test";
const zeroHash = "0".repeat(64);
const firstTime = "2026-11-03T00:00:00.000Z";
const reviewTime = "2026-11-03T00:00:01.000Z";
const secondTime = "2026-11-03T00:00:02.000Z";
interface Fixture { base: string; cfg: ProjectConfig }

/** 每个用例使用独立源码/输出目录；不建索引、不调用 Git、模型或外部服务。 */
function fixture(action: (f: Fixture) => void): void {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-maintenance-store-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "rules.ts"), "export const minimum = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: project,
      gitExe: path.join(base, "git-must-not-run.exe") });
    action({ base, cfg });
  } finally {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith("cc-maintenance-store-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const proposalFile = (cfg: ProjectConfig, id: string): string =>
  path.join(cfg.output, "knowledge", "maintenance", "proposals", `${id}.json`);
const copy = <T>(raw: T): T => JSON.parse(JSON.stringify(raw)) as T;

/** 构造被接受的原修订快照；实际修订号 2 验证存储不会要求单份快照必须从 1 开始。 */
function sourceRecord(kind: MaintenanceKind, version: 1 | 2): Record<string, unknown> {
  const common = { title: "最低数量", evidence: ["F:root/rules.ts"], id: "a".repeat(24), revision: 2,
    createdAt: firstTime, decision: "accepted", origin: "human", rationale: "已核对源码",
    anchors: [{ evidence: "F:root/rules.ts", fingerprint: zeroHash }],
    ...(version === 2 ? { lifecycle: "active" } : {}) };
  return kind === "knowledge" ? { ...common, kind: "rule", statement: "最低数量为 1", uncertainties: [] }
    : { ...common, project, problem: "避免漏过校验", conditions: ["原服务"], solution: "复用最低数量校验",
      contraindications: [], repositories: ["root"], sourceEvents: [`E:${"e".repeat(32)}`],
      eventAnchors: [{ id: `E:${"e".repeat(32)}`, fingerprint: zeroHash }] };
}

/** C 提案与原账本完全分离；原始字节/索引摘要只作为固定基线，不在测试中偷偷建库。 */
function proposal(kind: MaintenanceKind = "knowledge", version: 1 | 2 = 1): MaintenanceProposal {
  const record = sourceRecord(kind, version);
  const reference = `${kind === "knowledge" ? "K" : "X"}:${record.id}:${record.revision}`;
  const draft = kind === "knowledge" ? { kind: "rule", title: "最低数量", statement: "最低数量为 1",
    evidence: ["F:root/rules.ts"], uncertainties: [], ...(version === 2 ? { lifecycle: "active" } : {}) }
    : { title: "最低数量", problem: "避免漏过校验", conditions: ["原服务"], solution: "复用最低数量校验",
      contraindications: [], repositories: ["root"], sourceEvents: [`E:${"e".repeat(32)}`], evidence: ["F:root/rules.ts"],
      ...(version === 2 ? { lifecycle: "active" } : {}) };
  const plan: MaintenancePlan = { kind, action: "revalidate", sources: [{ reference, record,
    contentHash: hash(JSON.stringify(record)), current: true }], baseline: { ledgerHash: zeroHash,
    ledgerVersion: version, indexHash: zeroHash, dependencies: [{ kind: "evidence", reference: "F:root/rules.ts",
      hash: zeroHash, available: true }] }, survivorId: null, proposedDraft: draft, proposedDependencies: [], scope: ["root"],
    rationale: "显式复核当前证据", validationErrors: [], impact: { retained: [reference], retired: [], potentiallyReselected: [], relations: [] } };
  return { version: 1, id: "1".repeat(32), projectId: project,
    revisions: [{ revision: 1, createdAt: firstTime, plan, planHash: maintenancePlanHash(plan) }], reviews: [] };
}

/** 摘要刻意由待审全文重算，以测试运行时结构校验而非仅检查损坏旧摘要。 */
function rehash(raw: MaintenanceProposal): void {
  for (const revision of raw.revisions) revision.planHash = maintenancePlanHash(revision.plan);
}

function review(raw: MaintenanceProposal, decision: "accept" | "reject" = "accept", revision = 1, createdAt = reviewTime): void {
  const record: Omit<MaintenanceReview, "approvalHash"> = { revision, planHash: raw.revisions[revision - 1]!.planHash,
    decision, note: "人工核对完整差异", createdAt };
  raw.reviews.push({ ...record, approvalHash: maintenanceApprovalHash(record) });
}

function nextRevision(raw: MaintenanceProposal): void {
  const plan = copy(raw.revisions.at(-1)!.plan); plan.rationale = "人工修改拟议方案";
  raw.revisions.push({ revision: raw.revisions.length + 1, createdAt: secondTime, plan, planHash: maintenancePlanHash(plan) });
}

/** 关系计划带两份同类型来源；source[0]始终是持有者，source[1]始终是目标。 */
function relationProposal(action: "supersede" | "conflict" | "remove-relation" = "supersede"): MaintenanceProposal {
  const raw = proposal("knowledge", 2); const plan = raw.revisions[0]!.plan;
  const owner = plan.sources[0]!.record;
  const target = copy(plan.sources[0]!); target.record.id = "b".repeat(24);
  target.reference = `K:${target.record.id}:2`; target.contentHash = hash(JSON.stringify(target.record)); plan.sources.push(target);
  plan.action = action;
  const relation = action === "conflict" ? "conflicts" : "supersedes";
  plan.relationChange = { relation, targetId: target.record.id as string, enabled: action !== "remove-relation" };
  if (action === "remove-relation") {
    owner.supersedes = [target.record.id]; plan.sources[0]!.contentHash = hash(JSON.stringify(owner));
    plan.proposedDraft!.supersedes = [];
  } else plan.proposedDraft![relation] = [target.record.id];
  rehash(raw); return raw;
}

test("D schema: 关系和生命周期严格动作可保存且不要求把内容决定变为accepted", () => {
  for (const action of ["supersede", "conflict", "remove-relation"] as const) {
    const raw = relationProposal(action); review(raw); assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  }
  for (const action of ["archive", "restore"] as const) {
    const raw = proposal("knowledge", 2); const plan = raw.revisions[0]!.plan; plan.action = action;
    plan.sources[0]!.record.decision = "rejected";
    plan.sources[0]!.record.lifecycle = action === "archive" ? "active" : "archived";
    plan.sources[0]!.contentHash = hash(JSON.stringify(plan.sources[0]!.record));
    plan.proposedDraft!.lifecycle = action === "archive" ? "archived" : "active";
    rehash(raw); review(raw); assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  }
});

test("D schema: relationChange严格字段、动作种类、方向、目标与来源顺序绑定", () => {
  for (const change of [{ relation: "conflicts", targetId: "b".repeat(24), enabled: true },
    { relation: "supersedes", targetId: "a".repeat(24), enabled: true },
    { relation: "supersedes", targetId: "b".repeat(24), enabled: false },
    { relation: "supersedes", targetId: "b".repeat(24), enabled: true, extra: true },
    { relation: "supersedes", targetId: "b".repeat(24) }, null]) {
    const raw = relationProposal(); raw.revisions[0]!.plan.relationChange = change as MaintenancePlan["relationChange"];
    rehash(raw); assert.throws(() => parseMaintenanceProposal(raw, project));
  }
  const missing = relationProposal(); delete missing.revisions[0]!.plan.relationChange; rehash(missing);
  assert.throws(() => parseMaintenanceProposal(missing, project));
  const swapped = relationProposal(); swapped.revisions[0]!.plan.sources.reverse(); rehash(swapped);
  assert.throws(() => parseMaintenanceProposal(swapped, project));
  const single = relationProposal(); single.revisions[0]!.plan.sources.pop(); rehash(single);
  assert.throws(() => parseMaintenanceProposal(single, project));
});

test("D schema: 自动及生命周期动作不能附带关系，单来源动作不能夹带第二来源", () => {
  for (const action of ["revalidate", "structure-conditions", "archive", "restore"] as const) {
    const attached = relationProposal(); attached.revisions[0]!.plan.action = action; rehash(attached);
    assert.throws(() => parseMaintenanceProposal(attached, project));
    delete attached.revisions[0]!.plan.relationChange; rehash(attached);
    assert.throws(() => parseMaintenanceProposal(attached, project));
  }
  const experience = proposal("experience", 2); experience.revisions[0]!.plan.action = "supersede";
  experience.revisions[0]!.plan.relationChange = { relation: "supersedes", targetId: "b".repeat(24), enabled: true };
  rehash(experience); assert.throws(() => parseMaintenanceProposal(experience, project));
});

test("D schema: 人工新计划修订不能重绑已明确的关系字段或目标", () => {
  const raw = relationProposal(); nextRevision(raw);
  const later = raw.revisions[1]!.plan; later.action = "conflict";
  later.relationChange = { relation: "conflicts", targetId: "b".repeat(24), enabled: true }; rehash(raw);
  assert.throws(() => parseMaintenanceProposal(raw, project));
  const removal = relationProposal("remove-relation"); nextRevision(removal);
  removal.revisions[1]!.plan.relationChange!.relation = "conflicts"; rehash(removal);
  assert.throws(() => parseMaintenanceProposal(removal, project));
});

test("提案仓库首次读取保持只读，不创建目录、索引、身份或工程事件", () => fixture(({ cfg }) => {
  assert.equal(loadMaintenanceProposal(cfg, "1".repeat(32)), null);
  assert.deepEqual(listMaintenanceProposals(cfg), []);
  assert.equal(fs.existsSync(cfg.output), false);
}));

test("K/X v1/v2完整来源均可独立保存，权威账本原字节和项目身份保持不变", () => fixture(({ cfg }) => {
  fs.mkdirSync(path.join(cfg.output, "knowledge"), { recursive: true });
  const knowledge = path.join(cfg.output, "knowledge/domain.json");
  const experience = path.join(cfg.output, "knowledge/experiences.json");
  const originalK = Buffer.from("  {\"version\":1,\"revisions\":[]}\r\n");
  const originalX = Buffer.from("  {\"version\":2,\"revisions\":[],\"appliedOperations\":[]}\r\n");
  fs.writeFileSync(knowledge, originalK); fs.writeFileSync(experience, originalX);
  let id = 1;
  for (const kind of ["knowledge", "experience"] as const) for (const version of [1, 2] as const) {
    const raw = proposal(kind, version); raw.id = (id++).toString(16).padStart(32, "0");
    saveMaintenanceProposal(cfg, raw); assert.deepEqual(loadMaintenanceProposal(cfg, raw.id), raw);
  }
  assert.equal(listMaintenanceProposals(cfg).length, 4);
  assert.deepEqual(fs.readFileSync(knowledge), originalK); assert.deepEqual(fs.readFileSync(experience), originalX);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/project-identity.json")), false);
  assert.equal(fs.existsSync(path.join(cfg.output, "index.json")), false);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/engineering-events.json")), false);
}));

test("计划和审核摘要忽略对象字段插入顺序，同时保留草稿、理由及数组顺序", () => {
  const raw = proposal(); const plan = raw.revisions[0]!.plan;
  const reversed = Object.fromEntries(Object.entries(plan).reverse()) as unknown as MaintenancePlan;
  assert.equal(maintenancePlanHash(plan), maintenancePlanHash(reversed));
  const edited = copy(plan); edited.rationale += "新理由";
  assert.notEqual(maintenancePlanHash(plan), maintenancePlanHash(edited));
  edited.scope = ["root", "other"];
  const reordered = copy(edited); reordered.scope.reverse();
  assert.notEqual(maintenancePlanHash(edited), maintenancePlanHash(reordered));
  review(raw); const { approvalHash, ...record } = raw.reviews[0]!;
  assert.equal(approvalHash, maintenanceApprovalHash(Object.fromEntries(Object.entries(record).reverse()) as unknown as typeof record));
  assert.notEqual(approvalHash, maintenanceApprovalHash({ ...record, decision: "reject" }));
});

test("严格提案解析返回独立快照，不把外部对象共享给后续审核", () => {
  const raw = proposal(); const parsed = parseMaintenanceProposal(raw, project);
  assert.deepEqual(parsed, raw); assert.notEqual(parsed, raw); assert.notEqual(parsed.revisions[0]!.plan, raw.revisions[0]!.plan);
  parsed.revisions[0]!.plan.sources[0]!.record.title = "外部修改";
  assert.equal(raw.revisions[0]!.plan.sources[0]!.record.title, "最低数量");
});

test("未知顶层、计划、依赖、来源、影响或审核字段全部拒绝", () => {
  for (const pathParts of [[], ["revisions", 0], ["revisions", 0, "plan"], ["revisions", 0, "plan", "baseline"],
    ["revisions", 0, "plan", "baseline", "dependencies", 0], ["revisions", 0, "plan", "sources", 0],
    ["revisions", 0, "plan", "impact"], ["reviews", 0]]) {
    const raw = proposal(); review(raw);
    let target: unknown = raw;
    for (const key of pathParts) target = (target as Record<string | number, unknown>)[key]!;
    (target as Record<string, unknown>).state = "approved";
    assert.throws(() => parseMaintenanceProposal(raw, project));
  }
});

test("伪造计划摘要、来源摘要、来源修订引用和X项目身份全部拒绝", () => {
  const cases = [proposal(), proposal(), proposal(), proposal("experience")];
  cases[0]!.revisions[0]!.planHash = "f".repeat(64);
  cases[1]!.revisions[0]!.plan.sources[0]!.contentHash = "f".repeat(64); rehash(cases[1]!);
  cases[2]!.revisions[0]!.plan.sources[0]!.reference = `K:${"a".repeat(24)}:3`; rehash(cases[2]!);
  const foreign = cases[3]!.revisions[0]!.plan.sources[0]!;
  foreign.record.project = "other-project"; foreign.contentHash = hash(JSON.stringify(foreign.record)); rehash(cases[3]!);
  for (const raw of cases) assert.throws(() => parseMaintenanceProposal(raw, project));
});

test("来源快照必须保留正确账本字段与F/C引用，不能只凭重新计算摘要绕过", () => {
  for (const mutate of [(record: Record<string, unknown>) => { record.extra = true; },
    (record: Record<string, unknown>) => { record.anchors = []; },
    (record: Record<string, unknown>) => { record.evidence = ["F:root/../../private.ts"]; record.anchors = [{ evidence: "F:root/../../private.ts", fingerprint: zeroHash }]; },
    (record: Record<string, unknown>) => { record.lifecycle = "active"; }]) {
    const raw = proposal(); const source = raw.revisions[0]!.plan.sources[0]!;
    mutate(source.record); source.contentHash = hash(JSON.stringify(source.record)); rehash(raw);
    assert.throws(() => parseMaintenanceProposal(raw, project));
  }
});

test("合法v2来源可保留历史derivedFrom/operationId，非法操作标识仍被拒绝", () => {
  const raw = proposal("knowledge", 2); const source = raw.revisions[0]!.plan.sources[0]!;
  source.record.derivedFrom = [`K:${"b".repeat(24)}:1`]; source.record.operationId = "old-maintenance-operation";
  source.contentHash = hash(JSON.stringify(source.record)); rehash(raw);
  assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  source.record.operationId = "bad\noperation"; source.contentHash = hash(JSON.stringify(source.record)); rehash(raw);
  assert.throws(() => parseMaintenanceProposal(raw, project));
});

test("重复来源、跨种类来源以及不属于来源的保留ID不能进入计划", () => {
  const repeated = proposal(); repeated.revisions[0]!.plan.sources.push(copy(repeated.revisions[0]!.plan.sources[0]!)); rehash(repeated);
  assert.throws(() => parseMaintenanceProposal(repeated, project));
  const foreign = proposal(); foreign.revisions[0]!.plan.sources[0]!.reference = `X:${"a".repeat(24)}:2`; rehash(foreign);
  assert.throws(() => parseMaintenanceProposal(foreign, project));
  const survivor = proposal(); survivor.revisions[0]!.plan.survivorId = "f".repeat(24); rehash(survivor);
  assert.throws(() => parseMaintenanceProposal(survivor, project));
});

test("完整新草稿复用K/X校验，不能携带决定、身份、锚点或不安全证据", () => {
  const raw = proposal("knowledge", 2); const plan = raw.revisions[0]!.plan;
  plan.proposedDraft = { kind: "rule", title: "最低数量", statement: "最低数量为 1", evidence: ["F:root/rules.ts"],
    uncertainties: [], lifecycle: "active" };
  rehash(raw); assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  for (const key of ["decision", "id", "project", "anchors", "operationId"]) {
    const edited = copy(raw); edited.revisions[0]!.plan.proposedDraft![key] = "forged"; rehash(edited);
    assert.throws(() => parseMaintenanceProposal(edited, project));
  }
  plan.proposedDraft.evidence = ["F:root/../private.ts"]; rehash(raw);
  assert.throws(() => parseMaintenanceProposal(raw, project));
});

test("仓库ID兼容中文、内部空格和合法点开头，并保留单段安全边界", () => {
  for (const name of ["支付服务", "支付 服务", ".hidden"]) for (const kind of ["knowledge", "experience"] as const) {
    const raw = proposal(kind); const plan = raw.revisions[0]!.plan; const source = plan.sources[0]!;
    const reference = `F:${name}/规则.ts`;
    plan.scope = [name]; source.record.evidence = [reference];
    source.record.anchors = [{ evidence: reference, fingerprint: zeroHash }];
    plan.proposedDraft!.evidence = [reference];
    if (kind === "experience") { source.record.repositories = [name]; plan.proposedDraft!.repositories = [name]; }
    source.contentHash = hash(JSON.stringify(source.record));
    plan.baseline.dependencies = [{ kind: "evidence", reference, hash: zeroHash, available: true }];
    rehash(raw); assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  }
  for (const name of ["../private", "..", "with/path", "bad\\path", "aux", "name:", "trailing ", "control\nname"]) {
    const raw = proposal(); raw.revisions[0]!.plan.scope = [name]; rehash(raw);
    assert.throws(() => parseMaintenanceProposal(raw, project));
  }
});

test("依赖类型、路径、哈希状态、重复项和2000条预算均严格校验", () => {
  for (const dependency of [{ kind: "artifact", reference: "../private.txt", hash: zeroHash, available: true },
    { kind: "event", reference: "E:invalid", hash: zeroHash, available: true },
    { kind: "relation", reference: `X:${"a".repeat(24)}`, hash: zeroHash, available: true },
    { kind: "evidence", reference: "F:root/rules.ts", hash: null, available: true },
    { kind: "unknown", reference: "F:root/rules.ts", hash: zeroHash, available: true }]) {
    const raw = proposal(); raw.revisions[0]!.plan.proposedDependencies = [dependency] as unknown as MaintenancePlan["proposedDependencies"];
    rehash(raw); assert.throws(() => parseMaintenanceProposal(raw, project));
  }
  const raw = proposal(); const dependency = raw.revisions[0]!.plan.baseline.dependencies[0]!;
  raw.revisions[0]!.plan.baseline.dependencies.push(copy(dependency)); rehash(raw);
  assert.throws(() => parseMaintenanceProposal(raw, project));
  raw.revisions[0]!.plan.baseline.dependencies = Array.from({ length: 2001 }, (_, i) =>
    ({ ...dependency, reference: `F:root/file-${i}.ts` })); rehash(raw);
  assert.throws(() => parseMaintenanceProposal(raw, project));
});

test("批准绑定精确修订/计划/理由/时间；伪造摘要、空理由与仍有阻断都拒绝", () => {
  const valid = proposal(); review(valid); assert.doesNotThrow(() => parseMaintenanceProposal(valid, project));
  const badHash = copy(valid); badHash.reviews[0]!.approvalHash = "f".repeat(64);
  const badPlan = copy(valid); badPlan.reviews[0]!.planHash = "f".repeat(64);
  const emptyNote = proposal(); review(emptyNote); emptyNote.reviews[0]!.note = " ";
  const blocked = proposal(); blocked.revisions[0]!.plan.validationErrors = ["证据仍失效"]; rehash(blocked); review(blocked);
  for (const raw of [badHash, badPlan, emptyNote, blocked]) assert.throws(() => parseMaintenanceProposal(raw, project));
  const rejected = proposal(); rejected.revisions[0]!.plan.validationErrors = ["证据仍失效"]; rehash(rejected); review(rejected, "reject");
  assert.doesNotThrow(() => parseMaintenanceProposal(rejected, project));
});

test("无完整草稿的计划不能批准或附带拟议依赖，但可保留待审阻断", () => {
  const raw = proposal(); raw.revisions[0]!.plan.proposedDraft = null; rehash(raw);
  assert.doesNotThrow(() => parseMaintenanceProposal(raw, project));
  const accepted = copy(raw); review(accepted);
  assert.throws(() => parseMaintenanceProposal(accepted, project));
  raw.revisions[0]!.plan.proposedDependencies = [{ kind: "evidence", reference: "F:root/rules.ts", hash: zeroHash, available: true }];
  rehash(raw); assert.throws(() => parseMaintenanceProposal(raw, project));
});

test("重复或乱序审核、计划创建前审核与下一修订后的旧审核均拒绝", () => {
  const repeated = proposal(); review(repeated); repeated.reviews.push(copy(repeated.reviews[0]!));
  assert.throws(() => parseMaintenanceProposal(repeated, project));
  const tooEarly = proposal(); review(tooEarly, "accept", 1, "2026-11-02T23:59:59.000Z");
  assert.throws(() => parseMaintenanceProposal(tooEarly, project));
  const tooLate = proposal(); nextRevision(tooLate); review(tooLate, "accept", 1, "2026-11-03T00:00:03.000Z");
  assert.throws(() => parseMaintenanceProposal(tooLate, project));
});

test("批准后追加新修订保留旧审核且不绑定新计划，重复save不改写原字节", () => fixture(({ cfg }) => {
  const raw = proposal(); saveMaintenanceProposal(cfg, raw); review(raw); saveMaintenanceProposal(cfg, raw);
  nextRevision(raw); saveMaintenanceProposal(cfg, raw);
  const loaded = loadMaintenanceProposal(cfg, raw.id)!;
  assert.equal(loaded.revisions.length, 2); assert.equal(loaded.reviews[0]!.revision, 1);
  assert.notEqual(loaded.reviews[0]!.planHash, loaded.revisions[1]!.planHash);
  const file = proposalFile(cfg, raw.id); const bytes = fs.readFileSync(file);
  saveMaintenanceProposal(cfg, loaded); assert.deepEqual(fs.readFileSync(file), bytes);
}));

test("save拒绝原位改写计划/审核和删除历史，失败时原提案字节保持不变", () => fixture(({ cfg }) => {
  const raw = proposal(); review(raw); nextRevision(raw); saveMaintenanceProposal(cfg, raw);
  const original = fs.readFileSync(proposalFile(cfg, raw.id));
  const edited = copy(raw); edited.revisions[0]!.plan.rationale = "篡改旧理由"; rehash(edited);
  const deletedPlan = copy(raw); deletedPlan.revisions.pop();
  const deletedReview = copy(raw); deletedReview.reviews = [];
  const editedReview = copy(raw); editedReview.reviews[0]!.decision = "reject";
  const { approvalHash: _ignored, ...withoutHash } = editedReview.reviews[0]!;
  editedReview.reviews[0]!.approvalHash = maintenanceApprovalHash(withoutHash);
  for (const changed of [edited, deletedPlan, deletedReview, editedReview]) {
    assert.throws(() => saveMaintenanceProposal(cfg, changed));
    assert.deepEqual(fs.readFileSync(proposalFile(cfg, raw.id)), original);
  }
}));

test("新计划修订不能重新绑定原来源、账本字节、索引、动作或scope", () => {
  for (const mutate of [(plan: MaintenancePlan) => { plan.baseline.ledgerHash = "f".repeat(64); },
    (plan: MaintenancePlan) => { plan.baseline.indexHash = "f".repeat(64); },
    (plan: MaintenancePlan) => { plan.scope = ["other"]; },
    (plan: MaintenancePlan) => { plan.action = "structure-conditions"; },
    (plan: MaintenancePlan) => { plan.sources[0]!.current = false; }]) {
    const raw = proposal(); nextRevision(raw); mutate(raw.revisions[1]!.plan); rehash(raw);
    assert.throws(() => parseMaintenanceProposal(raw, project));
  }
});

test("修订编号必须连续且最多100份，非法时间和非JSON值不能计算成合法摘要", () => {
  const nonconsecutive = proposal(); nonconsecutive.revisions[0]!.revision = 2;
  const invalidTime = proposal(); invalidTime.revisions[0]!.createdAt = "2026-02-30T00:00:00.000Z";
  for (const raw of [nonconsecutive, invalidTime]) assert.throws(() => parseMaintenanceProposal(raw, project));
  const overLimit = proposal(); overLimit.revisions = Array.from({ length: 101 }, (_, i) => ({
    ...copy(overLimit.revisions[0]!), revision: i + 1 }));
  assert.throws(() => parseMaintenanceProposal(overLimit, project));
  const nonJson = proposal(); (nonJson.revisions[0]!.plan as unknown as Record<string, unknown>).rationale = undefined;
  assert.throws(() => maintenancePlanHash(nonJson.revisions[0]!.plan));
  const sparse = proposal(); sparse.revisions[0]!.plan.scope = Array(1) as string[];
  assert.throws(() => maintenancePlanHash(sparse.revisions[0]!.plan));
});

test("1MB包含全部计划/审核历史与原始空白，超大文件不会被当作缺失", () => fixture(({ cfg }) => {
  const raw = proposal();
  raw.revisions = Array.from({ length: 100 }, (_, i) => ({ ...copy(raw.revisions[0]!), revision: i + 1 }));
  for (const revision of raw.revisions) revision.plan.rationale = "中".repeat(5000);
  rehash(raw); assert.throws(() => parseMaintenanceProposal(raw, project));
  const file = proposalFile(cfg, raw.id); fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(1000001, 32));
  assert.throws(() => loadMaintenanceProposal(cfg, raw.id));
  assert.throws(() => saveMaintenanceProposal(cfg, proposal()));
  assert.equal(fs.statSync(file).size, 1000001);
}));

test("规范文件名必须与内容ID和项目身份一致，路径型ID不触发目录创建", () => fixture(({ cfg }) => {
  for (const id of ["../domain", "A".repeat(32), "1".repeat(31), "x:private", ""]) {
    assert.throws(() => loadMaintenanceProposal(cfg, id));
  }
  assert.equal(fs.existsSync(cfg.output), false);
  const raw = proposal(); const file = proposalFile(cfg, raw.id); fs.mkdirSync(path.dirname(file), { recursive: true });
  const changedId = copy(raw); changedId.id = "2".repeat(32); fs.writeFileSync(file, JSON.stringify(changedId));
  assert.throws(() => loadMaintenanceProposal(cfg, raw.id));
  fs.writeFileSync(file, JSON.stringify({ ...raw, projectId: "other-project" }));
  assert.throws(() => loadMaintenanceProposal(cfg, raw.id));
}));

test("损坏JSON、非法UTF8及非普通文件会报错，save不能覆盖为新提案", () => fixture(({ cfg }) => {
  const raw = proposal(); const file = proposalFile(cfg, raw.id); fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const content of [Buffer.from("{broken"), Buffer.from([0xff, 0xfe])]) {
    fs.writeFileSync(file, content);
    assert.throws(() => loadMaintenanceProposal(cfg, raw.id)); assert.throws(() => saveMaintenanceProposal(cfg, raw));
    assert.deepEqual(fs.readFileSync(file), content);
  }
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.throws(() => loadMaintenanceProposal(cfg, raw.id)); assert.throws(() => listMaintenanceProposals(cfg));
}));

test("未知目录项和超过1000文件的目录在有界扫描阶段拒绝", () => fixture(({ cfg }) => {
  const dir = path.dirname(proposalFile(cfg, "1".repeat(32))); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "unknown.json"), "{}"); assert.throws(() => listMaintenanceProposals(cfg));
  fs.unlinkSync(path.join(dir, "unknown.json"));
  for (let i = 0; i < 1001; i++) fs.writeFileSync(path.join(dir, `${i.toString(16).padStart(32, "0")}.json`), "{}");
  assert.throws(() => listMaintenanceProposals(cfg));
  assert.throws(() => saveMaintenanceProposal(cfg, proposal()));
}));

test("1000文件容量仍允许已有提案追加，拒绝第1001个新ID且不落临时文件", () => fixture(({ cfg }) => {
  const raw = proposal(); saveMaintenanceProposal(cfg, raw);
  const dir = path.dirname(proposalFile(cfg, raw.id));
  for (let i = 0; i < 999; i++) fs.writeFileSync(path.join(dir, `${i.toString(16).padStart(32, "0")}.json`), "{}");
  review(raw); saveMaintenanceProposal(cfg, raw); assert.equal(loadMaintenanceProposal(cfg, raw.id)!.reviews.length, 1);
  const extra = proposal(); extra.id = "f".repeat(32); assert.throws(() => saveMaintenanceProposal(cfg, extra));
  assert.equal(fs.existsSync(proposalFile(cfg, extra.id)), false);
  assert.equal(fs.readdirSync(dir).length, 1000);
}));

test("输出祖先及提案子目录中的junction全部拒绝，不写外部目标", () => fixture(({ cfg, base }) => {
  const external = path.join(base, "external"); fs.mkdirSync(external);
  fs.symlinkSync(external, cfg.output, process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => loadMaintenanceProposal(cfg, "1".repeat(32))); assert.throws(() => saveMaintenanceProposal(cfg, proposal()));
  assert.deepEqual(fs.readdirSync(external), []);
  fs.unlinkSync(cfg.output); fs.mkdirSync(cfg.output);
  fs.symlinkSync(external, path.join(cfg.output, "knowledge"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => listMaintenanceProposals(cfg)); assert.throws(() => saveMaintenanceProposal(cfg, proposal()));
  assert.deepEqual(fs.readdirSync(external), []);
}));

test("提案文件symlink和项目身份文件symlink不能绕过链接检查", (t) => fixture(({ cfg, base }) => {
  const raw = proposal(); const file = proposalFile(cfg, raw.id); fs.mkdirSync(path.dirname(file), { recursive: true });
  const external = path.join(base, "external.json"); fs.writeFileSync(external, JSON.stringify(raw));
  try { fs.symlinkSync(external, file, "file"); }
  catch (error) {
    if (process.platform === "win32" && ["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      t.skip("当前Windows进程无文件符号链接权限，junction路径测试仍执行"); return;
    }
    throw error;
  }
  assert.throws(() => loadMaintenanceProposal(cfg, raw.id)); assert.throws(() => saveMaintenanceProposal(cfg, raw));
  fs.unlinkSync(file);
  fs.symlinkSync(external, path.join(cfg.output, "knowledge/project-identity.json"), "file");
  assert.throws(() => saveMaintenanceProposal(cfg, raw));
  assert.deepEqual(JSON.parse(fs.readFileSync(external, "utf8")), raw);
}));

test("读取期间文件变化会失败，原字节校验使用描述符而非盲目信任首次stat", () => fixture(({ cfg }) => {
  const raw = proposal(); saveMaintenanceProposal(cfg, raw); const file = proposalFile(cfg, raw.id);
  const original = nativeFs.readSync;
  let changed = false;
  nativeFs.readSync = ((...args: Parameters<typeof original>) => {
    const result = Reflect.apply(original, nativeFs, args) as number;
    if (!changed) { changed = true; fs.appendFileSync(file, " "); }
    return result;
  }) as typeof original;
  try { assert.throws(() => loadMaintenanceProposal(cfg, raw.id)); assert.equal(changed, true); }
  finally { nativeFs.readSync = original; }
}));
