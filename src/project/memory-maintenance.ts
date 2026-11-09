import {analyzeMaintenanceGroups} from "./maintenance-analysis";
import type {MaintenanceReviewInput,MaintenanceReviewControl} from "./maintenance-command-types";
/**
 * 记忆整理应用服务：只读取已建立索引与 K/X 账本，检测重复、失效及待结构化条件。
 * 提案、完整差异和人工审核独立保存，绝不调用普通记忆修订或写入权威账本。
 * Java 对照：一次项目锁内的 Application Service 协调只读 Repository 和提案 Repository。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { assertIndexedBaseline, fingerprint } from "./baseline";
import { bindEvidence, evidenceFingerprint, knowledgeIsCurrent, latestKnowledge,
  parseKnowledgeDraft, parseKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, experienceIsCurrent, latestExperiences,
  parseExperienceDraft, parseExperienceLedger, type ExperienceRevision } from "./experience-store";
import { eventAvailable, loadEvents, type EngineeringEvent } from "./events";
import { projectIdentity } from "./identity";
import { maintenanceGovernance } from "./scenario-config";
import { scenarioRuleSemanticHash } from "./scenario-rules";
import { memoryRecord } from "./memory-ledger";
import { hash, safeJoin, validateOutput, withProjectLock } from "./paths";
import { listMaintenanceProposals, loadMaintenanceProposal, maintenanceApprovalHash, maintenancePlanHash,
  parseMaintenanceProposal, saveMaintenanceProposal } from "./maintenance-store";
import type { MaintenanceAction, MaintenanceBaseline, MaintenanceDependency, MaintenanceGovernanceConfig, MaintenanceKind, MemoryAppliedOperation,
  MaintenancePlan, MaintenancePlanResult, MaintenanceProposal, MaintenanceProposalView, MaintenanceSource,
  ProjectConfig, ProjectIndex } from "./types";

/** 领域类型只在经过现有账本运行时校验后构造，不能由用户 JSON 强制转换。 */
type Entry = KnowledgeRevision | ExperienceRevision;
/** 同一批次只读快照；事件只用于实际引用，新增无关事件不参与提案摘要。 */
interface LedgerSnapshot { version: 1 | 2 | 3; ledgerHash: string; entries: Entry[]; events: EngineeringEvent[]; operations: MemoryAppliedOperation[] }
/** 已解析草稿和完整修订共用的只读依赖字段；新草稿没有旧锚点，不能伪造来源当前性。 */
interface DependencyRecord {
  evidence: string[];
  anchors?: { evidence: string; fingerprint: string }[];
  sourceEvents?: string[];
  eventAnchors?: { id: string; fingerprint: string }[];
  supersedes?: string[];
  conflicts?: string[];
}

/** 公开报告采用深副本；JSON 不拥有索引或账本修改权限。 */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** 集合比较固定顺序，但不改变正文中条件和步骤的原始顺序。 */
const sorted = (values: readonly string[]): string[] => [...new Set(values)].sort();
/** 有效相对引用中的仓库名称，缺失源码仍保留其旧作用域供失效审查。 */
const evidenceRepo = (reference: string): string => reference.startsWith("F:")
  ? reference.slice(2).split("/")[0]! : reference.slice(2).split(":")[0]!;
/** 完整修订引用保持类型、ID 和版本，不以标题重算历史 ID。 */
const ref = (kind: MaintenanceKind, entry: Entry): string => (kind === "knowledge" ? "K:" : "X:") + entry.id + ":" + entry.revision;

/**
 * 在写项目锁前检查输出祖先及本流程的固定路径，拒绝链接或目录联接。
 * @param cfg 已校验项目配置，输出仍须与源码范围分离。
 * @returns 无返回值；检查只读，不创建锁、提案目录或身份。
 * @throws 任一现存祖先或固定文件为链接时抛错，不沿链接写入项目锁。
 */
export function assertMaintenanceStorage(cfg: ProjectConfig): void {
  validateOutput(cfg.root, cfg.output);
  let current = path.resolve(cfg.output);
  for (;;) {
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error("记忆整理拒绝符号链接或目录联接输出路径"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const relative of ["index.json", ".project.lock", "knowledge/project-identity.json", "knowledge/domain.json",
    "knowledge/experiences.json", "knowledge/engineering-events.json", "knowledge/maintenance/proposals", "knowledge/maintenance/operations"]) safeJoin(cfg.output, relative);
}

/**
 * 有界读取固定账本文件；读取前后核对文件类型、身份、长度及修改时间。
 * @param file 已经安全路径检查的目标账本。
 * @param maximum 原始字节上限，读取量最多上限加一字节。
 * @returns 完整原字节，缺失文件为 null；不会先读任意大文件再做容量检查。
 * @throws 非普通文件、链接、超限或读取期间变化时抛错，不改写原文件。
 */
function ledgerBytes(file: string, maximum: number): Buffer | null {
  let before: fs.Stats;
  try { before = fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.size > maximum) throw new Error("整理账本必须是8MB以内的普通文件");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
      opened.mtimeMs !== before.mtimeMs) throw new Error("整理账本在读取前变化");
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(fd, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(fd), current = fs.lstatSync(file);
    if (size !== before.size || !current.isFile() || current.isSymbolicLink() ||
      after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) {
      throw new Error("整理账本在读取期间变化");
    }
    return buffer.subarray(0, size);
  } finally { fs.closeSync(fd); }
}

/**
 * 读取整理策略并拒绝未授权写提案的配置。
 * @param cfg 原始已校验项目配置。
 * @returns 已启用、本地分析的独立预算。
 * @throws 关闭开关或尚未支持的向量分析请求时抛错，不静默启用服务。
 */
function enabled(cfg: ProjectConfig): MaintenanceGovernanceConfig {
  const settings = maintenanceGovernance(cfg);
  if (!settings.enabled) throw new Error("记忆整理尚未启用；只读列表仍可使用");
  if (settings.useEmbedding) throw new Error("记忆整理 useEmbedding 尚未支持");
  return settings;
}

/**
 * 读取目标账本整体字节与已校验的最新条目。
 * @param cfg 项目配置，目标始终位于固定知识目录。
 * @param kind 唯一 K 或 X 类型。
 * @returns 原字节摘要、版本、最新条目与一次事件快照。
 * @throws 账本损坏、路径链接或容量无效时抛错，不覆盖原记录。
 */
