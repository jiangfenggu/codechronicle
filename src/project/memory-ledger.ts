/**
 * K/X 账本共用的版本约束与独立查看时的默认治理资格说明。
 *
 * Java 对照：这是不访问磁盘的值对象校验器。v1 只在内存中解释为 active＋legacy-text，v3额外保留候选导入回执，
 * 不补写字段；v2 的强制条件不能被旧读取路径忽略，因此版本和字段必须一起检查。
 */
import { validateCandidateImports } from "./candidate-import-record";
import { parseScenarioRule } from "./scenario-rules";
import type { MemoryAppliedOperation, MemoryLifecycle, MemoryLedgerVersion, ScenarioRule } from "./types";

/** 新草稿可携带的治理字段；只有人工修订才能指定 scope-only。 */
export interface MemoryDraftMetadata {
  lifecycle?: MemoryLifecycle;
  scenarioRule?: ScenarioRule;
}

/** 修订可保留的整理来源，普通后续修订不得继承 operationId。 */
export interface MemoryRevisionMetadata extends MemoryDraftMetadata {
  derivedFrom?: string[];
  operationId?: string;
}

/** 正文资格说明独立于证据当前性；调用方仍须执行原有审核、关系及作用域门禁。 */
export interface MemoryRevisionStatus {
  lifecycle: MemoryLifecycle;
  scenario: "legacy-text" | "scope-only" | "conditions-unavailable";
  bodyAllowed: boolean;
  note: string;
}

/** TypeScript 类型守卫；作用类似 Java 的 instanceof，而非仅做编译期断言。 */
export function memoryRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

const owns = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key);
const boundedId = (value: unknown, maximum = 256): value is string => typeof value === "string" &&
  !!value.trim() && value.length <= maximum && !/[\u0000-\u001f\u007f]/.test(value);
const fullReference = (value: unknown, kind?: "K" | "X"): value is string => typeof value === "string" &&
  new RegExp(`^${kind ?? "[KX]"}:[a-f0-9]{24}:[1-9][0-9]{0,8}$`).test(value);
const v2Fields = ["lifecycle", "scenarioRule", "derivedFrom", "operationId", "appliedOperations"] as const;

/**
 * 校验草稿的可选治理字段，返回新的普通对象。
 * @param raw 已确认是对象的草稿；显式 null、未知生命周期或非法规则会被拒绝。
 * @returns 不含整理操作 ID 的规范化元数据；未填写规则不会自动成为 scope-only。
 * @throws 字段不合法时抛错，不修改输入。
 */
export function parseMemoryDraftMetadata(raw: Record<string, unknown>): MemoryDraftMetadata {
  if (owns(raw, "lifecycle") && raw.lifecycle !== "active" && raw.lifecycle !== "archived") {
    throw new Error("记忆生命周期必须是 active 或 archived");
  }
  return {
    ...(owns(raw, "lifecycle") ? { lifecycle: raw.lifecycle as MemoryLifecycle } : {}),
    ...(owns(raw, "scenarioRule") ? { scenarioRule: parseScenarioRule(raw.scenarioRule) } : {}),
  };
}

/**
 * 防止模型提取把治理授权伪装成普通正文候选。
 * @param raw 模型返回的原始条目。
 * @returns 无返回值；正常正文候选可继续解析，系统会按目标账本版本补 active。
 * @throws 模型自行指定规则、归档、来源或操作字段时抛错；人工条件转换应走修订与审核。
 */
export function assertModelMemoryDraft(raw: unknown): void {
  if (memoryRecord(raw) && v2Fields.some((key) => owns(raw, key))) {
    throw new Error("模型提取不能自行设置场景规则、生命周期或整理操作；请通过人工修订审核");
  }
}

