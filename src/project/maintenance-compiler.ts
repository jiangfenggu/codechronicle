/**
 * 把已审核整理计划编译成一份完整 K/X 新账本，不取锁、不提交文件、不产生工程事件。
 * Java 对照：领域服务先构造不可变事务候选，Repository 负责之后的单文件提交。
 * bindExperience 只读既有事件和产物，不能把整理解释为真实代码验证。
 */
import { bindEvidence, knowledgeIsCurrent, latestKnowledge, parseKnowledgeDraft, parseKnowledgeLedger,
  type KnowledgeDraft, type KnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, experienceIsCurrent, latestExperiences, parseExperienceDraft, parseExperienceLedger,
  type ExperienceDraft, type ExperienceLedger, type ExperienceRevision } from "./experience-store";
import { projectIdentity } from "./identity";
import { maintenancePlanHash, parseMaintenanceProposal } from "./maintenance-store";
import { hash } from "./paths";
import { scenarioRuleSemanticHash } from "./scenario-rules";
import type { MaintenanceKind, MaintenancePlan, MemoryAppliedOperation, ProjectConfig, ProjectIndex } from "./types";

/** 只接受已通过对应账本运行时校验的完整历史，联合类型类似两个 Java DTO 的受限公共接口。 */
export type MaintenanceLedger = KnowledgeLedger | ExperienceLedger;
type Entry = KnowledgeRevision | ExperienceRevision;
/** 调用方绑定批准记录，编译器只补实际输出引用，不接受客户端猜测输出。 */
export type MaintenanceOperationBinding = Omit<MemoryAppliedOperation, "outputRevisions">;
/** 新账本与回执是同一事务候选，提交时必须一起序列化到同一个文件。 */
export interface CompiledMaintenanceLedger { ledger: MaintenanceLedger; operation: MemoryAppliedOperation }

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const unique = (values: readonly string[]): string[] => [...new Set(values)].sort();
const sameSet = (left: readonly string[], right: readonly string[]): boolean => JSON.stringify(unique(left)) === JSON.stringify(unique(right));
const reference = (kind: MaintenanceKind, entry: Entry): string => `${kind === "knowledge" ? "K" : "X"}:${entry.id}:${entry.revision}`;
const knowledgeFields = ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "lifecycle", "scenarioRule"];
const experienceFields = ["title", "problem", "conditions", "solution", "contraindications", "repositories", "sourceEvents", "evidence", "lifecycle", "scenarioRule"];

/**
 * 从原始修订精确取正文与治理字段；不经常规草稿 trim，以免归档或改关系顺带改变正文。
 * @param kind 唯一目标账本。
 * @param entry 原始完整修订。
 * @returns 独立草稿，保留原字段值与数组顺序。
 */
function exactDraft(kind: MaintenanceKind, entry: Entry): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const raw = entry as unknown as Record<string, unknown>;
  for (const field of kind === "knowledge" ? knowledgeFields : experienceFields) {
    if (Object.prototype.hasOwnProperty.call(raw, field)) result[field] = copy(raw[field]);
  }
  return result;
}

/** 明确仓库集合，K 按证据引用定位；未知引用不能用空范围参与同范围证明。 */
function scope(kind: MaintenanceKind, entry: Entry | KnowledgeDraft | ExperienceDraft): string[] {
  if (kind === "experience") return unique((entry as ExperienceDraft).repositories);
  return unique(entry.evidence.map((item) => {
    const match = /^F:([^/]+)\/.+/.exec(item) ?? /^C:([^:]+):[a-f0-9]+$/.exec(item);
    if (!match) throw new Error("整理知识含无法定位仓库范围的证据");
    return match[1]!;
  }));
}

/**
 * 证明来源之间是保守精确重复；标题可不同，正文只统一 CRLF，不丢弃大小写和空白。
 * @param kind 同一账本种类。
 * @param entry 来源记录。
 * @returns 同类、时间定位、范围、规则、正文的稳定摘要。
 * @throws 缺少人工结构化规则时拒绝，不以相似度或 legacy 条件证明等价。
 */
function duplicateFingerprint(kind: MaintenanceKind, entry: Entry): string {
  if (!entry.scenarioRule) throw new Error("精确重复来源缺少已审核结构化规则");
  const prose = (value: string): string => value.replace(/\r\n/g, "\n");
  const k = entry as KnowledgeRevision, x = entry as ExperienceRevision;
  const content = kind === "knowledge" ? { kind: k.kind, applicability: k.applicability ?? "current",
    statement: prose(k.statement), uncertainties: k.uncertainties.map(prose) }
    : { problem: prose(x.problem), solution: prose(x.solution), conditions: x.conditions.map(prose), contraindications: x.contraindications.map(prose) };
  return hash(JSON.stringify({ kind, scope: scope(kind, entry), rule: scenarioRuleSemanticHash(entry.scenarioRule), content }));
}