function snapshot(cfg: ProjectConfig, kind: MaintenanceKind, withEvents = true): LedgerSnapshot {
  const file = safeJoin(cfg.output, kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json");
  const bytes = ledgerBytes(file, 8000000);
  const raw: unknown = bytes === null ? { version: 1, revisions: [] }
    : JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const ledger = kind === "knowledge" ? parseKnowledgeLedger(raw, projectIdentity(cfg)) : parseExperienceLedger(raw, projectIdentity(cfg));
  const entries: Entry[] = kind === "knowledge"
    ? latestKnowledge(ledger as ReturnType<typeof parseKnowledgeLedger>)
    : latestExperiences(ledger as ReturnType<typeof parseExperienceLedger>);
  return { version: ledger.version, ledgerHash: hash(bytes ?? Buffer.alloc(0)), entries,
    events: withEvents ? loadEvents(cfg) : [], operations: ledger.appliedOperations ?? [] };
}

/** 源码关联仓库用于 K 保守比较，X 使用明确集合，不能凭拟合并证据扩大范围。 */
export function maintenanceScope(kind: MaintenanceKind, entry: Entry): string[] {
  return kind === "experience" ? sorted((entry as ExperienceRevision).repositories) : sorted(entry.evidence.map(evidenceRepo));
}

/**
 * 取得当前真实文件或产物摘要，缺失和失效保留 null。
 * @param file 经 safeJoin 校验的固定来源路径。
 * @param maximum 单次允许读取的字节上限。
 * @returns 普通文件的 SHA-256；无法读取、链接或超限为 null。
 * @remarks 只读；null 是观察缺口，不能证明旧内容仍有效。
 */
function fileDigest(file: string, maximum: number): string | null {
  try {
    const bytes = ledgerBytes(file, maximum);
    return bytes === null ? null : hash(bytes);
  } catch { return null; }
}

/**
 * 获取 F 的实时内容和模式指纹，C 采用当前索引的完整提交指纹。
 * @param index 当前索引，只允许其中可定位的源码或提交。
 * @param cfg 扫描预算与源根边界。
 * @param reference 原 F/C 引用。
 * @returns 当前可核验摘要；缺失、链接或读取超限返回 null。
 */
function currentEvidence(index: ProjectIndex, cfg: ProjectConfig, reference: string): string | null {
  if (!reference.startsWith("F:")) return evidenceFingerprint(index, reference) ?? null;
  const file = index.files.find((entry) => "F:" + entry.id === reference);
  const repo = file && index.repositories.find((entry) => entry.id === file.repo);
  if (!file || !repo) return null;
  try {
    const target = safeJoin(repo.root, file.path);
    const digest = fileDigest(target, cfg.maxFileBytes);
    if (digest === null) return null;
    return hash(JSON.stringify([digest, file.mode === undefined ? undefined : fs.statSync(target).mode & 0o777]));
  } catch { return null; }
}

/**
 * 采集来源实际引用的依赖，不读取提案提供的任意本地路径。
 * @param index 已建立索引。
 * @param cfg 固定输出和扫描配置。
 * @param kind 目标类型。
 * @param entries 来源完整修订或已校验草稿，不含客户端可信标签。
 * @param all 最新账本条目，用于关系状态。
 * @param events 真实事件快照。
 * @returns 去重的来源、事件、产物与关系摘要，失效状态明确保留。
 */
function dependencies(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind,
  entries: readonly DependencyRecord[], all: readonly Entry[], events: readonly EngineeringEvent[]): MaintenanceDependency[] {
  const result = new Map<string, MaintenanceDependency>();
  const add = (value: MaintenanceDependency) => {
    const key = value.kind + ":" + value.reference;
    const previous = result.get(key);
    // 同组旧锚点不一致时取保守结论，不能让最后遍历的一份来源掩盖失效依赖。
    result.set(key, previous ? { ...value, available: previous.available && value.available } : value);
    if (result.size > 2000) throw new Error("整理单份来源或新草稿依赖超过2000；未写入提案");
  };
  for (const entry of entries) {
    for (const reference of entry.evidence) {
      const digest = currentEvidence(index, cfg, reference);
      const old = entry.anchors?.find((anchor) => anchor.evidence === reference)?.fingerprint;
      add({ kind: "evidence", reference, hash: digest, available: digest !== null && (old === undefined || digest === old) });
    }
    if (kind === "experience") for (const reference of entry.sourceEvents ?? []) {
      const event = events.find((value) => value.id === reference);
      const digest = event ? hash(JSON.stringify(event)) : null;
      const old = entry.eventAnchors?.find((anchor) => anchor.id === reference)?.fingerprint;
      add({ kind: "event", reference, hash: digest,
        available: !!event && eventAvailable(event, index, cfg) && (old === undefined || digest === old) });
      if (event?.artifact) {
        let digest: string | null = null;
        try { digest = fileDigest(safeJoin(cfg.output, event.artifact.path), 16000000); } catch { /* 真实旧事件路径失效。 */ }
        add({ kind: "artifact", reference: event.artifact.path, hash: digest,
          available: digest !== null && digest === event.artifact.hash });
      }
    }
    if (kind === "knowledge") for (const id of [...(entry.supersedes ?? []), ...(entry.conflicts ?? [])]) {
      const target = all.find((value) => value.id === id);
      add({ kind: "relation", reference: "K:" + id, hash: target ? hash(JSON.stringify(target)) : null, available: !!target });
    }
  }
  return [...result.values()].sort((a, b) => (a.kind + ":" + a.reference).localeCompare(b.kind + ":" + b.reference));
}

/** 原有有效性与实时来源都须一致；当前性不代替人工 accepted 决定。 */
function entryCurrent(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind, entry: Entry, data: LedgerSnapshot): boolean {
  const original = kind === "knowledge" ? knowledgeIsCurrent(entry as KnowledgeRevision, index)
    : experienceIsCurrent(entry as ExperienceRevision, index, cfg, data.events);
  return original && dependencies(index, cfg, kind, [entry], data.entries, data.events)
    .filter((value) => value.kind !== "relation").every((value) => value.available);
}

/** 复制原完整修订作差异预览，不能把摘要或相似标题当成完整来源。 */
function source(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind, entry: Entry, data: LedgerSnapshot): MaintenanceSource {
  return { reference: ref(kind, entry), contentHash: hash(JSON.stringify(entry)), current: entryCurrent(index, cfg, kind, entry, data),
    record: copy(entry) as unknown as Record<string, unknown> };
}

/** 正文只统一换行，保留大小写、首尾及内部空白，避免代码或 YAML 缩进被误判等价。 */
const prose = (value: string): string => value.replace(/\r\n/g, "\n");

/**
 * 计算严格重复分桶键，缺少已审核结构化规则时不宣称等价。
 * @param kind 目标账本类型。
 * @param entry 已校验的来源条目。
 * @returns 同类、同范围、同规则与同正文的摘要；legacy 返回 null。
 */
export function maintenanceDuplicateKey(kind: MaintenanceKind, entry: Entry): string | null {
  if (!entry.scenarioRule) return null;
  const content = kind === "knowledge" ? {
    kind: (entry as KnowledgeRevision).kind, applicability: (entry as KnowledgeRevision).applicability ?? "current",
    statement: prose((entry as KnowledgeRevision).statement), uncertainties: (entry as KnowledgeRevision).uncertainties.map(prose),
  } : {
    problem: prose((entry as ExperienceRevision).problem), solution: prose((entry as ExperienceRevision).solution),
    conditions: (entry as ExperienceRevision).conditions.map(prose), contraindications: (entry as ExperienceRevision).contraindications.map(prose),
  };
  return hash(JSON.stringify({ kind, scope: maintenanceScope(kind, entry), rule: scenarioRuleSemanticHash(entry.scenarioRule), content }));
}

/**
 * 从明确 survivor 构造完整草稿，保持原规则/作用域并显示拟吸收来源。
 * @param kind 同类目标类型。
 * @param sources 已证明严格重复的完整修订。
 * @param survivorId 人审将明确确认的保留 ID。
 * @returns 不含系统身份、审核、锚点或 operationId 的完整拟修改草稿。
 */
function mergedDraft(kind: MaintenanceKind, sources: readonly Entry[], survivorId: string): Record<string, unknown> {
  const survivor = sources.find((entry) => entry.id === survivorId);
  if (!survivor) throw new Error("保留 ID 必须属于提案来源");
  const evidence = sorted(sources.flatMap((entry) => entry.evidence));
  if (kind === "knowledge") {
    const draft = parseKnowledgeDraft(survivor);
    return { ...draft, evidence,
      supersedes: sorted([...sources.flatMap((entry) => (entry as KnowledgeRevision).supersedes ?? []), ...sources.filter((entry) => entry.id !== survivorId).map((entry) => entry.id)]).filter((id) => id !== survivorId),
      conflicts: sorted(sources.flatMap((entry) => (entry as KnowledgeRevision).conflicts ?? [])).filter((id) => id !== survivorId) };
  }
  const draft = parseExperienceDraft(survivor);
  return { ...draft, evidence, sourceEvents: sorted(sources.flatMap((entry) => (entry as ExperienceRevision).sourceEvents)) };
}

/**
 * 保守检查合并或重新验证后仍须保留的知识关系，不凭正文相同撤销冲突。
 * @param kind 唯一账本类型，X 当前不开放知识关系。
 * @param entries 原始来源，内部冲突或替代必须保留为人工阻断。
 * @param survivorId 精确重复的人审保留 ID，其他动作使用单份来源 ID。
 * @param draft 拟修改的完整草稿，尚未应用。
 * @param all 最新目标账本记录，用于已存在目标与循环核对。
 * @returns 有界阻断数组；不会修改关系或权威记录。
 */
function relationErrors(kind: MaintenanceKind, entries: readonly Entry[], survivorId: string,
  draft: DependencyRecord, all: readonly Entry[]): string[] {
  if (kind !== "knowledge") return [];
  const ids = new Set(entries.map((entry) => entry.id));
  const errors: string[] = [];
  if (entries.length > 1 && entries.some((entry) => [...((entry as KnowledgeRevision).supersedes ?? []),
    ...((entry as KnowledgeRevision).conflicts ?? [])].some((id) => ids.has(id)))) {
    errors.push("来源之间已有替代或冲突关系，不能按重复正文直接合并；请先另行人工解决关系并重新分析");
  }
  const targets = new Map(all.map((entry) => [entry.id, entry as KnowledgeRevision]));
  if ([...(draft.supersedes ?? []), ...(draft.conflicts ?? [])].some((id) => id === survivorId || !targets.has(id))) {
    errors.push("知识关系必须指向其他已存在条目");
  }
  const seen = new Set<string>();
  const pending = [...(draft.supersedes ?? [])];
  while (pending.length) {
    const id = pending.pop()!;
    if (id === survivorId) { errors.push("知识替代关系不能形成循环"); break; }
    if (seen.has(id)) continue;
    seen.add(id);
    pending.push(...(targets.get(id)?.supersedes ?? []));
  }
  return sorted(errors);
}

/** 影响只描述未来候选资格，提案生成或批准不会使这些记忆立即退出/进入召回。 */
function impact(kind: MaintenanceKind, action: MaintenancePlan["action"], entries: readonly Entry[], survivorId: string | null): MaintenancePlan["impact"] {
  const references = entries.map((entry) => ref(kind, entry));
  return { retained: action === "exact-duplicate" ? references.filter((_value, i) => entries[i]!.id === survivorId) : references,
    retired: action === "exact-duplicate" ? references.filter((_value, i) => entries[i]!.id !== survivorId) : [],
    potentiallyReselected: action === "revalidate" ? references.filter((_value, i) => entries[i]!.lifecycle !== "archived") : [],
    relations: kind === "knowledge" ? sorted(entries.flatMap((entry) => [
      ...((entry as KnowledgeRevision).supersedes ?? []).map((id) => "supersedes:K:" + id),
      ...((entry as KnowledgeRevision).conflicts ?? []).map((id) => "conflicts:K:" + id),
    ])) : [] };
}

/**
 * 构造本批次一份固定基线计划。
 * @param index 当前完整索引。
 * @param cfg 项目配置。
 * @param kind 唯一目标账本。
 * @param action 检测动作。
 * @param entries 来源修订，最多20份。
 * @param data 初次账本快照。
 * @returns 完整、尚待人审的计划，不绑定新锚点或写入权威记录。
 */
function plan(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind, action: MaintenancePlan["action"],
  entries: Entry[], data: LedgerSnapshot): MaintenancePlan {
  const sources = entries.map((entry) => source(index, cfg, kind, entry, data));
  const survivorId = action === "exact-duplicate" ? entries[0]!.id : null;
  const baseline: MaintenanceBaseline = { ledgerHash: data.ledgerHash, ledgerVersion: data.version, indexHash: fingerprint(index),
    dependencies: dependencies(index, cfg, kind, entries, data.entries, data.events) };
  const draft = action === "exact-duplicate" ? mergedDraft(kind, entries, survivorId!) : null;
  return { kind, action, sources, baseline, survivorId,
    proposedDraft: draft,
    proposedDependencies: draft === null ? [] : dependencies(index, cfg, kind,
      [draft as unknown as DependencyRecord], data.entries, data.events),
    scope: maintenanceScope(kind, entries[0]!),
    rationale: action === "exact-duplicate" ? "正文、类型、时间定位、仓库范围和结构化规则的保守比较一致；需要人工确认保留 ID 和完整内容。"
      : action === "revalidate" ? "源代码、事件或产物与原修订依据不一致；必须人工重新核对完整内容，不能仅更新哈希。"
        : "缺少可执行结构化规则；旧文字条件不能自动证明本次适用，请人工补充完整条件映射。",
    validationErrors: draft === null ? ["需要人工修订完整新草稿"] : relationErrors(kind, entries, survivorId!,
      draft as unknown as DependencyRecord, data.entries),
    impact: impact(kind, action, entries, survivorId) };
}

/**
 * 重新比较计划与当前来源，不更新任何已批准基线。
 * @param index 当前索引。
 * @param cfg 项目配置。
 * @param proposal 已由提案 Repository 校验的完整历史。
 * @param liveReason 源码实时检查的可选失败原因。
 * @returns 完整预览；任何基线变化优先显示 obsolete。
 */
export function inspectMaintenanceProposal(index: ProjectIndex, cfg: ProjectConfig, proposal: MaintenanceProposal, liveReason?: string): MaintenanceProposalView {
  assertMaintenanceStorage(cfg);
  proposal = parseMaintenanceProposal(proposal, projectIdentity(cfg));
  const latest = proposal.revisions.at(-1)!;
  const initial = latest.plan;
  const receiptData = snapshot(cfg, initial.kind, false);
  const applied = receiptData.operations.find((operation) => operation.proposalRef === `M:${proposal.id}:${latest.revision}`);
  if (applied) {
    const accepted = proposal.reviews.find((entry) => entry.revision === latest.revision && entry.decision === "accept");
    if (applied.planHash !== latest.planHash || applied.approvalHash !== accepted?.approvalHash) {
      throw new Error("权威回执与提案批准绑定不一致，不能猜测 applied 状态");
    }
    return { proposal: copy(proposal), latest: copy(latest), state: "applied", appliedOperation: copy(applied),
      freshness: { current: false, reasons: ["计划已按权威账本回执应用；旧基线仅作历史，不再可重复批准"] } };
  }
  const data = snapshot(cfg, initial.kind);
  const reasons: string[] = [];
  if (proposal.projectId !== projectIdentity(cfg)) reasons.push("项目身份已变化");
  if (liveReason) reasons.push(liveReason);
  if (initial.baseline.ledgerHash !== data.ledgerHash || initial.baseline.ledgerVersion !== data.version) reasons.push("目标账本整体字节或版本已变化");
  if (initial.baseline.indexHash !== fingerprint(index)) reasons.push("源码或历史索引基线已变化");
  const actual: Entry[] = [];
  for (const item of initial.sources) {
    const entry = data.entries.find((value) => ref(initial.kind, value) === item.reference);
    if (!entry || hash(JSON.stringify(entry)) !== item.contentHash) reasons.push("来源完整修订已变化或不再是最新修订：" + item.reference);
    else {
      if (item.current !== entryCurrent(index, cfg, initial.kind, entry, data)) reasons.push("来源当前性结论已变化：" + item.reference);
      actual.push(entry);
    }
  }
  const current = dependencies(index, cfg, initial.kind, actual, data.entries, data.events);
  if (JSON.stringify(current) !== JSON.stringify(initial.baseline.dependencies)) reasons.push("来源证据、事件、产物或关系摘要已变化");
  const proposed = initial.proposedDraft === null ? [] : dependencies(index, cfg, initial.kind,
    [initial.proposedDraft as unknown as DependencyRecord], data.entries, data.events);
  if (JSON.stringify(proposed) !== JSON.stringify(initial.proposedDependencies)) reasons.push("拟修改草稿引用的新证据、事件、产物或关系摘要已变化");
  const review = proposal.reviews.find((entry) => entry.revision === latest.revision);
  return { proposal: copy(proposal), latest: copy(latest),
    state: reasons.length ? "obsolete" : review ? review.decision === "accept" ? "approved" : "rejected" : "pending_review",
    freshness: { current: reasons.length === 0, reasons: sorted(reasons) } };
}

/** 手工动作的唯一字段清单，抽取原始字节语义，不能通过草稿规范化顺带修改正文。 */
const manualFields = (kind: MaintenanceKind): string[] => kind === "knowledge"
  ? ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "lifecycle", "scenarioRule"]
  : ["title", "problem", "conditions", "solution", "contraindications", "repositories", "sourceEvents", "evidence", "lifecycle", "scenarioRule"];