/**
 * 为人工正文修订保留未显式修改的治理条件，避免旧 entry-file 无声放宽新账本。
 * @param previous 已校验的上一修订。
 * @param raw 人工提交的完整正文草稿；显式非法治理字段仍由草稿解析器拒绝。
 * @param version 当前账本版本；v1 必须先显式迁移，不能经普通修订偷偷升级。
 * @returns 新对象，只继承 lifecycle 和 scenarioRule，不继承 operationId 等系统操作标识。
 * @throws v1 草稿混入 v2 字段或草稿不是对象时抛错。
 */
export function prepareMemoryRevisionDraft(previous: MemoryRevisionMetadata, raw: unknown, version: MemoryLedgerVersion): Record<string, unknown> {
  if (!memoryRecord(raw)) throw new Error("人工修订需要完整记忆草稿对象");
  if (version === 1 && v2Fields.some((key) => owns(raw, key))) {
    throw new Error("增加场景或生命周期字段前必须显式迁移 v1 账本");
  }
  return { ...(version !== 1 ? parseMemoryDraftMetadata({ ...previous }) : {}), ...raw };
}

/**
 * 校验 K/X 共用的版本、治理字段与操作回执，保持输入对象的正文及历史不变。
 * @param raw 未信任的账本对象。
 * @param kind 目标账本类型，操作输出引用只能指向同一账本已有修订。
 * @param projectId 已由原生身份确定的项目；v3导入回执必须属于该项目。
 * @returns 无返回值；具体 K/X 字段、证据和项目身份由对应 store 再次校验。
 * @throws v1 混入 v2 字段、v2 缺失治理字段、重复操作或非法引用时抛错。
 * @remarks 修订上限与整个 JSON 字节上限均包含回执占用；此函数不读写磁盘。
 */
export function validateMemoryLedgerMetadata(raw: unknown, kind: "K" | "X", projectId?: string): void {
  if (!memoryRecord(raw) || (raw.version !== 1 && raw.version !== 2 && raw.version !== 3) ||
    !Array.isArray(raw.revisions) || raw.revisions.length > 10000 ||
    Object.keys(raw).some((key) => !["version", "revisions", "appliedOperations", ...(raw.version === 3 ? ["candidateImports"] : [])].includes(key))) {
    throw new Error("记忆账本版本、容量或顶层结构无效");
  }
  let serialized: string;
  try { serialized = JSON.stringify(raw); } catch { throw new Error("记忆账本必须可序列化"); }
  if (Buffer.byteLength(serialized) > 8000000) throw new Error("记忆账本超过 8 MB 限制");
  if (raw.version === 1) {
    if (v2Fields.some((key) => owns(raw, key)) || raw.revisions.some((revision) =>
      !memoryRecord(revision) || v2Fields.some((key) => owns(revision, key)))) {
      throw new Error("v1 记忆账本不能包含 v2 场景、生命周期或操作字段；请显式迁移");
    }
    return;
  }
  if (!Array.isArray(raw.appliedOperations) || raw.appliedOperations.length > 10000) {
    throw new Error("v2 记忆账本必须包含有界 appliedOperations 数组");
  }
  const references = new Set<string>();
  for (const revision of raw.revisions) {
    if (!memoryRecord(revision) || !owns(revision, "lifecycle")) throw new Error("v2 修订必须包含 lifecycle");
    parseMemoryDraftMetadata(revision);
    if (revision.scenarioRule !== undefined && (revision.scenarioRule as ScenarioRule).mode === "scope-only" && revision.origin !== "human") {
      throw new Error("scope-only 只能由人工修订确认，不能由模型提取赋予");
    }
    if (owns(revision, "derivedFrom") && (!Array.isArray(revision.derivedFrom) || revision.derivedFrom.length > 100 ||
      revision.derivedFrom.some((reference) => !fullReference(reference)) ||
      new Set(revision.derivedFrom).size !== revision.derivedFrom.length)) throw new Error("无效记忆整理来源引用");
    if (owns(revision, "operationId") && !boundedId(revision.operationId, 128)) throw new Error("无效记忆操作 ID");
    const reference = `${kind}:${revision.id}:${revision.revision}`;
    if (fullReference(reference, kind)) references.add(reference);
  }
  const operations = new Set<string>();
  for (const rawOperation of raw.appliedOperations) {
    if (!memoryRecord(rawOperation) || Object.keys(rawOperation).some((key) =>
      !["operationId", "proposalRef", "planHash", "outputRevisions", "approvalHash"].includes(key)) ||
      !boundedId(rawOperation.operationId, 128) || !boundedId(rawOperation.proposalRef) ||
      typeof rawOperation.planHash !== "string" || !/^[a-f0-9]{64}$/.test(rawOperation.planHash) ||
      typeof rawOperation.approvalHash !== "string" || !/^[a-f0-9]{64}$/.test(rawOperation.approvalHash) ||
      !Array.isArray(rawOperation.outputRevisions) || !rawOperation.outputRevisions.length || rawOperation.outputRevisions.length > 10000 ||
      rawOperation.outputRevisions.some((reference) => !fullReference(reference, kind) || !references.has(reference)) ||
      new Set(rawOperation.outputRevisions).size !== rawOperation.outputRevisions.length || operations.has(rawOperation.operationId)) {
      throw new Error("无效或重复的记忆操作回执，输出必须指向当前账本修订");
    }
    operations.add(rawOperation.operationId);
  }
  if (raw.version === 3) validateCandidateImports(raw.candidateImports, raw.revisions, kind, operations, projectId);
  for (const revision of raw.revisions) {
    const entry = revision as Record<string, unknown>;
    if (entry.operationId !== undefined) {
      const operation = (raw.appliedOperations as MemoryAppliedOperation[]).find((value) => value.operationId === entry.operationId);
      if (!operation?.outputRevisions.includes(`${kind}:${entry.id}:${entry.revision}`)) {
        throw new Error("修订的 operationId 必须绑定本账本对应输出回执");
      }
    }
  }
}

