/**
 * 场景规则的运行时校验、三值求值与版本化摘要。
 *
 * Java 对照：这是纯领域服务和 DTO 校验器；不读文件、不调用模型、不执行表达式。
 * 合法规则但证据不足得到 unknown，非法规则或损坏事实直接抛错，二者不能混淆。
 */
import { createHash } from "node:crypto";
import type {
  ScenarioCondition, ScenarioConditionEvaluation, ScenarioEvaluation, ScenarioFact, ScenarioFactKey,
  ScenarioFactSource, ScenarioOperator, ScenarioRule, ScenarioTaskKind, ScenarioTruth, ScenarioValue, TaskScenario,
} from "./types";

/** 修改求值或摘要契约时必须升级，不能让旧缓存冒充同一语义。 */
export const SCENARIO_ENGINE_VERSION = "scenario-rules-v1";
/** 来源要求、字段类型和覆盖定义的固定语义版本。 */
export const SCENARIO_REGISTRY_VERSION = "scenario-fields-v1";
/** 首版事实容量上限；输入超限是格式/预算错误，不伪装成没有命中。 */
export const SCENARIO_MAX_FACTS = 128;

/** 字段注册信息不开放运行时注入，类似 Java 中不可变的字段描述表。 */
interface FieldDefinition {
  /** 硬事实值类型。 */
  type: "string" | "number" | "string-set";
  /** 该字段可以使用的运算。 */
  operators: readonly ScenarioOperator[];
  /** 可以证明硬条件的来源。 */
  sources: readonly ScenarioFactSource[];
  /** 当前可信提供器版本。 */
  providerVersion: string;
  /** 必须绑定的来源锚点类别。 */
  anchorKind: "task" | "index" | "declaration" | "change";
}

/** 创建并冻结描述对象，防止调用方修改数组而改变注册语义。 */
function field(type: FieldDefinition["type"], operators: ScenarioOperator[], sources: ScenarioFactSource[],
  providerVersion: string, anchorKind: FieldDefinition["anchorKind"]): Readonly<FieldDefinition> {
  return Object.freeze({ type, operators: Object.freeze(operators), sources: Object.freeze(sources), providerVersion, anchorKind });
}

/** 固定事实白名单；业务运行状态和模型推断没有注册为硬事实。 */
export const SCENARIO_FIELDS: Readonly<Record<ScenarioFactKey, Readonly<FieldDefinition>>> = Object.freeze({
  "task.kind": field("string", ["eq", "in"], ["observed"], "task-metadata-v1", "task"),
  "task.intent": field("string", ["eq", "in"], ["declared"], "operator-declaration-v1", "declaration"),
  "task.explicitRepositories": field("string-set", ["contains", "intersects"], ["observed"], "task-metadata-v1", "task"),
  "retrieval.repositories": field("string-set", ["contains", "intersects"], ["observed"], "retrieval-scope-v1", "index"),
  "scope.languages": field("string-set", ["contains", "intersects"], ["observed"], "indexed-languages-v1", "index"),
  "change.files": field("string-set", ["contains", "intersects"], ["observed"], "change-selection-v1", "change"),
  "change.fileCount": field("number", ["eq", "in", "gte", "lte"], ["observed"], "change-selection-v1", "change"),
});

/** 支持的真实任务集合，供采集入口执行运行时校验。 */
export const SCENARIO_TASK_KINDS: readonly ScenarioTaskKind[] = Object.freeze([
  "ask", "explain", "audit", "develop", "knowledge-extract", "experience-extract",
]);

/** 仅接受普通 JSON 对象，拒绝数组、null 及自定义实例。 */
function record(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) &&
    (Object.getPrototypeOf(raw) === Object.prototype || Object.getPrototypeOf(raw) === null);
}

/** 不输出输入正文，防止格式异常回显敏感内容。 */
function invalid(label: string): never { throw new Error(`场景${label}格式无效`); }