const manualActions: MaintenanceAction[] = ["supersede", "conflict", "remove-relation", "archive", "restore"];
const relationActions: MaintenanceAction[] = ["supersede", "conflict", "remove-relation"];

/**
 * 仅编译明确的关系或生命周期差异，保留正文、原规则与所有未修改字段。
 * @param original 来源及固定动作已经过提案结构校验的计划。
 * @returns 系统字段剔除后的完整原文草稿，不把 candidate/rejected 转成 accepted。
 * @throws 关系动作缺失明确目标时抛错；本函数不写账本或刷新锚点。
 * @remarks Java 对照：纯领域命令映射，不复用通用 accept 的决定策略。
 */
function manualDraft(original: MaintenancePlan): Record<string, unknown> {
  const first = original.sources[0]!.record;
  const draft = Object.fromEntries(manualFields(original.kind).filter((field) => Object.hasOwn(first, field))
    .map((field) => [field, copy(first[field])])) as Record<string, unknown>;
  if (original.action === "archive" || original.action === "restore") {
    draft.lifecycle = original.action === "archive" ? "archived" : "active";
  } else {
    const change = original.relationChange;
    if (!change) throw new Error("关系动作缺少明确 relationChange");
    const previous = (draft[change.relation] as string[] | undefined) ?? [];
    draft[change.relation] = change.enabled ? [...previous, change.targetId] : previous.filter((id) => id !== change.targetId);
  }
  return draft;
}