/**
 * 返回尚未绑定任务场景时的治理说明，不假装已经评估本次事实。
 * @param revision 已校验修订；v1 未填元数据时只在内存中按 active＋legacy-text 解释。
 * @returns archived 和 conditions 排除正文；scope-only 与 legacy 仍须经过原有门禁。
 * @remarks 缺少结构化规则仍是未知条件，不等于无条件适用；保留既有兼容行为。
 */
export function revisionMemoryStatus(revision: MemoryRevisionMetadata): MemoryRevisionStatus {
  const lifecycle = revision.lifecycle ?? "active";
  const scenario = revision.scenarioRule?.mode === "conditions" ? "conditions-unavailable"
    : revision.scenarioRule?.mode === "scope-only" ? "scope-only" : "legacy-text";
  return { lifecycle, scenario, bodyAllowed: lifecycle === "active" && scenario !== "conditions-unavailable",
    note: lifecycle === "archived" ? "已归档，退出正文召回，历史修订与审核决定仍保留"
      : scenario === "conditions-unavailable" ? "有已保存的结构化条件；当前独立查看尚未接入任务场景评估，不授予正文候选资格"
      : scenario === "scope-only" ? "人工确认仅受既有证据、关系与作用域约束，仍须执行这些门禁"
      : "兼容视图 active＋legacy-text；尚无已审核结构化规则，不自动认定条件满足" };
}

/**
 * 尚无任务会话时的保守治理门禁。
 * @param revision 已校验修订。
 * @returns 仅默认 off 兼容治理结果；实际 B 检索必须使用 memory-eligibility 的受控资格管线。
 * @remarks 相关性分数不能代替场景评估，也不能用这个基础结果授予 conditions 权限。
 */
export function memoryBodyAllowed(revision: MemoryRevisionMetadata): boolean {
  return revisionMemoryStatus(revision).bodyAllowed;
}