/**
 * 为新的替代边验证存在性、保守同范围及无环，旧关系不能借合并消失。
 * @param owner 将产生新修订的关系持有者。
 * @param all 当前完整最新修订。
 * @param draft 经审核的拟写草稿。
 * @returns 无返回值，只验证，不改变任何来源。
 * @throws 自引用、缺失目标或替代循环时抛错。
 */
function validateRelations(owner: KnowledgeRevision, all: KnowledgeRevision[], draft: KnowledgeDraft): void {
  const targets = new Map(all.map((item) => [item.id, item]));
  for (const id of [...(draft.supersedes ?? []), ...(draft.conflicts ?? [])]) {
    if (id === owner.id || !targets.has(id)) throw new Error("整理关系必须指向其他已存在知识条目");
  }
  const seen = new Set<string>(), pending = [...(draft.supersedes ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === owner.id) throw new Error("知识替代关系不能形成循环");
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(targets.get(id)?.supersedes ?? []));
  }
}

/** 当前性仅检查依据，不替代 decision、生命周期、关系与任务场景门禁。 */
function current(kind: MaintenanceKind, entry: Entry, index: ProjectIndex, cfg: ProjectConfig): boolean {
  return kind === "knowledge" ? knowledgeIsCurrent(entry as KnowledgeRevision, index)
    : experienceIsCurrent(entry as ExperienceRevision, index, cfg);
}

/**
 * 核对关系或生命周期计划只改变明确字段，保留未经重审的所有正文与条件。
 * @param plan 已解析计划。
 * @param source 来源第一项，即被修改者。
 * @returns 从原始来源构造的准确新草稿。
 * @throws 计划夹带其他正文、关系或生命周期变更时抛错。
 */
function manualDraft(plan: MaintenancePlan, source: Entry): Record<string, unknown> {
  const expected = exactDraft(plan.kind, source);
  if (plan.action === "archive" || plan.action === "restore") expected.lifecycle = plan.action === "archive" ? "archived" : "active";
  else {
    const change = plan.relationChange!;
    const old = (source as KnowledgeRevision)[change.relation] ?? [];
    expected[change.relation] = change.enabled ? [...old, change.targetId] : old.filter((id) => id !== change.targetId);
  }
  const supplied = plan.proposedDraft!;
  const keys = unique([...Object.keys(expected), ...Object.keys(supplied)]);
  for (const field of keys) {
    if ((field === "supersedes" || field === "conflicts") && sameSet((expected[field] as string[] | undefined) ?? [], (supplied[field] as string[] | undefined) ?? [])) continue;
    if (JSON.stringify(expected[field]) !== JSON.stringify(supplied[field])) throw new Error("关系或生命周期整理不能改变原正文、规则、依据或其他治理字段");
  }
  return expected;
}

/**
 * 编译完整事务候选，同时保存不可丢失的历史、直接与继承来源及精确操作回执。
 * @param index 当前已复核的源码/Git 索引，不能在这里隐式建立索引。
 * @param cfg 固定项目配置，经验绑定只读既有真实事件与产物。
 * @param plan 已审核的完整固定基线计划；本函数再次执行形状与领域检查。
 * @param ledger 唯一目标账本，必须已显式迁移到 v2；不自动迁移或猜测缺失记录。
 * @param operationBinding 固定 operationId、M 完整引用、计划与批准摘要。
 * @param createdAt ISO 时间，由应用服务确定；不是工程事件时间。
 * @returns 可整体序列化的新账本与其中同一回执，输入对象保持不变。
 * @throws 来源不再是最新完整修订、错误操作绑定、范围/条件放宽、非法关系、无效依据或容量超限时抛错。
 * @remarks Java 对照：这是事务前的纯修订准备，不能调用会自行取锁的普通审核服务。
 */