/**
 * 核验手工动作保持原决定、正文、规则及范围，并按动作判断依据是否需要当前有效。
 * @param index 已建立索引，不授予任何任务场景 matched 结论。
 * @param cfg 项目配置。
 * @param original 带完整来源的固定计划，不能改动作或重新绑定来源。
 * @param raw 审核或应用时拟提交的完整草稿。
 * @returns 保留原差异与固定依赖的新计划，阻断明确列出。
 * @throws 草稿包含额外改变、跨种类/范围或不合法字段时抛错。
 */
function validateManualPlan(index: ProjectIndex, cfg: ProjectConfig, original: MaintenancePlan, raw: unknown): MaintenancePlan {
  if (!memoryRecord(raw)) throw new Error("手工整理动作需要完整草稿");
  const expected = manualDraft(original);
  if (maintenancePlanHash(raw as unknown as MaintenancePlan) !== maintenancePlanHash(expected as unknown as MaintenancePlan)) {
    throw new Error("关系和生命周期动作只能修改明确字段，必须保留原正文、规则、范围及其他关系");
  }
  if (original.kind === "knowledge") parseKnowledgeDraft(raw); else parseExperienceDraft(raw);
  const entries = original.sources.map((item) => item.record as unknown as Entry);
  const first = entries[0]!;
  const data = snapshot(cfg, original.kind);
  const errors: string[] = [];
  if (original.baseline.ledgerVersion === 1) errors.push("新增整理修订前需要显式迁移 v2 并重新分析");
  if (relationActions.includes(original.action)) {
    const target = entries[1] as KnowledgeRevision;
    const owner = first as KnowledgeRevision;
    if (original.kind !== "knowledge" || !target || owner.kind !== target.kind ||
      (owner.applicability ?? "current") !== (target.applicability ?? "current") ||
      JSON.stringify(maintenanceScope("knowledge", owner)) !== JSON.stringify(maintenanceScope("knowledge", target)) ||
      JSON.stringify(maintenanceScope("knowledge", owner)) !== JSON.stringify(original.scope)) {
      throw new Error("关系只支持同类知识、相同历史定位及保守相同仓库范围");
    }
    const change = original.relationChange!;
    const previous = owner[change.relation] ?? [];
    if (previous.includes(target.id) === change.enabled) errors.push("关系已经处于拟提交状态，不能制造无变化的应用");
    if (change.enabled && !entries.every((entry) => entryCurrent(index, cfg, original.kind, entry, data))) {
      errors.push("添加关系需要核对两份来源的当前有效依据；失效内容先 revalidate");
    }
    errors.push(...relationErrors("knowledge", [first], first.id, expected as unknown as DependencyRecord, data.entries));
  } else {
    if (original.action === "archive" && first.lifecycle === "archived") errors.push("来源已经归档");
    if (original.action === "restore") {
      if (first.lifecycle !== "archived") errors.push("restore 仅恢复已归档来源");
      if (first.decision === "accepted" && !entryCurrent(index, cfg, original.kind, first, data)) {
        errors.push("accepted 恢复前须验证当前依据；stale 来源应先 revalidate，再另行 restore");
      }
    }
  }
  const proposedDependencies = dependencies(index, cfg, original.kind, [expected as unknown as DependencyRecord], data.entries, data.events);
  return { ...copy(original), proposedDraft: expected, proposedDependencies, validationErrors: sorted(errors) };
}