/** 限定对象字段，未知配置不能被静默忽略。 */
function keys(raw: Record<string, unknown>, allowed: readonly string[], label: string): void {
  if (Object.keys(raw).some((key) => !allowed.includes(key))) invalid(label);
}

/** 有限、无控制字符文本；不进行改变语义的 trim 或大小写折叠。 */
function validText(raw: unknown, max = 256, allowEmpty = false): raw is string {
  return typeof raw === "string" && raw.length <= max && (allowEmpty || raw.trim().length > 0) && !/[\x00-\x1f\x7f]/.test(raw);
}

/** SHA-256 固定为小写十六进制，避免同一摘要多种表示。 */
function digest(raw: unknown): raw is string { return typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw); }

/** 校验有界字符串数组并复制，避免保留外部可变引用。 */
function texts(raw: unknown, maxItems: number, maxLength = 256): string[] {
  if (!Array.isArray(raw) || raw.length > maxItems || raw.some((value) => !validText(value, maxLength))) invalid("数组");
  return [...raw] as string[];
}

/** 只有 own 白名单字段才存在，Object.prototype 名称不是字段。 */
function definition(raw: unknown): Readonly<FieldDefinition> {
  if (typeof raw !== "string" || !Object.hasOwn(SCENARIO_FIELDS, raw)) invalid("字段");
  return SCENARIO_FIELDS[raw as ScenarioFactKey];
}

/** 规则比较值须与运算及注册字段完全匹配，集合最多 32 个元素。 */
function conditionValue(raw: unknown, entry: Readonly<FieldDefinition>, operator: ScenarioOperator): ScenarioValue {
  const scalar = (value: unknown): value is string | number => entry.type === "number" ?
    typeof value === "number" && Number.isFinite(value) && value >= 0 && Number.isSafeInteger(value) : validText(value);
  const set = operator === "in" || operator === "intersects";
  if (set) {
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32 || !raw.every(scalar)) invalid("条件值");
    return [...raw] as string[] | number[];
  }
  if (!scalar(raw)) invalid("条件值");
  return raw;
}

/** 校验单条件；TypeScript 的 as 仅在真实检查后用于缩小 DTO 类型。 */
function parseCondition(raw: unknown): ScenarioCondition {
  if (!record(raw)) invalid("条件");
  keys(raw, ["id", "field", "operator", "value"], "条件");
  if (!validText(raw.id, 128) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(raw.id)) invalid("条件 ID");
  const entry = definition(raw.field);
  if (typeof raw.operator !== "string" || !entry.operators.includes(raw.operator as ScenarioOperator)) invalid("运算符");
  const operator = raw.operator as ScenarioOperator;
  const value = conditionValue(raw.value, entry, operator);
  if (raw.field === "task.kind") {
    const values = Array.isArray(value) ? value : [value];
    if (!values.every((item) => SCENARIO_TASK_KINDS.includes(item as ScenarioTaskKind))) invalid("任务类型条件");
  }
  return { id: raw.id, field: raw.field as ScenarioFactKey, operator, value };
}

/**
 * 校验未知 JSON 并返回独立规则 DTO；不修改输入或替条目赋予审核决定。
 * @param raw 用户明确提交的结构化规则。
 * @returns version=1 的有界规则；可选分组缺省为空数组。
 * @throws 未知字段、类型不匹配、重复条件 ID、容量超限或非法模式时抛错。
 * Java 对照：相当于 Bean Validation 后创建 DTO，不能只依赖接口强制转换。
 */
