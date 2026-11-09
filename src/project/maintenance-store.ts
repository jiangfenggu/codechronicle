/**
 * C 阶段的独立整理提案仓库：校验完整快照和追加历史，只写提案，不写 K/X 权威账本。
 *
 * Java 对照：本模块相当于 Repository 与反序列化后的 DTO 校验器。摘要是内容绑定，
 * 不代表身份签名；项目锁由应用服务持有，不能在 Repository 中重复获取。
 */
import { assertWritableStorage } from "./storage-compatibility";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, hash, relativePath, safeJoin, validateOutput } from "./paths";
import { parseProjectId, projectIdentity } from "./identity";
import { parseKnowledgeDraft, parseKnowledgeLedger } from "./domain-store";
import { parseExperienceDraft, parseExperienceLedger } from "./experience-store";
import { memoryRecord } from "./memory-ledger";
import type {
  MaintenanceDependency, MaintenanceKind, MaintenancePlan, MaintenanceProposal, MaintenanceReview, ProjectConfig,
} from "./types";

/** 每个提案同时限制原始文件和序列化内容，防止空白或审核历史绕过容量检查。 */
const MAX_BYTES = 1000000;
/** 目录扫描只读取 1001 个目录项，超过上限立即停止，不一次性加载任意大的目录。 */
const MAX_FILES = 1000;
const MAX_REVISIONS = 100;
const PROPOSAL_DIRECTORY = "knowledge/maintenance/proposals";
const idPattern = /^[a-f0-9]{32}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const referencePattern = /^([KX]):([a-f0-9]{24}):([1-9][0-9]{0,8})$/;

/** 统一格式异常，不回显未信任的提案正文或文件内容。 */
function invalid(label: string): never { throw new Error(`整理提案${label}无效或超过容量限制`); }

/** 只接受普通对象；TypeScript 类型守卫不能被类型断言取代。 */
function object(raw: unknown, label: string): Record<string, unknown> {
  if (!memoryRecord(raw)) invalid(label);
  return raw;
}

/** 拒绝未知字段和缺失字段，避免客户端把授权或应用状态混入提案。 */
function exactKeys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(raw).length !== allowed.length || allowed.some((key) => !Object.hasOwn(raw, key)) ||
    Object.keys(raw).some((key) => !allowed.includes(key))) invalid(label);
}

/** 检查有界正文，保留换行和原有空白；摘要不能通过隐式 trim 改变待审内容。 */
function text(raw: unknown, maximum: number, allowEmpty = false): raw is string {
  return typeof raw === "string" && raw.length <= maximum && (allowEmpty || !!raw.trim()) && !/[\x00\x7f]/.test(raw);
}

/** SHA-256 只使用固定小写十六进制表示。 */
function digest(raw: unknown): raw is string { return typeof raw === "string" && digestPattern.test(raw); }

/** 提案时间必须是可精确往返的 UTC ISO 时间，防止不可比较的审核顺序。 */
function timestamp(raw: unknown): raw is string {
  if (typeof raw !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw)) return false;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === raw;
}

/** 检查有界字符串数组；需要唯一集合的调用方显式开启去重检查，不悄悄修改输入。 */
function strings(raw: unknown, maximum: number, length: number, unique = true): raw is string[] {
  return Array.isArray(raw) && raw.length <= maximum && raw.every((item) => text(item, length)) &&
    (!unique || new Set(raw).size === raw.length);
}

/** 完整 K/X 修订引用包含账本类型、24 位条目 ID 与正整数修订号。 */
function fullReference(raw: unknown, kind?: MaintenanceKind): raw is string {
  if (typeof raw !== "string") return false;
  const matched = referencePattern.exec(raw);
  return !!matched && (!kind || matched[1] === (kind === "knowledge" ? "K" : "X"));
}

/** 仓库 ID 是逻辑名称，不能包含路径分隔、控制符或 Windows 附加流。 */
function repository(raw: unknown): raw is string {
  if (!text(raw, 128) || raw.includes("/")) return false;
  try { relativePath(raw); return true; } catch { return false; }
}