/**
 * 创建一份显式关系/生命周期预览，不用相似度生成手工动作。
 * @param index 当前索引。
 * @param cfg 已授权本地整理配置。
 * @param kind 唯一账本种类。
 * @param action 必须明确的手工动作。
 * @param entries 来源第一项是持有者，关系第二项是目标。
 * @param data 当前只读账本快照。
 * @param relation 撤销动作明确指出的关系字段。
 * @returns 完整计划，尚需本地人工批准，不改权威账本。
 */
function manualPlan(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind, action: MaintenanceAction,
  entries: Entry[], data: LedgerSnapshot, relation?: "supersedes" | "conflicts"): MaintenancePlan {
  const sources = entries.map((entry) => source(index, cfg, kind, entry, data));
  const references = sources.map((item) => item.reference);
  const relationChange = relationActions.includes(action) ? {
    relation: action === "supersede" ? "supersedes" as const : action === "conflict" ? "conflicts" as const : relation!,
    targetId: entries[1]!.id, enabled: action !== "remove-relation",
  } : undefined;
  const value: MaintenancePlan = { kind, action, sources,
    baseline: { ledgerHash: data.ledgerHash, ledgerVersion: data.version, indexHash: fingerprint(index),
      dependencies: dependencies(index, cfg, kind, entries, data.entries, data.events) },
    survivorId: null, proposedDraft: null, proposedDependencies: [], scope: maintenanceScope(kind, entries[0]!),
    rationale: "显式人工动作；仅修改已展示关系或生命周期，原内容决定、正文、规则及锚点保持。应用一份可能使同批其他提案过期，请重新分析。",
    validationErrors: [], ...(relationChange ? { relationChange } : {}),
    impact: { retained: action === "archive" ? [] : references,
      retired: action === "archive" ? [references[0]!] : action === "supersede" || action === "conflict" ? [references[1]!] : [],
      potentiallyReselected: action === "restore" ? [references[0]!] : action === "remove-relation" ? references : [],
      relations: relationChange ? [`${relationChange.enabled ? "添加" : "撤销"} ${relationChange.relation}:K:${relationChange.targetId}；重新入选仍经过原有全部门禁`] : [] } };
  // retained 和 retired 不得重叠；目标保留历史并在关系动作中退出资格。
  if (action === "supersede" || action === "conflict") {
    if (entries[0]!.decision !== "accepted") { value.impact.retained = references; value.impact.retired = []; }
    else if (action === "conflict" && entries[1]!.decision === "accepted") { value.impact.retained = []; value.impact.retired = references; }
    else value.impact.retained = [references[0]!];
  }
  return validateManualPlan(index, cfg, value, manualDraft(value));
}

/**
 * 在调用者已持项目锁时，按完整修订引用构造一份原生确定性计划；本函数不写文件、不取嵌套锁。
 * 演进建议只能指定已有候选，不能提供可信正文、资格或拟合并草稿。
 * @param input 精确且有顺序的原生组；对全范围重新分组后必须完全一致，不能截取半组。
 * @returns 与普通 maintenance-plan 使用同一 plan/source/dependencies 生成的待审核计划。
 */
export function buildMaintenancePlanForReferences(index:ProjectIndex,cfg:ProjectConfig,
  input:{kind:MaintenanceKind;action:"revalidate"|"exact-duplicate"|"structure-conditions";references:string[];scope?:string}):MaintenancePlan{
  assertMaintenanceStorage(cfg);const settings=enabled(cfg);
  if(!["knowledge","experience"].includes(input.kind)||!["revalidate","exact-duplicate","structure-conditions"].includes(input.action)||
    !input.references.length||input.references.length>20||new Set(input.references).size!==input.references.length||
    input.references.some(value=>!new RegExp(`^${input.kind==="knowledge"?"K":"X"}:[a-f0-9]{24}:[1-9][0-9]{0,8}$`).test(value))||
    input.scope!==undefined&&!index.repositories.some(repo=>repo.id===input.scope))throw new Error("演进转换需要合法完整原生来源");
  const data=snapshot(cfg,input.kind),entries=data.entries.filter(entry=>input.scope===undefined||maintenanceScope(input.kind,entry).every(repo=>repo===input.scope));
  const analysis=analyzeMaintenanceGroups(entries,{action:input.action},settings,entry=>entryCurrent(index,cfg,input.kind,entry,data),entry=>maintenanceDuplicateKey(input.kind,entry));
  const group=analysis.groups.find(group=>JSON.stringify(group.entries.map(entry=>ref(input.kind,entry)))===JSON.stringify(input.references));
  if(!group)throw new Error("演进建议的原生完整分组已变化或不再符合维护条件");
  return plan(index,cfg,input.kind,input.action,group.entries,data);
}