export function parseScenarioRule(raw: unknown): ScenarioRule {
  if (!record(raw)) invalid("规则");
  keys(raw, ["version", "mode", "requiresAll", "forbidsAny", "prefersAll"], "规则");
  if (raw.version !== 1 || (raw.mode !== "conditions" && raw.mode !== "scope-only")) invalid("规则版本或模式");
  const group = (value: unknown): ScenarioCondition[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 24) invalid("条件数量");
    return value.map(parseCondition);
  };
  const requiresAll = group(raw.requiresAll); const forbidsAny = group(raw.forbidsAny); const prefersAll = group(raw.prefersAll);
  const conditions = [...requiresAll, ...forbidsAny, ...prefersAll];
  if (conditions.length > 48 || new Set(conditions.map((condition) => condition.id)).size !== conditions.length) invalid("条件数量或重复 ID");
  if ((raw.mode === "conditions" && requiresAll.length === 0) || (raw.mode === "scope-only" && conditions.length !== 0)) invalid("规则模式条件");
  return { version: 1, mode: raw.mode, requiresAll, forbidsAny, prefersAll };
}

/** 固定对象键顺序，保留数组顺序；不依赖平台 locale。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (record(value)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  const serialized = JSON.stringify(value);
  if (serialized === undefined) invalid("摘要");
  return serialized;
}

/** 对规范化 JSON 求 SHA-256；不依赖含文件系统行为的 paths.ts。 */
function hash(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }

/**
 * 完整审核摘要，包含条件 ID、分组、值及顺序。
 * @param rule 已提交规则；仍重新运行格式校验。
 * @returns 同时绑定引擎/注册表版本的 SHA-256。
 * @throws 规则被调用方改成非法结构时抛错。
 */
export function scenarioRuleHash(rule: ScenarioRule): string {
  return hash({ engine: SCENARIO_ENGINE_VERSION, registry: SCENARIO_REGISTRY_VERSION, rule: parseScenarioRule(rule) });
}

/**
 * 条件等价摘要，忽略 ID 和条件顺序，仅对集合比较值去重排序。
 * @param rule 需要比较的合法规则。
 * @returns 保留 mode、必要/禁止/偏好分组、大小写和类型的 SHA-256。
 * @throws 非法规则直接抛错，不通过删除禁止条件获得等价。
 */
export function scenarioRuleSemanticHash(rule: ScenarioRule): string {
  const parsed = parseScenarioRule(rule);
  const normalize = (conditions: ScenarioCondition[]) => conditions.map(({ field, operator, value }) => ({
    field, operator, value: Array.isArray(value) ? [...new Map(value.map((item) => [canonical(item), item])).values()]
      .sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0) : value,
  })).sort((a, b) => canonical(a) < canonical(b) ? -1 : canonical(a) > canonical(b) ? 1 : 0);
  return hash({ engine: SCENARIO_ENGINE_VERSION, registry: SCENARIO_REGISTRY_VERSION, version: parsed.version,
    mode: parsed.mode, requiresAll: normalize(parsed.requiresAll), forbidsAny: normalize(parsed.forbidsAny), prefersAll: normalize(parsed.prefersAll) });
}

/**
 * 校验有界事实快照；来源不可信属于合法的 unknown 原因，而损坏类型直接报错。
 * @param raw 来自采集器或保存快照的事实数组。
 * @returns 深复制后的事实，避免校验后外部直接改动嵌套集合。
 * @throws 非法字段、未知对象属性、类型错误或超过 128 条事实时抛错。
 */