/** F/C 引用仅校验结构，不据此读文件；真实可用性由应用服务绑定索引后重新计算。 */
function evidenceReference(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const file = /^F:([^/]+)\/(.+)$/.exec(raw);
  if (file) {
    if (!repository(file[1])) return false;
    try { relativePath(file[2]!); return true; } catch { return false; }
  }
  const commit = /^C:([^:]+):([a-f0-9]{40}|[a-f0-9]{64})$/.exec(raw);
  return !!commit && repository(commit[1]);
}

/**
 * 将 JSON 对象键按代码点排序，保留数组顺序；拒绝自定义实例、非 JSON 值和深层循环。
 * Java 对照：类似固定序列化配置的 ObjectMapper，不能依赖普通 Map 的插入顺序。
 */
function canonical(raw: unknown, depth = 0): string {
  if (depth > 64) invalid("摘要深度");
  if (Array.isArray(raw)) {
    if (Object.keys(raw).length !== raw.length) invalid("摘要数组");
    return `[${Array.from(raw, (item) => canonical(item, depth + 1)).join(",")}]`;
  }
  if (memoryRecord(raw)) return `{${Object.keys(raw).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(raw[key], depth + 1)}`).join(",")}}`;
  if (raw === null || typeof raw === "string" || typeof raw === "boolean" ||
    (typeof raw === "number" && Number.isFinite(raw))) return JSON.stringify(raw);
  invalid("摘要内容");
}

/**
 * 计算计划全文的确定性 SHA-256，绑定草稿、来源、依赖、范围和差异说明。
 * @param plan 已构造的完整计划；非法非 JSON 值会被拒绝。
 * @returns 与对象字段插入顺序无关、保留所有数组顺序的摘要。
 * @throws 内容不可序列化或嵌套超过 64 层时抛错；不访问磁盘。
 */
export function maintenancePlanHash(plan: MaintenancePlan): string { return hash(canonical(plan)); }

/**
 * 计算审核记录摘要，绑定精确计划修订、决定、理由和时间。
 * @param review 不含 approvalHash 的完整审核记录。
 * @returns 审核内容 SHA-256；它是本地审计绑定，不是团队身份签名。
 * @throws 非 JSON 值、未知审核字段或缺失审核字段时抛错；不写文件。
 */
export function maintenanceApprovalHash(review: Omit<MaintenanceReview, "approvalHash">): string {
  const raw = object(review, "审核摘要");
  exactKeys(raw, ["revision", "planHash", "decision", "note", "createdAt"], "审核摘要字段");
  return hash(canonical(raw));
}

/** 校验只用于基线比较的依赖，不把产物路径当作任意文件读取指令。 */
function dependencies(raw: unknown): asserts raw is MaintenanceDependency[] {
  if (!Array.isArray(raw) || raw.length > 2000) invalid("依赖数量");
  const references = new Set<string>();
  for (const item of raw) {
    const value = object(item, "依赖");
    exactKeys(value, ["kind", "reference", "hash", "available"], "依赖字段");
    if (!text(value.reference, 2000) || (value.hash !== null && !digest(value.hash)) ||
      typeof value.available !== "boolean" || (value.available && value.hash === null)) invalid("依赖内容");
    if (value.kind === "evidence") {
      if (!evidenceReference(value.reference)) invalid("证据引用");
    } else if (value.kind === "event") {
      if (!/^E:[a-f0-9]{32}$/.test(value.reference)) invalid("事件引用");
    } else if (value.kind === "artifact") {
      try { relativePath(value.reference); } catch { invalid("产物引用"); }
    } else if (value.kind === "relation") {
      if (!/^K:[a-f0-9]{24}(?::[1-9][0-9]{0,8})?$/.test(value.reference)) invalid("关系引用");
    } else invalid("依赖种类");
    const key = `${value.kind}:${value.reference}`;
    if (references.has(key)) invalid("重复依赖");
    references.add(key);
  }
}

/**
 * 使用权威账本的纯解析器校验单份来源；仅在内存中把编号改为 1 供连续性检查。
 * 历史 operationId 的真实回执属于原账本；这里只检查它的格式，原始快照保持不变。
 */
function sourceRecord(raw: Record<string, unknown>, kind: MaintenanceKind, version: 1 | 2 | 3, project: string): void {
  if (!Number.isSafeInteger(raw.revision) || (raw.revision as number) < 1 || (raw.revision as number) > 999999999 ||
    typeof raw.id !== "string" || !/^[a-f0-9]{24}$/.test(raw.id)) invalid("来源修订");
  if (Object.hasOwn(raw, "operationId") && (version === 1 || !text(raw.operationId, 128) ||
    /[\x00-\x1f\x7f]/.test(raw.operationId))) invalid("来源操作标识");
  const validationRecord: Record<string, unknown> = { ...raw, revision: 1 };
  delete validationRecord.operationId;
  const validationLedger = { version, revisions: [validationRecord], ...(version !== 1 ? { appliedOperations: [] } : {}), ...(version === 3 ? { candidateImports: [] } : {}) };
  if (kind === "knowledge") parseKnowledgeLedger(validationLedger, project);
  else parseExperienceLedger(validationLedger, project);
  if (!Array.isArray(raw.evidence) || raw.evidence.some((reference) => !evidenceReference(reference))) invalid("来源证据引用");
}

/** 完整草稿不得携带系统身份、锚点或人工决定；正文与规则使用原有草稿校验器。 */
function proposedDraft(raw: unknown, kind: MaintenanceKind): void {
  if (raw === null) return;
  const value = object(raw, "完整草稿");
  const allowed = kind === "knowledge"
    ? ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "lifecycle", "scenarioRule"]
    : ["title", "problem", "conditions", "solution", "contraindications", "repositories", "sourceEvents", "evidence", "lifecycle", "scenarioRule"];
  if (Object.keys(value).some((key) => !allowed.includes(key))) invalid("完整草稿字段");
  if (kind === "knowledge") parseKnowledgeDraft(value); else parseExperienceDraft(value);
  if ((value.evidence as unknown[]).some((reference) => !evidenceReference(reference))) invalid("草稿证据引用");
}

/** 校验完整计划及快照之间的结构关系；业务阻断不能被存储层擅自移除。 */
function plan(raw: unknown, project: string): asserts raw is MaintenancePlan {
  const value = object(raw, "计划");
  exactKeys(value, ["kind", "action", "sources", "baseline", "survivorId", "proposedDraft", "proposedDependencies", "scope",
    "rationale", "validationErrors", "impact", ...(Object.hasOwn(value, "relationChange") ? ["relationChange"] : [])], "计划字段");
  if ((value.kind !== "knowledge" && value.kind !== "experience") ||
    !["exact-duplicate", "revalidate", "structure-conditions", "supersede", "conflict", "remove-relation", "archive", "restore"].includes(value.action as string) ||
    !text(value.rationale, 8000) || !strings(value.validationErrors, 100, 2000, false) ||
    !strings(value.scope, 2000, 128) || !value.scope.length || value.scope.some((entry) => !repository(entry))) invalid("计划内容");
  const kind = value.kind;
  const baseline = object(value.baseline, "基线");
  exactKeys(baseline, ["ledgerHash", "ledgerVersion", "indexHash", "dependencies"], "基线字段");
  if (!digest(baseline.ledgerHash) || !digest(baseline.indexHash) ||
    (baseline.ledgerVersion !== 1 && baseline.ledgerVersion !== 2 && baseline.ledgerVersion !== 3)) invalid("基线内容");
  dependencies(baseline.dependencies);
  dependencies(value.proposedDependencies);
  if (value.proposedDraft === null && value.proposedDependencies.length) invalid("无草稿不能附带新依赖");
  if (!Array.isArray(value.sources) || !value.sources.length || value.sources.length > 20) invalid("来源数量");
  const sourceReferences = new Set<string>();
  const sourceIds = new Set<string>();
  for (const source of value.sources) {
    const entry = object(source, "来源");
    exactKeys(entry, ["reference", "contentHash", "current", "record"], "来源字段");
    if (!fullReference(entry.reference, kind) || !digest(entry.contentHash) || typeof entry.current !== "boolean") invalid("来源内容");
    const record = object(entry.record, "来源完整修订");
    sourceRecord(record, kind, baseline.ledgerVersion, project);
    if (entry.reference !== `${kind === "knowledge" ? "K" : "X"}:${record.id}:${record.revision}` ||
      entry.contentHash !== hash(JSON.stringify(record)) || sourceReferences.has(entry.reference) || sourceIds.has(record.id as string)) invalid("来源绑定");
    sourceReferences.add(entry.reference);
    sourceIds.add(record.id as string);
  }
  if (value.action === "exact-duplicate") {
    if (typeof value.survivorId !== "string" || !sourceIds.has(value.survivorId) || value.sources.length < 2) invalid("保留条目");
  } else if (value.survivorId !== null) invalid("保留条目");
  const relationAction = ["supersede", "conflict", "remove-relation"].includes(value.action as string);
  if (relationAction) {
    if (kind !== "knowledge" || value.sources.length !== 2) invalid("关系来源种类或数量");
    const change = object(value.relationChange, "关系修改");
    exactKeys(change, ["relation", "targetId", "enabled"], "关系修改字段");
    const target = (value.sources[1] as { record: Record<string, unknown> }).record.id;
    if (change.targetId !== target || !["supersedes", "conflicts"].includes(change.relation as string) ||
      typeof change.enabled !== "boolean" || (value.action === "remove-relation" ? change.enabled !== false : change.enabled !== true) ||
      (value.action === "supersede" && change.relation !== "supersedes") ||
      (value.action === "conflict" && change.relation !== "conflicts")) invalid("关系动作绑定");
  } else {
    if (Object.hasOwn(value, "relationChange")) invalid("非关系动作不能附带关系修改");
    if (value.action !== "exact-duplicate" && value.sources.length !== 1) invalid("单来源动作数量");
  }
  proposedDraft(value.proposedDraft, kind);
  const impact = object(value.impact, "影响");
  exactKeys(impact, ["retained", "retired", "potentiallyReselected", "relations"], "影响字段");
  for (const key of ["retained", "retired", "potentiallyReselected"] as const) {
    if (!strings(impact[key], 20, 128) || impact[key].some((reference) =>
      !fullReference(reference, kind) || !sourceReferences.has(reference))) invalid("影响来源引用");
  }
  if ((impact.retained as string[]).some((reference) => (impact.retired as string[]).includes(reference)) ||
    !strings(impact.relations, 2000, 2000, false)) invalid("影响内容");
}

/**
 * 严格校验提案全文、连续计划历史与审核绑定，返回独立 JSON 快照。
 * @param raw 尚未信任的 JSON 数据，不能通过 as 类型断言绕过验证。
 * @param expectedProject 已确定的稳定项目身份；提案不能自行更换项目。
 * @returns 完整提案的深复制，不修改原计划，也不继承旧修订的批准。
 * @throws 未知字段、非法快照/引用/哈希、修订或审核顺序错误及容量超限时抛错。
 * @remarks Java 对照：反序列化后进行 Bean Validation 与跨字段领域校验；不读写权威账本。
 */
export function parseMaintenanceProposal(raw: unknown, expectedProject: string): MaintenanceProposal {
  if (!parseProjectId(expectedProject)) invalid("项目身份");
  const value = object(raw, "结构");
  exactKeys(value, ["version", "id", "projectId", "revisions", "reviews"], "顶层字段");
  if (value.version !== 1 || typeof value.id !== "string" || !idPattern.test(value.id) ||
    value.projectId !== expectedProject || !Array.isArray(value.revisions) || !value.revisions.length ||
    value.revisions.length > MAX_REVISIONS || !Array.isArray(value.reviews) || value.reviews.length > MAX_REVISIONS) invalid("身份或历史");
  let previousTime = "";
  for (let i = 0; i < value.revisions.length; i++) {
    const revision = object(value.revisions[i], "计划修订");
    exactKeys(revision, ["revision", "createdAt", "plan", "planHash"], "计划修订字段");
    if (revision.revision !== i + 1 || !timestamp(revision.createdAt) || revision.createdAt < previousTime ||
      !digest(revision.planHash)) invalid("计划修订编号或时间");
    plan(revision.plan, expectedProject);
    if (revision.planHash !== maintenancePlanHash(revision.plan)) invalid("计划摘要绑定");
    if (i > 0) {
      const first = (value.revisions[0] as { plan: MaintenancePlan }).plan;
      for (const key of ["kind", "action", "sources", "baseline", "scope"] as const) {
        if (canonical(revision.plan[key]) !== canonical(first[key])) invalid("原始来源或基线不可重新绑定");
      }
      if (Object.hasOwn(revision.plan, "relationChange") !== Object.hasOwn(first, "relationChange") ||
        (first.relationChange !== undefined && canonical(revision.plan.relationChange) !== canonical(first.relationChange))) invalid("原始关系动作不可重新绑定");
    }
    previousTime = revision.createdAt;
  }
  let previousReviewRevision = 0;
  let previousReviewTime = "";
  for (const item of value.reviews) {
    const review = object(item, "审核");
    exactKeys(review, ["revision", "planHash", "decision", "note", "createdAt", "approvalHash"], "审核字段");
    if (!Number.isInteger(review.revision) || (review.revision as number) <= previousReviewRevision ||
      (review.revision as number) > value.revisions.length || !digest(review.planHash) || !digest(review.approvalHash) ||
      (review.decision !== "accept" && review.decision !== "reject") || !text(review.note, 8000) || !timestamp(review.createdAt)) invalid("审核内容或顺序");
    const revision = value.revisions[(review.revision as number) - 1] as { planHash: string; createdAt: string; plan: MaintenancePlan };
    const next = value.revisions[review.revision as number] as { createdAt: string } | undefined;
    if (review.planHash !== revision.planHash || review.createdAt < revision.createdAt ||
      review.createdAt < previousReviewTime || (next && review.createdAt > next.createdAt)) invalid("审核修订绑定或时间");
    if (review.decision === "accept" && (revision.plan.validationErrors.length || revision.plan.proposedDraft === null)) invalid("批准仍有阻断或无完整草稿的计划");
    const { approvalHash: supplied, ...withoutHash } = review;
    if (supplied !== maintenanceApprovalHash(withoutHash as unknown as Omit<MaintenanceReview, "approvalHash">)) invalid("审核摘要绑定");
    previousReviewRevision = review.revision as number;
    previousReviewTime = review.createdAt;
  }
  const serialized = canonical(value);
  if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) invalid("文件容量");
  // 深复制必须保留来源 record 的字段插入顺序，其 contentHash 绑定的是原 JSON 而非规范化 JSON。
  return JSON.parse(JSON.stringify(value)) as MaintenanceProposal;
}

/** 拒绝目标及所有现存祖先中的符号链接/Windows junction，缺失节点才可视为尚未创建。 */
function assertUnlinkedPath(target: string): void {
  let current = path.resolve(target);
  while (true) {
    try { if (fs.lstatSync(current).isSymbolicLink()) throw new Error("整理提案路径拒绝符号链接或目录联接"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** 安全定位独立提案目录，读操作不会创建目录或项目身份。 */
function directory(cfg: ProjectConfig): string {
  validateOutput(cfg.root, cfg.output);
  assertUnlinkedPath(cfg.output);
  const result = safeJoin(cfg.output, PROPOSAL_DIRECTORY);
  assertUnlinkedPath(result);
  return result;
}

/** 检查路径名和现存祖先，不把提案 ID 当作任意相对路径。 */
function proposalPath(cfg: ProjectConfig, id: string): string {
  if (!idPattern.test(id)) invalid("文件标识");
  const result = path.join(directory(cfg), `${id}.json`);
  assertUnlinkedPath(result);
  return result;
}

/** 在读取项目身份前也检查身份文件及其祖先，不能通过另一条只读路径绕过链接检查。 */
function expectedIdentity(cfg: ProjectConfig): string {
  directory(cfg);
  const identity = safeJoin(cfg.output, "knowledge/project-identity.json");
  assertUnlinkedPath(identity);
  try {
    const stat = fs.lstatSync(identity);
    if (!stat.isFile() || stat.size > 4096) invalid("项目身份文件");
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  return projectIdentity(cfg);
}

/**
 * 有界逐项扫描目录，只接受规范 ID 的普通文件；未知项不能作为绕过容量的隐藏空间。
 * @returns 已排序的文件 ID；目录未建立时返回空数组，不产生任何文件。
 */
function scan(cfg: ProjectConfig): string[] {
  const target = directory(cfg);
  let handle: fs.Dir;
  try { handle = fs.opendirSync(target); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  const ids: string[] = [];
  try {
    while (true) {
      const entry = handle.readSync();
      if (!entry) break;
      if (ids.length >= MAX_FILES) invalid("目录文件数量");
      const matched = /^([a-f0-9]{32})\.json$/.exec(entry.name);
      if (!matched) invalid("目录文件名");
      const file = path.join(target, entry.name);
      assertUnlinkedPath(file);
      if (!fs.lstatSync(file).isFile()) invalid("非普通文件");
      ids.push(matched[1]!);
    }
  } finally { handle.closeSync(); }
  return ids.sort();
}

/** 读取至多 1MB+1 字节，并在文件描述符及路径两侧核对大小/身份/修改时间。 */
function readBytes(file: string): Buffer | null {
  assertUnlinkedPath(file);
  let before: fs.Stats;
  try { before = fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.size > MAX_BYTES) invalid("非普通文件或文件容量");
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size ||
      opened.mtimeMs !== before.mtimeMs) invalid("读取期间文件变化");
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(descriptor, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(descriptor);
    assertUnlinkedPath(file);
    const current = fs.lstatSync(file);
    if (size > MAX_BYTES || size !== before.size || !current.isFile() ||
      after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) invalid("读取期间文件变化");
    const bytes = buffer.subarray(0, size);
    if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) invalid("UTF-8 编码");
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

/**
 * 读取一个独立提案，不创建缺失目录或空记录。
 * @param cfg 已校验的项目配置，决定输出目录和稳定项目身份。
 * @param id 32 位小写十六进制提案 ID。
 * @returns 完整已校验提案；只有文件确实不存在时返回 null。
 * @throws 路径、编码、容量、文件身份或提案内容不合法时抛错，绝不自动覆盖。
 */
export function loadMaintenanceProposal(cfg: ProjectConfig, id: string): MaintenanceProposal | null {
  const file = proposalPath(cfg, id);
  const bytes = readBytes(file);
  if (bytes === null) return null;
  const proposal = parseMaintenanceProposal(JSON.parse(bytes.toString("utf8")), expectedIdentity(cfg));
  if (proposal.id !== id) invalid("文件身份绑定");
  return proposal;
}

/**
 * 有界列出并严格读取当前项目的全部独立提案，按 ID 确定性排序。
 * @param cfg 项目配置；无需创建索引或工程事件。
 * @returns 最多 1000 个提案；缺失目录返回空数组。
 * @throws 非普通文件、异常文件名、超限目录或任一损坏提案时抛错，不跳过人工历史。
 */
export function listMaintenanceProposals(cfg: ProjectConfig): MaintenanceProposal[] {
  return scan(cfg).map((id) => {
    const proposal = loadMaintenanceProposal(cfg, id);
    if (!proposal) invalid("扫描期间文件消失");
    return proposal;
  });
}

/**
 * 在应用服务持有的一次项目锁内原子保存单个独立提案，原历史必须保持为新历史的前缀。
 * @param cfg 项目配置；只写 knowledge/maintenance/proposals 下的一个 JSON。
 * @param proposal 追加计划修订或审核后的完整提案。
 * @returns 无返回值；相同历史重复保存不改写原字节。
 * @throws 校验失败、删除/覆盖原历史、目录超限或写入失败时抛错；所有预检在 atomicWrite 前完成。
 * @remarks Java 对照：单记录原子替换，不承诺多提案事务；不获取嵌套锁，不应用任何 K/X 修改。
 */
export function saveMaintenanceProposal(cfg: ProjectConfig, proposal: MaintenanceProposal): void {
  assertWritableStorage(cfg.output, cfg.projectId);
  const checked = parseMaintenanceProposal(proposal, expectedIdentity(cfg));
  const file = proposalPath(cfg, checked.id);
  const ids = scan(cfg);
  if (!ids.includes(checked.id) && ids.length >= MAX_FILES) invalid("目录文件数量");
  const previous = loadMaintenanceProposal(cfg, checked.id);
  if (previous) {
    if (previous.projectId !== checked.projectId || previous.id !== checked.id ||
      previous.revisions.length > checked.revisions.length || previous.reviews.length > checked.reviews.length ||
      previous.revisions.some((revision, i) => canonical(revision) !== canonical(checked.revisions[i])) ||
      previous.reviews.some((review, i) => canonical(review) !== canonical(checked.reviews[i]))) invalid("原有历史不可覆盖或删除");
    if (previous.revisions.length === checked.revisions.length && previous.reviews.length === checked.reviews.length) return;
  }
  // 保存紧凑 JSON，使 parse 的 1MB 预检与实际落盘字节容量一致，批次预检不被缩进额外占用破坏。
  const serialized = JSON.stringify(checked);
  if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) invalid("文件容量");
  assertUnlinkedPath(file);
  atomicWrite(file, serialized);
}