/**
 * 从完整最新修订构造明确的手工关系/生命周期计划。只读，不写提案，不重新获取调用方持有的锁。
 * 普通 CLI 和演进关系意图复用 manualPlan 的来源、草稿、影响和全部原生检查。
 * @param input 有序来源，第一项持有关系；关系第二项为目标，撤销必须明确字段。
 */
export function buildManualMaintenancePlanForReferences(index:ProjectIndex,cfg:ProjectConfig,
  input:{kind:MaintenanceKind;action:"supersede"|"conflict"|"remove-relation"|"archive"|"restore";references:string[];scope?:string;relation?:"supersedes"|"conflicts"}):MaintenancePlan{
  assertMaintenanceStorage(cfg);const settings=enabled(cfg),isRelation=relationActions.includes(input.action);
  if(!manualActions.includes(input.action)||!["knowledge","experience"].includes(input.kind)||input.references.length!==(isRelation?2:1)||new Set(input.references).size!==input.references.length||
    input.references.some(value=>!new RegExp(`^${input.kind==="knowledge"?"K":"X"}:[a-f0-9]{24}:[1-9][0-9]{0,8}$`).test(value))||isRelation&&input.kind!=="knowledge"||
    (input.action==="remove-relation"?!["supersedes","conflicts"].includes(input.relation??""):input.relation!==undefined)||input.scope!==undefined&&!index.repositories.some(repo=>repo.id===input.scope))throw new Error("手工计划需要明确完整来源及合法动作");
  const data=snapshot(cfg,input.kind),entries=data.entries.filter(entry=>input.scope===undefined||maintenanceScope(input.kind,entry).every(repo=>repo===input.scope));
  if(entries.length>settings.maxEntries)throw new Error("整理条目超过 maxEntries；未写入提案");
  const sources=input.references.map(reference=>{const entry=entries.find(entry=>ref(input.kind,entry)===reference);if(!entry)throw new Error("手工计划来源或目标不再是范围内最新修订");return entry;});
  return manualPlan(index,cfg,input.kind,input.action,sources,data,input.relation);
}

/**
 * 生成三类有界整理提案，所有容量检查通过后才写独立文件。
 * @param index 已建立索引，本流程不自动刷新或创建工程事件。
 * @param cfg 整理开关、预算与固定输出目录。
 * @param options 唯一账本及可选单仓库 ID，不能是路径或并集。
 * @returns 完整预览、扫描数量及真实比较次数。
 * @throws 基线过期、未启用、超预算或独立提案存储错误时抛错，不修改 K/X。
 */
export async function planMemoryMaintenance(index: ProjectIndex, cfg: ProjectConfig,
  options: { kind: MaintenanceKind; scope?: string; action?: MaintenanceAction; id?: string;
    targetId?: string; relation?: "supersedes" | "conflicts" }): Promise<MaintenancePlanResult> {
  assertMaintenanceStorage(cfg);
  const settings = enabled(cfg);
  if (!memoryRecord(options) || Object.keys(options).some((key) => !["kind", "scope", "action", "id", "targetId", "relation"].includes(key)) ||
    !["knowledge", "experience"].includes(options.kind)) throw new Error("整理计划需要唯一 knowledge 或 experience 类型");
  if (options.action !== undefined && !["exact-duplicate", "revalidate", "structure-conditions", ...manualActions].includes(options.action)) throw new Error("非法整理 action");
  if (options.id !== undefined && (!options.action || typeof options.id !== "string" || !/^[a-f0-9]{24}$/.test(options.id))) throw new Error("来源 id 必须随显式 action 提交且为24位条目ID");
  const manual = options.action !== undefined && manualActions.includes(options.action);
  const relationAction = options.action !== undefined && relationActions.includes(options.action);
  if (manual && options.id === undefined) throw new Error("手工整理动作需要明确来源 id");
  if (relationAction) {
    if (options.kind !== "knowledge" || typeof options.targetId !== "string" || !/^[a-f0-9]{24}$/.test(options.targetId) || options.targetId === options.id) {
      throw new Error("知识关系需要不同的明确 targetId，仅支持 K");
    }
    if (options.action === "remove-relation" ? !["supersedes", "conflicts"].includes(options.relation ?? "") : options.relation !== undefined) throw new Error("relation 仅用于 remove-relation，且必须明确 supersedes 或 conflicts");
  } else if (options.targetId !== undefined || options.relation !== undefined) throw new Error("非关系动作不能附带 targetId 或 relation");
  if (options.scope !== undefined && !index.repositories.some((repo) => repo.id === options.scope)) throw new Error("整理 scope 需要已索引单仓库 ID");
  const configuration = hash(JSON.stringify(cfg));
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const data = snapshot(cfg, options.kind);
    const entries = data.entries.filter((entry) => options.scope === undefined ||
      maintenanceScope(options.kind, entry).every((repo) => repo === options.scope));
    if (entries.length > settings.maxEntries) throw new Error("整理条目超过 maxEntries；请缩小范围，未写入任何提案");
    let plans: MaintenancePlan[] = [];
    let pairs = 0;
    if (manual) {
      const owner = entries.find(entry => entry.id === options.id);
      const target = relationAction ? entries.find(entry => entry.id === options.targetId) : undefined;
      if (!owner || (relationAction && !target)) throw new Error("明确来源或目标不存在于所选范围");
      plans.push(buildManualMaintenancePlanForReferences(index,cfg,{kind:options.kind,action:options.action as "supersede"|"conflict"|"remove-relation"|"archive"|"restore",references:(target?[owner,target]:[owner]).map(entry=>ref(options.kind,entry)),...(options.scope?{scope:options.scope}:{}),...(options.relation?{relation:options.relation}:{})}));
    } else {
      const analysis=analyzeMaintenanceGroups(entries,options,settings,entry=>entryCurrent(index,cfg,options.kind,entry,data),entry=>maintenanceDuplicateKey(options.kind,entry));
      pairs=analysis.pairs;plans=analysis.groups.map(group=>plan(index,cfg,options.kind,group.action,group.entries,data));
    }
    if(plans.length>settings.maxProposals)throw new Error("整理提案超过 maxProposals；未写入任何提案");
    const now = new Date().toISOString();
    const proposals: MaintenanceProposal[] = plans.map((value) => ({
      version: 1, id: randomUUID().replace(/-/g, ""), projectId: projectIdentity(cfg),
      revisions: [{ revision: 1, createdAt: now, plan: value, planHash: maintenancePlanHash(value) }], reviews: [],
    }));
    // 单个文件容量与整个批次数量都在首次写入前检查，不以部分成功掩盖预算不足。
    for (const proposal of proposals) parseMaintenanceProposal(proposal, projectIdentity(cfg));
    if (listMaintenanceProposals(cfg).length + proposals.length > 1000) throw new Error("独立提案总数超过1000；未写入任何提案");
    await assertIndexedBaseline(index, cfg);
    if (configuration !== hash(JSON.stringify(cfg))) throw new Error("整理配置在分析期间变化");
    for (const proposal of proposals) if (!inspectMaintenanceProposal(index, cfg, proposal).freshness.current) throw new Error("整理来源在分析期间变化；未写入任何提案");
    for (const proposal of proposals) saveMaintenanceProposal(cfg, proposal);
    return { proposals: proposals.map((proposal) => inspectMaintenanceProposal(index, cfg, proposal)), scanned: entries.length, pairs };
  });
}