export function validateScenarioFacts(raw: unknown): ScenarioFact[] {
  if (!Array.isArray(raw) || raw.length > SCENARIO_MAX_FACTS) invalid("事实数量");
  return raw.map((item): ScenarioFact => {
    if (!record(item)) invalid("事实");
    keys(item, ["key", "source", "providerVersion", "current", "baselineHash", "anchors", "coverage", "reasons", "status", "value"], "事实");
    const entry = definition(item.key);
    if (!["observed", "declared", "suggested"].includes(item.source as string) || !validText(item.providerVersion, 128) ||
      typeof item.current !== "boolean" || !digest(item.baselineHash)) invalid("事实来源");
    if (!record(item.coverage)) invalid("事实覆盖");
    keys(item.coverage, ["repositories", "fileIds", "complete", "reasons"], "事实覆盖");
    if (typeof item.coverage.complete !== "boolean") invalid("事实覆盖");
    const coverage = { repositories: texts(item.coverage.repositories, 2000, 128), fileIds: texts(item.coverage.fileIds, 20000, 1024),
      complete: item.coverage.complete, reasons: texts(item.coverage.reasons, 32) };
    if (!Array.isArray(item.anchors) || item.anchors.length > 128) invalid("事实锚点");
    const anchors = item.anchors.map((anchor) => {
      if (!record(anchor)) invalid("事实锚点");
      keys(anchor, ["kind", "reference", "hash"], "事实锚点");
      if (!["task", "index", "declaration", "change"].includes(anchor.kind as string) ||
        !validText(anchor.reference, 1024) || !digest(anchor.hash)) invalid("事实锚点");
      return { kind: anchor.kind as ScenarioFact["anchors"][number]["kind"], reference: anchor.reference, hash: anchor.hash };
    });
    const reasons = texts(item.reasons, 32);
    const metadata = { key: item.key as ScenarioFactKey, source: item.source as ScenarioFactSource, providerVersion: item.providerVersion,
      current: item.current, baselineHash: item.baselineHash, anchors, coverage, reasons };
    if (item.status === "unknown") {
      if (Object.hasOwn(item, "value") || reasons.length === 0) invalid("未知事实");
      return { ...metadata, status: "unknown" };
    }
    if (item.status !== "known") invalid("事实状态");
    let value: ScenarioValue;
    if (entry.type === "string-set") value = texts(item.value, 20000, 1024);
    else if (entry.type === "number") {
      if (typeof item.value !== "number" || !Number.isSafeInteger(item.value) || item.value < 0) invalid("事实值");
      value = item.value;
    } else {
      if (!validText(item.value)) invalid("事实值");
      value = item.value;
      if (item.key === "task.kind" && !SCENARIO_TASK_KINDS.includes(value as ScenarioTaskKind)) invalid("任务类型事实");
    }
    return { ...metadata, status: "known", value };
  });
}

/** 校验任务快照和来源摘要，防止非法输入被归为“无合适经验”。 */
function validateScenario(scenario: TaskScenario): TaskScenario {
  if (!record(scenario)) invalid("快照");
  keys(scenario, ["version", "projectId", "taskKind", "inputHash", "sourceBaseline", "explicitRepositories", "retrievalRepositories",
    "selectedFileIds", "declarationHash", "engineVersion", "registryVersion", "facts", "complete", "reasons"], "快照");
  if (scenario.version !== 1 || !validText(scenario.projectId, 128) || !SCENARIO_TASK_KINDS.includes(scenario.taskKind) ||
    !digest(scenario.inputHash) || !digest(scenario.sourceBaseline) || !digest(scenario.declarationHash) ||
    !validText(scenario.engineVersion, 128) || !validText(scenario.registryVersion, 128) || typeof scenario.complete !== "boolean") invalid("快照");
  return { ...scenario, explicitRepositories: texts(scenario.explicitRepositories, 2000, 128),
    retrievalRepositories: texts(scenario.retrievalRepositories, 2000, 128), selectedFileIds: texts(scenario.selectedFileIds, 20000, 1024),
    facts: validateScenarioFacts(scenario.facts), reasons: texts(scenario.reasons, 32) };
}

/**
 * 绑定整轮输入、来源、覆盖和版本；不只对最终 matched 标签求摘要。
 * @param scenario 当前合法任务快照。
 * @returns 完整 SHA-256，用于任务场景会话的发布前复核。
 * @throws 快照损坏或事实超限时抛错。
 */
export function scenarioSnapshotHash(scenario: TaskScenario): string { return hash(validateScenario(scenario)); }

/** 集合按带类型的值比较，顺序和重复不制造假矛盾。 */
function valueKey(value: ScenarioValue): string {
  return canonical(Array.isArray(value) ? [...new Set(value.map(canonical))].sort() : value);
}