export function compileMaintenanceLedger(index: ProjectIndex, cfg: ProjectConfig, plan: MaintenancePlan,
  ledger: MaintenanceLedger, operationBinding: MaintenanceOperationBinding, createdAt: string): CompiledMaintenanceLedger {
  const proposal = /^M:([a-f0-9]{32}):([1-9][0-9]{0,1}|100)$/.exec(operationBinding.proposalRef ?? "");
  if (!proposal || !/^[a-f0-9]{32}$/.test(operationBinding.operationId ?? "") ||
    !/^[a-f0-9]{64}$/.test(operationBinding.approvalHash ?? "") ||
    operationBinding.planHash !== maintenancePlanHash(plan) ||
    Object.keys(operationBinding).some((key) => !["operationId", "proposalRef", "planHash", "approvalHash"].includes(key)) ||
    typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) || new Date(createdAt).toISOString() !== createdAt) {
    throw new Error("整理编译需要固定的操作ID、完整M引用、批准及计划摘要和ISO时间");
  }
  // 借同一严格 schema 验收计划全文；只构造验证包装，不保存提案也不生成审批。
  const wrapper = { version: 1, id: proposal[1]!, projectId: projectIdentity(cfg),
    revisions: [{ revision: 1, createdAt, plan, planHash: operationBinding.planHash }], reviews: [] };
  parseMaintenanceProposal(wrapper, projectIdentity(cfg));
  const checked = plan.kind === "knowledge" ? parseKnowledgeLedger(ledger, projectIdentity(cfg)) : parseExperienceLedger(ledger, projectIdentity(cfg));
  if (checked.version === 1 || !checked.appliedOperations) throw new Error("整理应用前必须显式迁移 v2 并重新分析");
  if (checked.appliedOperations.some((operation) => operation.operationId === operationBinding.operationId)) throw new Error("编译器不重复编译已存在的操作回执；应用服务应先处理幂等重试");
  if (plan.validationErrors.length || !plan.proposedDraft) throw new Error("整理计划仍有阻断或缺少完整人审草稿");
  const all: Entry[] = plan.kind === "knowledge" ? latestKnowledge(checked as KnowledgeLedger) : latestExperiences(checked as ExperienceLedger);
  const sources = plan.sources.map((item) => {
    const entry = all.find((value) => reference(plan.kind, value) === item.reference);
    if (!entry || hash(JSON.stringify(entry)) !== item.contentHash || JSON.stringify(entry) !== JSON.stringify(item.record)) {
      throw new Error("整理来源不再是最新完整修订，拒绝重绑来源");
    }
    if (!sameSet(scope(plan.kind, entry), plan.scope)) throw new Error("整理来源必须保守同仓库范围");
    return entry;
  });
  const owner = plan.action === "exact-duplicate" ? sources.find((entry) => entry.id === plan.survivorId)! : sources[0]!;
  const result = copy(checked), additions: Entry[] = [];
  const lineage = unique(sources.flatMap((entry) => [reference(plan.kind, entry), ...(entry.derivedFrom ?? [])]));
  const newRevision = (old: Entry, draft: Record<string, unknown>, decision: Entry["decision"], anchors: object): Entry => ({
    ...copy(old), ...copy(draft), ...copy(anchors), revision: old.revision + 1, decision,
    origin: "human", rationale: plan.rationale, createdAt, derivedFrom: lineage, operationId: operationBinding.operationId,
  } as Entry);
  if (["archive", "restore", "supersede", "conflict", "remove-relation"].includes(plan.action)) {
    const draft = manualDraft(plan, owner);
    if (plan.action === "archive" && owner.lifecycle === "archived" || plan.action === "restore" && owner.lifecycle !== "archived") {
      throw new Error("生命周期动作必须对应当前归档状态");
    }
    if (plan.action === "restore" && owner.decision === "accepted" && !current(plan.kind, owner, index, cfg)) throw new Error("失效 accepted 记忆必须先重新核验完整内容，不能直接恢复");
    if (plan.relationChange) {
      const change = plan.relationChange, target = sources[1] as KnowledgeRevision;
      const old = (owner as KnowledgeRevision)[change.relation] ?? [];
      if (change.enabled === old.includes(change.targetId)) throw new Error("关系动作没有对应真实关系变化");
      if ((owner as KnowledgeRevision).kind !== target.kind || ((owner as KnowledgeRevision).applicability ?? "current") !== (target.applicability ?? "current")) throw new Error("关系动作必须同知识类型和历史定位");
      if (change.enabled && sources.some((entry) => !current(plan.kind, entry, index, cfg))) throw new Error("新增关系需要当前有效的双方依据");
      validateRelations(owner as KnowledgeRevision, all as KnowledgeRevision[], draft as unknown as KnowledgeDraft);
    }
    additions.push(newRevision(owner, draft, owner.decision, {}));
  } else {
    if (owner.decision !== "accepted") throw new Error("内容整理仅用于已接受来源，不顺带接受 candidate 或 rejected");
    if (plan.action === "exact-duplicate") {
      if (sources.some((entry) => entry.decision !== "accepted" || entry.lifecycle === "archived" || !current(plan.kind, entry, index, cfg))) throw new Error("精确重复来源必须已接受、活动且依据当前有效");
      const key = duplicateFingerprint(plan.kind, owner);
      if (sources.some((entry) => duplicateFingerprint(plan.kind, entry) !== key)) throw new Error("来源正文、范围或规则不能证明精确重复");
      const sourceIds = new Set(sources.map((entry) => entry.id));
      if (plan.kind === "knowledge" && sources.some((entry) => [...((entry as KnowledgeRevision).supersedes ?? []), ...((entry as KnowledgeRevision).conflicts ?? [])].some((id) => sourceIds.has(id)))) throw new Error("来源已有内部关系，不能借重复合并隐藏关系");
    }
    const draft = plan.kind === "knowledge" ? parseKnowledgeDraft(plan.proposedDraft) : parseExperienceDraft(plan.proposedDraft);
    if ((draft.lifecycle ?? owner.lifecycle) !== owner.lifecycle || !sameSet(scope(plan.kind, draft), plan.scope)) throw new Error("内容整理不能扩大范围或改变原生命周期");
    if (owner.scenarioRule && (!draft.scenarioRule || scenarioRuleSemanticHash(owner.scenarioRule) !== scenarioRuleSemanticHash(draft.scenarioRule))) throw new Error("内容整理不能放宽或替换原结构化规则");
    if (plan.action === "structure-conditions" && draft.scenarioRule?.mode !== "conditions") throw new Error("条件结构化必须提交完整 conditions 规则");
    if (plan.kind === "knowledge") {
      const k = draft as KnowledgeDraft, old = owner as KnowledgeRevision;
      if (k.kind !== old.kind || (k.applicability ?? "current") !== (old.applicability ?? "current")) throw new Error("整理不能改变知识种类或历史定位");
      if (k.applicability !== "historical" && !k.evidence.some((item) => item.startsWith("F:"))) throw new Error("当前知识需要有效当前源码依据");
      const requiredSupersedes = plan.action === "exact-duplicate" ? unique([...sources.flatMap((entry) => (entry as KnowledgeRevision).supersedes ?? []), ...sources.filter((entry) => entry.id !== owner.id).map((entry) => entry.id)]) : old.supersedes ?? [];
      const requiredConflicts = plan.action === "exact-duplicate" ? unique(sources.flatMap((entry) => (entry as KnowledgeRevision).conflicts ?? [])) : old.conflicts ?? [];
      if (!sameSet(k.supersedes ?? [], requiredSupersedes) || !sameSet(k.conflicts ?? [], requiredConflicts)) throw new Error("内容整理必须保留所有关系及被吸收来源替代关系");
      if (plan.action === "exact-duplicate" && !sources.every((entry) => entry.evidence.every((item) => k.evidence.includes(item)))) throw new Error("合并必须保留所有来源证据");
      validateRelations(old, all as KnowledgeRevision[], k);
      additions.push(newRevision(owner, k as unknown as Record<string, unknown>, "accepted", { anchors: bindEvidence(index, k.evidence) }));
    } else {
      const x = draft as ExperienceDraft, old = owner as ExperienceRevision;
      if (JSON.stringify(x.conditions) !== JSON.stringify(old.conditions) || JSON.stringify(x.contraindications) !== JSON.stringify(old.contraindications)) throw new Error("经验整理不能丢失原文字条件或反例");
      if (plan.action === "exact-duplicate" && !sources.every((entry) => entry.evidence.every((item) => x.evidence.includes(item)) && (entry as ExperienceRevision).sourceEvents.every((item) => x.sourceEvents.includes(item)))) throw new Error("经验合并必须保留所有源码与工程事件来源");
      additions.push(newRevision(owner, x as unknown as Record<string, unknown>, "accepted", bindExperience(x, index, cfg)));
      if (plan.action === "exact-duplicate") for (const absorbed of sources.filter((entry) => entry.id !== owner.id)) additions.push(newRevision(absorbed, { ...exactDraft(plan.kind, absorbed), lifecycle: "archived" }, absorbed.decision, {}));
    }
  }
  const operation: MemoryAppliedOperation = { ...copy(operationBinding), outputRevisions: additions.map((entry) => reference(plan.kind, entry)) };
  // 两类数组元素类型不同；所有元素已经按 kind 验证，最终完整解析再次守住运行时契约。
  (result.revisions as Entry[]).push(...additions);
  result.appliedOperations!.push(operation);
  if (plan.kind === "knowledge") parseKnowledgeLedger(result, projectIdentity(cfg)); else parseExperienceLedger(result, projectIdentity(cfg));
  return { ledger: result, operation };
}