/**
 * 查看完整提案与当前状态，关闭整理时仍允许列表。
 * @param index 当前保存索引，过期时显示 obsolete，不自动建立新索引。
 * @param cfg 固定输出与项目身份配置。
 * @param id 可选32位提案标识。
 * @returns 重新计算当前性的完整预览，不把持久化标签视为授权。
 * @throws 提案或权威账本损坏、路径无效时抛错。
 */
export async function listMemoryMaintenance(index: ProjectIndex, cfg: ProjectConfig, id?: string): Promise<MaintenanceProposalView[]> {
  assertMaintenanceStorage(cfg);
  return withProjectLock(cfg.output, async () => {
    let liveReason: string | undefined;
    try { await assertIndexedBaseline(index, cfg); } catch { liveReason = "实时源码或已建立索引已变化"; }
    const selected = id === undefined ? listMaintenanceProposals(cfg) : [loadMaintenanceProposal(cfg, id)];
    if (selected.some((proposal) => proposal === null)) throw new Error("整理提案不存在");
    return selected.map((proposal) => inspectMaintenanceProposal(index, cfg, proposal!, liveReason));
  });
}

/**
 * 验证人工完整草稿，只保留合法正文和治理字段，不接收系统身份或证据锚点。
 * @param index 当前已复核索引。
 * @param cfg 固定项目配置。
 * @param original 原计划，来源、范围与初次基线不可改写。
 * @param raw 人工提供的完整 JSON 草稿。
 * @param survivorId 精确重复的可选新保留 ID。
 * @returns 不放宽原结构化规则和范围的独立新计划。
 * @throws 未知字段、缺失证据、条件放宽或新范围/关系越界时抛错。
 */
function revisePlan(index: ProjectIndex, cfg: ProjectConfig, original: MaintenancePlan,
  raw: unknown, survivorId?: string): MaintenancePlan {
  if (manualActions.includes(original.action)) {
    if (survivorId !== undefined) throw new Error("survivorId 只用于精确重复提案");
    return validateManualPlan(index, cfg, original, raw);
  }
  if (!memoryRecord(raw)) throw new Error("整理 revise 需要完整草稿");
  const fields = original.kind === "knowledge"
    ? ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "lifecycle", "scenarioRule"]
    : ["title", "problem", "conditions", "solution", "contraindications", "repositories", "sourceEvents", "evidence", "lifecycle", "scenarioRule"];
  if (Object.keys(raw).some((key) => !fields.includes(key))) throw new Error("整理草稿包含未知或系统授权字段");
  if (original.action !== "exact-duplicate" && survivorId !== undefined) throw new Error("survivorId 只用于精确重复提案");
  const selected = survivorId ?? original.survivorId;
  if (original.action === "exact-duplicate" && !original.sources.some((entry) => entry.record.id === selected)) throw new Error("保留 ID 不属于来源");
  const parsed = original.kind === "knowledge" ? parseKnowledgeDraft(raw) : parseExperienceDraft(raw);
  const entries = original.sources.map((entry) => entry.record as unknown as Entry);
  const anchor = original.action === "exact-duplicate" ? entries.find((entry) => entry.id === selected)! : entries[0]!;
  if ((parsed.lifecycle ?? "active") !== (anchor.lifecycle ?? "active")) throw new Error("正文整理必须保留原生命周期；归档和恢复需显式动作");
  if (original.kind === "knowledge") {
    const k = parsed as ReturnType<typeof parseKnowledgeDraft>; const old = anchor as KnowledgeRevision;
    if (k.kind !== old.kind || (k.applicability ?? "current") !== (old.applicability ?? "current")) throw new Error("整理不能改变知识种类或历史定位");
    const actualScope = sorted(k.evidence.map(evidenceRepo));
    if (JSON.stringify(actualScope) !== JSON.stringify(original.scope)) throw new Error("整理草稿不能扩大或改变仓库范围");
    if (k.applicability !== "historical" && !k.evidence.some((reference) => reference.startsWith("F:"))) {
      throw new Error("当前知识需要当前源码依据，不能借整理改为仅有历史提交");
    }
    bindEvidence(index, k.evidence);
    const required = original.action === "exact-duplicate" ? mergedDraft(original.kind, entries, selected!) : parseKnowledgeDraft(old);
    for (const field of ["supersedes", "conflicts"] as const) {
      if (JSON.stringify(sorted(k[field] ?? [])) !== JSON.stringify(sorted((required[field] as string[] | undefined) ?? []))) throw new Error("整理草稿不能撤销、扩大或隐藏已有关系");
    }
  } else {
    const x = parsed as ReturnType<typeof parseExperienceDraft>; const old = anchor as ExperienceRevision;
    if (JSON.stringify(sorted(x.repositories)) !== JSON.stringify(original.scope)) throw new Error("整理经验不能扩大或改变仓库范围");
    if (JSON.stringify(x.conditions) !== JSON.stringify(old.conditions) || JSON.stringify(x.contraindications) !== JSON.stringify(old.contraindications)) {
      throw new Error("首版整理保留文字条件与反例，不能借正文修订丢失适用边界");
    }
    bindExperience(x, index, cfg);
  }
  if (anchor.scenarioRule && (!parsed.scenarioRule ||
    scenarioRuleSemanticHash(anchor.scenarioRule) !== scenarioRuleSemanticHash(parsed.scenarioRule))) throw new Error("首版整理不能放宽或替换已有结构化规则");
  if (original.action === "structure-conditions" && parsed.scenarioRule?.mode !== "conditions") throw new Error("结构化条件需要完整 conditions 规则，不能自动授予 scope-only");
  if (original.action === "exact-duplicate") {
    if (maintenanceDuplicateKey(original.kind, anchor) === null || entries.some((entry) => entry.decision !== "accepted" || entry.lifecycle === "archived" ||
      maintenanceDuplicateKey(original.kind, entry) !== maintenanceDuplicateKey(original.kind, anchor))) throw new Error("精确重复来源不再满足同类同范围同规则和保守正文比较");
    if (entries.some((entry) => entry.evidence.some((reference) => !parsed.evidence.includes(reference)))) throw new Error("精确合并必须保留所有来源的有效依据");
    if (original.kind === "experience" && entries.some((entry) => (entry as ExperienceRevision).sourceEvents
      .some((id) => !(parsed as ReturnType<typeof parseExperienceDraft>).sourceEvents.includes(id)))) throw new Error("精确合并必须保留所有来源事件");
  }
  const data = snapshot(cfg, original.kind);
  const proposedDependencies = dependencies(index, cfg, original.kind, [parsed], data.entries, data.events);
  if (proposedDependencies.some((dependency) => !dependency.available)) throw new Error("拟修改草稿仍引用失效证据、事件、产物或关系");
  const errors = relationErrors(original.kind, entries, selected ?? anchor.id, parsed, data.entries);
  if (original.baseline.ledgerVersion === 1) errors.push("新增结构化或整理修订前需要显式迁移 v2 并重新分析");
  return { ...copy(original), survivorId: selected, proposedDraft: copy(parsed) as unknown as Record<string, unknown>,
    proposedDependencies,
    rationale: "人工完整修订；保留初次来源、范围、规则及依赖基线。",
    validationErrors: errors,
    impact: impact(original.kind, original.action, entries, selected) };
}