/** 比较明确的目标集合，不把事实从其它仓库/文件范围拿来证明当前条件。 */
function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return canonical([...new Set(left)].sort()) === canonical([...new Set(right)].sort());
}

/** 检查来源、版本、基线、锚点及字段指定的目标覆盖；非可信事实不执行比较。 */
function trustReasons(fact: ScenarioFact, scenario: TaskScenario): string[] {
  const entry = SCENARIO_FIELDS[fact.key]; const reasons: string[] = [];
  if (!entry.sources.includes(fact.source)) reasons.push("untrusted-source");
  if (fact.providerVersion !== entry.providerVersion) reasons.push("provider-version-mismatch");
  if (!fact.current || fact.baselineHash !== scenario.sourceBaseline) reasons.push("stale-fact");
  if (!fact.anchors.some((anchor) => anchor.kind === entry.anchorKind)) reasons.push("missing-source-anchor");
  if (fact.key === "task.kind" && fact.status === "known" && fact.value !== scenario.taskKind) reasons.push("task-kind-mismatch");
  if (fact.key === "task.kind" || fact.key === "task.explicitRepositories") {
    if (!fact.anchors.some((anchor) => anchor.kind === "task" && anchor.hash === scenario.inputHash)) reasons.push("task-anchor-mismatch");
  }
  if (fact.key === "task.intent" && !fact.anchors.some((anchor) => anchor.kind === "declaration" && anchor.hash === scenario.declarationHash)) reasons.push("declaration-anchor-mismatch");
  if (fact.key === "task.intent" && fact.status === "known" && hash({ intent: fact.value }) !== scenario.declarationHash) reasons.push("declaration-value-mismatch");
  if (fact.key === "task.explicitRepositories") {
    if (!sameSet(fact.coverage.repositories, scenario.explicitRepositories) ||
      (fact.status === "known" && !sameSet(fact.value as string[], scenario.explicitRepositories))) reasons.push("explicit-scope-mismatch");
  }
  if (fact.key === "retrieval.repositories" || fact.key === "scope.languages") {
    if (!sameSet(fact.coverage.repositories, scenario.retrievalRepositories)) reasons.push("retrieval-scope-mismatch");
    if (fact.key === "retrieval.repositories" && fact.status === "known" && !sameSet(fact.value as string[], scenario.retrievalRepositories)) reasons.push("retrieval-value-mismatch");
    if (fact.key === "scope.languages" && !sameSet(fact.coverage.fileIds, scenario.selectedFileIds)) reasons.push("file-scope-mismatch");
    if (!fact.anchors.some((anchor) => anchor.kind === "index" && anchor.hash === scenario.sourceBaseline)) reasons.push("index-anchor-mismatch");
  }
  if (fact.key.startsWith("change.") && fact.coverage.repositories.some((repo) => !scenario.retrievalRepositories.includes(repo))) reasons.push("change-scope-mismatch");
  return reasons;
}