/**
 * 在已持项目锁的批准/应用流程中重新核验完整计划，不更新来源基线或偷偷修复阻断。
 * @param index 当前已建立索引，调用方先执行实时源码基线复核。
 * @param cfg 固定项目配置。
 * @param plan 已经过提案 Repository 严格解析的计划。
 * @returns 无返回值；全部业务校验和固定新依赖一致时才可编译。
 * @throws 无完整草稿、仍有阻断、动作字段变更或当前新依据不同于批准时抛错。
 * @remarks Java 对照：无锁领域校验方法，应用服务只取一次锁，不调用普通 review。
 */
export function validateMaintenancePlan(index: ProjectIndex, cfg: ProjectConfig, plan: MaintenancePlan): void {
  assertMaintenanceStorage(cfg);
  if (plan.proposedDraft === null || plan.validationErrors.length) throw new Error("计划仍有未解决阻断，先 revise 完整内容再批准");
  const checked = revisePlan(index, cfg, plan, plan.proposedDraft, plan.survivorId ?? undefined);
  if (checked.validationErrors.length || JSON.stringify(checked.proposedDependencies) !== JSON.stringify(plan.proposedDependencies)) {
    throw new Error("计划依据或关系仍有阻断，先重新预览并人工 revise 再批准");
  }
}

/**
 * 批准、驳回或修订操作者实际查看的精确计划。
 * @param index 当前保存索引，不自动刷新源码或事件。
 * @param cfg 开关与固定提案输出。
 * @param input ID、修订、计划摘要、理由及 revise 的完整草稿/保留 ID。
 * @param control 内部 Web 提交前核验/提交观察；JSON 和旧 CLI 不提供回调，普通调用保持原语义。
 * @returns 独立审核预览，accept 只形成 approved，不修改 K/X。
 * @throws 摘要、版本、来源过期、草稿或容量失败时抛错，原批准不继承。
 */
export async function reviewMemoryMaintenance(index: ProjectIndex, cfg: ProjectConfig, input: MaintenanceReviewInput, control?:MaintenanceReviewControl): Promise<MaintenanceProposalView> {
  assertMaintenanceStorage(cfg); enabled(cfg);
  if (!input || typeof input !== "object" || Object.keys(input).some((key) => !["id", "revision", "planHash", "decision", "note", "draft", "survivorId"].includes(key)) ||
    !/^[a-f0-9]{32}$/.test(input.id) || !Number.isSafeInteger(input.revision) || input.revision < 1 || input.revision > 100 ||
    !/^[a-f0-9]{64}$/.test(input.planHash ?? "") || !["accept", "reject", "revise"].includes(input.decision) ||
    typeof input.note !== "string" || !input.note.trim() || input.note.length > 4000) throw new Error("整理审核需要精确ID/修订/计划摘要、决定和理由");
  if (input.decision !== "revise" && (input.draft !== undefined || input.survivorId !== undefined)) throw new Error("草稿或 survivorId 只用于 revise");
  if (input.survivorId !== undefined && !/^[a-f0-9]{24}$/.test(input.survivorId)) throw new Error("survivorId 必须是24位来源条目 ID");
  const configuration = hash(JSON.stringify(cfg));
  return withProjectLock(cfg.output, async () => {
    const proposal = loadMaintenanceProposal(cfg, input.id);
    if (!proposal) throw new Error("整理提案不存在");
    const latest = proposal.revisions.at(-1)!;
    if (latest.revision !== input.revision || latest.planHash !== input.planHash) throw new Error("整理提案修订或计划摘要已变化，请重新预览");
    let liveReason: string | undefined;
    try { await assertIndexedBaseline(index, cfg); } catch { liveReason = "实时源码或索引已变化"; }
    const current = inspectMaintenanceProposal(index, cfg, proposal, liveReason);
    if (!current.freshness.current) throw new Error("整理提案 obsolete：" + current.freshness.reasons.join("；"));
    const existing = proposal.reviews.find((review) => review.revision === input.revision);
    if (input.decision !== "revise" && existing) {
      if (existing.decision === input.decision && existing.note === input.note) return current;
      throw new Error("该计划修订已经审核；更改内容或决定需要新修订");
    }
    const next = copy(proposal);
    if (input.decision === "revise") {
      const updated = revisePlan(index, cfg, latest.plan, input.draft, input.survivorId);
      updated.rationale = input.note.trim();
      next.revisions.push({ revision: latest.revision + 1, createdAt: new Date().toISOString(), plan: updated, planHash: maintenancePlanHash(updated) });
    } else {
      if (input.decision === "accept" && (latest.plan.proposedDraft === null || latest.plan.validationErrors.length)) throw new Error("计划仍有未解决阻断，先 revise 完整内容再批准");
      if (input.decision === "accept") {
        validateMaintenancePlan(index, cfg, latest.plan);
      }
      const review = { revision: input.revision, planHash: latest.planHash, decision: input.decision, note: input.note,
        createdAt: new Date().toISOString() };
      next.reviews.push({ ...review, approvalHash: maintenanceApprovalHash(review) });
    }
    parseMaintenanceProposal(next, projectIdentity(cfg));
    await assertIndexedBaseline(index, cfg);
    if (configuration !== hash(JSON.stringify(cfg))) throw new Error("整理配置在审核期间变化");
    if (!inspectMaintenanceProposal(index, cfg, proposal).freshness.current || !inspectMaintenanceProposal(index, cfg, next).freshness.current) {
      throw new Error("整理来源或拟修改依据在审核期间变化，拒绝旧批准");
    }
    if(control?.beforeCommit)await control.beforeCommit();
    saveMaintenanceProposal(cfg, next);
    control?.committed?.(inspectMaintenanceProposal(index,cfg,next));
    return inspectMaintenanceProposal(index, cfg, next);
  });
}