/** 对一个条件保留所有可信矛盾；偏好也使用同一求值器但不控制许可。 */
function evaluateCondition(condition: ScenarioCondition, group: ScenarioConditionEvaluation["group"], scenario: TaskScenario): ScenarioConditionEvaluation {
  const base = { conditionId: condition.id, group, field: condition.field };
  const facts = scenario.facts.filter((fact) => fact.key === condition.field);
  const trusted = facts.filter((fact) => trustReasons(fact, scenario).length === 0);
  const unknown = (reasons: string[]): ScenarioConditionEvaluation => ({ ...base, result: "unknown", reasons: [...new Set(reasons)] });
  if (trusted.length === 0) return unknown(facts.length === 0 ? ["missing-fact"] : facts.flatMap((fact) => [...trustReasons(fact, scenario), ...fact.reasons]));
  if (trusted.some((fact) => fact.status === "unknown")) return unknown(trusted.flatMap((fact) => fact.reasons));
  const known = trusted.filter((fact): fact is ScenarioFact & { status: "known" } => fact.status === "known");
  if (new Set(known.map((fact) => valueKey(fact.value))).size > 1) return unknown(["conflicting-facts"]);
  const fact = known[0]!;
  const complete = known.every((item) => item.coverage.complete);
  let result: ScenarioTruth;
  if (condition.operator === "contains" || condition.operator === "intersects") {
    const values = fact.value as string[];
    const query = condition.operator === "contains" ? [condition.value as string] : condition.value as string[];
    const found = query.some((value) => values.includes(value));
    result = found ? "true" : complete ? "false" : "unknown";
  } else if (!complete) result = "unknown";
  else if (condition.operator === "eq") result = fact.value === condition.value ? "true" : "false";
  else if (condition.operator === "in") result = (condition.value as (string | number | boolean)[]).includes(fact.value as string | number | boolean) ? "true" : "false";
  else if (condition.operator === "gte") result = (fact.value as number) >= (condition.value as number) ? "true" : "false";
  else result = (fact.value as number) <= (condition.value as number) ? "true" : "false";
  return { ...base, result, reasons: result === "unknown" ? ["incomplete-coverage", ...known.flatMap((item) => item.coverage.reasons)] : ["predicate-evaluated"] };
}

/**
 * 计算已审核规则在单轮事实中的适用性；不授予人工接受、仓库扩展或发布权限。
 * @param memoryRef 完整 K/X 修订引用。
 * @param rule 已审核结构化规则；undefined 表示旧文字条件，得到 legacy unknown。
 * @param scenario 由可信采集器构造的单轮快照。
 * @returns 排除优先的结果、逐条件说明、缺失字段和完整摘要。
 * @throws 引用、规则或事实格式错误时抛错；不能把程序错误吞成 unknown。
 */
export function evaluateScenarioRule(memoryRef: string, rule: ScenarioRule | undefined, scenario: TaskScenario): ScenarioEvaluation {
  if (!/^[KX]:[a-f0-9]{24}:[1-9]\d{0,8}$/.test(memoryRef)) invalid("记忆引用");
  const snapshot = validateScenario(scenario); const factsHash = hash(snapshot);
  const base = { memoryRef, factsHash, ruleHash: rule === undefined ? hash({ legacy: true, engine: SCENARIO_ENGINE_VERSION,
    registry: SCENARIO_REGISTRY_VERSION }) : scenarioRuleHash(rule) };
  if (rule === undefined) return { ...base, result: "unknown", conditions: [], missingFacts: [], reasons: ["legacy-text"] };
  const parsed = parseScenarioRule(rule);
  if (snapshot.engineVersion !== SCENARIO_ENGINE_VERSION || snapshot.registryVersion !== SCENARIO_REGISTRY_VERSION) {
    return { ...base, result: "unknown", conditions: [], missingFacts: [], reasons: ["scenario-version-mismatch"] };
  }
  if (parsed.mode === "scope-only") return { ...base, result: "matched", conditions: [], missingFacts: [], reasons: ["explicit-scope-only"] };
  const conditions = (["requiresAll", "forbidsAny", "prefersAll"] as const).flatMap((group) =>
    parsed[group].map((condition) => evaluateCondition(condition, group, snapshot)));
  const hard = conditions.filter((condition) => condition.group !== "prefersAll");
  const prohibited = hard.some((condition) => condition.group === "forbidsAny" && condition.result === "true");
  const failed = hard.some((condition) => condition.group === "requiresAll" && condition.result === "false");
  const missingFacts = [...new Set(hard.filter((condition) => condition.result === "unknown").map((condition) => condition.field))];
  const result = prohibited || failed ? "blocked" : missingFacts.length > 0 ? "unknown" : "matched";
  const reasons = prohibited ? ["forbidden-condition"] : failed ? ["required-condition-false"] : result === "unknown" ?
    [...new Set(hard.filter((condition) => condition.result === "unknown").flatMap((condition) => condition.reasons))] : ["hard-conditions-satisfied"];
  return { ...base, result, conditions, missingFacts, reasons };
}
