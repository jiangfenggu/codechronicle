/**
 * 从现有可信任务与索引元数据构造有界场景快照。
 *
 * Java 对照：这是受限 Provider/Adapter，组合已核验 DTO；不读文件、不执行代码，
 * 不接收客户端自报的 observed、已匹配结果、模型正文或任意事实数组。
 * 本模块构造单轮事实；B 阶段的观察覆盖、输入保持和发布实时复核由 scenario-session 负责。
 */
import { createHash } from "node:crypto";
import type { ChangeSelection } from "./changes";
import type { ProjectIndex, ScenarioCoverage, ScenarioFact, ScenarioFactAnchor, ScenarioFactKey, ScenarioValue, TaskScenario, ScenarioTaskKind } from "./types";
import {
  SCENARIO_ENGINE_VERSION, SCENARIO_FIELDS, SCENARIO_MAX_FACTS, SCENARIO_REGISTRY_VERSION,
  SCENARIO_TASK_KINDS, scenarioSnapshotHash,
} from "./scenario-rules";

/** 采集只接收应用入口已取得的索引与任务元数据；不是 HTTP 请求的直接绑定类型。 */
export interface CollectTaskScenarioInput {
  /** 当前已核验的项目索引，必须有稳定 projectId。 */
  index: ProjectIndex;
  /** 实际执行的命令，不能从问题中的词语猜测。 */
  taskKind: ScenarioTaskKind;
  /** 原始任务输入 SHA-256，不存正文。 */
  inputHash: string;
  /** 由任务入口计算并核验的源码/历史基线 SHA-256。 */
  sourceBaseline: string;
  /** 校验后的用户明确仓库选择，缺省表示没有明确指定。 */
  explicitRepositories?: string[];
  /** 最终检索管线允许的仓库；不会自行添加邻接仓库。 */
  retrievalRepositories: string[];
  /** 可选的明确文件观察范围；缺省观察检索仓库的索引文件。 */
  selectedFileIds?: string[];
  /** 操作者明确提交的业务任务意图，绝不能由模型填入此参数。 */
  intent?: string;
  /** 可选现有变更选择；只有指纹、HEAD、范围及结构可核对时使用。 */
  changes?: ChangeSelection;
  /** 事实预算 1～128，默认 128；省略的字段保留为 unknown。 */
  maxFacts?: number;
}

/** 哈希仅用于来源摘要，不导入带文件系统操作的辅助函数。 */
function hash(text: string): string { return createHash("sha256").update(text).digest("hex"); }
/** 不在异常正文回显任务、路径或候选内容。 */
function invalid(label: string): never { throw new Error(`场景采集${label}无效`); }
/** 接受普通 DTO 对象，拒绝数组与自定义实例。 */
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}
/** 有界无控制字符文本，保留大小写及空白的原始语义。 */
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && value.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(value);
}
/** SHA-256 的唯一表示。 */
function digest(value: unknown): value is string { return typeof value === "string" && /^[a-f0-9]{64}$/.test(value); }
/** 固定顺序集合防止输入数组顺序改变事实语义，同时避免修改调用方数据。 */
function list(value: unknown, max: number, length: number): string[] {
  if (!Array.isArray(value) || value.length > max || !value.every((item) => text(item, length))) invalid("范围");
  return [...new Set(value as string[])].sort();
}
/** 构造来源锚点；元数据内部引用不等于模型读取源码行。 */
function anchor(kind: ScenarioFactAnchor["kind"], reference: string, sourceHash: string): ScenarioFactAnchor {
  return { kind, reference, hash: sourceHash };
}
/** 构造独立覆盖 DTO；克隆数组，防止多个事实共享可变集合。 */
function coverage(repositories: string[], fileIds: string[], complete: boolean, reasons: string[] = []): ScenarioCoverage {
  return { repositories: [...repositories], fileIds: [...fileIds], complete, reasons: [...reasons] };
}

/** 验证变更选择自身指纹，不能仅依赖调用方填写的 fingerprint 字段。 */
function validateChanges(selection: ChangeSelection, index: ProjectIndex, repositories: string[]): { current: boolean; complete: boolean; reasons: string[] } {
  if (!record(selection) || selection.mode !== "base-to-worktree" || !text(selection.repo, 128) ||
    typeof selection.base !== "string" || !/^[a-f0-9]{40,64}$/.test(selection.base) ||
    (selection.head !== null && (typeof selection.head !== "string" || !/^[a-f0-9]{40,64}$/.test(selection.head))) ||
    !digest(selection.fingerprint) || !Number.isSafeInteger(selection.excludedPaths) || selection.excludedPaths < 0 ||
    !Array.isArray(selection.files) || selection.files.length > 20000 || !Array.isArray(selection.focusReads) ||
    selection.focusReads.length > 20000 || !Array.isArray(selection.unavailable) || selection.unavailable.length > 20000) invalid("变更选择");
  if (Object.keys(selection).some((key) => !["mode", "repo", "base", "head", "files", "excludedPaths", "focusReads", "unavailable", "fingerprint"].includes(key))) invalid("变更字段");
  if (!repositories.includes(selection.repo) || !index.repositories.some((repo) => repo.id === selection.repo && repo.git)) invalid("变更仓库");
  for (const file of selection.files) {
    if (!record(file) || !text(file.file, 1024) || !file.file.startsWith(selection.repo + "/") ||
      !text(file.status, 32) || typeof file.indexed !== "boolean" || (file.reason !== undefined && !text(file.reason, 256)) ||
      Object.keys(file).some((key) => !["file", "status", "indexed", "reason"].includes(key))) invalid("变更文件");
  }
  if (new Set(selection.files.map((file) => file.file)).size !== selection.files.length ||
    !selection.unavailable.every((reason) => text(reason, 1024))) invalid("变更覆盖");
  for (const read of selection.focusReads) {
    if (!record(read) || !text(read.id, 1024) || Object.keys(read).some((key) => !["id", "startLine", "endLine"].includes(key)) ||
      typeof read.startLine !== "number" || !Number.isSafeInteger(read.startLine) || read.startLine < 1 ||
      typeof read.endLine !== "number" || !Number.isSafeInteger(read.endLine) || read.endLine < read.startLine ||
      !selection.files.some((file) => file.file === read.id && file.indexed && file.status !== "D") ||
      !index.files.some((file) => file.id === read.id && typeof file.text === "string" && read.endLine! <= file.text.split(/\r?\n/).length)) invalid("变更补读范围");
  }
  const data = { ...selection, fingerprint: undefined };
  if (hash(JSON.stringify(data)) !== selection.fingerprint) invalid("变更指纹");
  const current = index.repositories.find((repo) => repo.id === selection.repo)!.head === selection.head;
  const reasons = [
    ...(current ? [] : ["change-head-mismatch"]),
    ...(selection.excludedPaths > 0 ? ["excluded-change-paths"] : []),
    ...(selection.unavailable.length > 0 ? ["change-coverage-gap"] : []),
  ];
  return { current, complete: current && reasons.length === 0, reasons };
}

/**
 * 采集当前可信元数据，不从记忆、模型结论或外部材料生成硬事实。
 * @param input 应用入口提供的已核验索引、范围、真实任务种类及明确声明。
 * @returns 来源、覆盖、版本和预算缺口完整的独立任务快照。
 * @throws 未知输入字段、非法身份/摘要、越界仓库/文件或损坏变更选择时抛错。
 *
 * 没有 intent 得到 unknown；缺少 inventory 或索引遗漏时语言集合只证明已观察到的元素。
 * 事实预算不足只标记本轮省略，不把省略的事实转换成 false。
 */
export function collectTaskScenario(input: CollectTaskScenarioInput): TaskScenario {
  if (!record(input) || Object.keys(input).some((key) => ![
    "index", "taskKind", "inputHash", "sourceBaseline", "explicitRepositories", "retrievalRepositories", "selectedFileIds", "intent", "changes", "maxFacts",
  ].includes(key))) invalid("输入");
  const { index } = input;
  if (!record(index) || index.version !== 1 || !text(index.projectId, 128) || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(index.projectId) ||
    !Array.isArray(index.repositories) || index.repositories.length > 2000 || !Array.isArray(index.files) || index.files.length > 200000 ||
    !Array.isArray(index.omissions) || !SCENARIO_TASK_KINDS.includes(input.taskKind) || !digest(input.inputHash) || !digest(input.sourceBaseline)) invalid("项目或任务");
  if (input.intent !== undefined && !text(input.intent, 256)) invalid("操作者声明");
  const maxFacts = input.maxFacts === undefined ? SCENARIO_MAX_FACTS : input.maxFacts;
  if (!Number.isSafeInteger(maxFacts) || maxFacts < 1 || maxFacts > SCENARIO_MAX_FACTS) invalid("事实预算");
  const available = new Set(index.repositories.map((repo) => repo.id));
  if (index.repositories.some((repo) => !record(repo) || !text(repo.id, 128)) || available.size !== index.repositories.length) invalid("索引仓库");
  const explicitRepositories = input.explicitRepositories === undefined ? [] : list(input.explicitRepositories, 2000, 128);
  const retrievalRepositories = list(input.retrievalRepositories, 2000, 128);
  if ([...explicitRepositories, ...retrievalRepositories].some((repo) => !available.has(repo))) invalid("未知仓库");
  const fileMap = new Map(index.files.map((file) => [file.id, file]));
  if (fileMap.size !== index.files.length || index.files.some((file) => !record(file) || !text(file.id, 1024) || !text(file.repo, 128) ||
    !text(file.path, 1024) || file.id !== `${file.repo}/${file.path}` || !available.has(file.repo) || !text(file.language, 256) || !digest(file.hash))) invalid("索引文件");
  const selectedFileIds = input.selectedFileIds === undefined ?
    index.files.filter((file) => retrievalRepositories.includes(file.repo)).map((file) => file.id).sort() : list(input.selectedFileIds, 20000, 1024);
  if (selectedFileIds.length > 20000 || selectedFileIds.some((id) => !fileMap.has(id) || !retrievalRepositories.includes(fileMap.get(id)!.repo))) invalid("文件观察范围");
  const files = selectedFileIds.map((id) => fileMap.get(id)!);
  const languageReasons: string[] = [];
  if (input.selectedFileIds === undefined) {
    if (index.inventory === undefined) languageReasons.push("missing-source-inventory");
    else if (!record(index.inventory)) invalid("索引清单");
    else for (const repo of retrievalRepositories) {
      const inventory = index.inventory[repo];
      if (!Array.isArray(inventory) || inventory.length > 200000 || inventory.some((path) => !text(path, 1024))) invalid("索引清单");
      if (inventory.some((path) => !fileMap.has(`${repo}/${path}`))) languageReasons.push("unindexed-files-in-scope");
    }
  }
  if (files.some((file) => file.language === "Text/unknown")) languageReasons.push("unsupported-language-metadata");
  if (index.omissions.some((omission) => !record(omission) || !text(omission.path, 1024) || !text(omission.reason, 1024))) invalid("索引缺口");
  if (input.selectedFileIds === undefined && index.omissions.some((omission) => retrievalRepositories.some((repo) =>
    omission.path === repo || omission.path.startsWith(repo + "/")) && omission.reason !== "excluded")) languageReasons.push("index-coverage-gap");
  const declarationHash = hash(JSON.stringify({ intent: input.intent ?? null }));
  const taskAnchor = anchor("task", `task:${input.taskKind}`, input.inputHash);
  const indexAnchor = anchor("index", "source-baseline", input.sourceBaseline);
  const declarationAnchor = anchor("declaration", "operator-intent", declarationHash);
  const facts: ScenarioFact[] = [];
  const add = (key: ScenarioFactKey, source: ScenarioFact["source"], anchors: ScenarioFactAnchor[], range: ScenarioCoverage,
    value: ScenarioValue | undefined, reasons: string[] = [], current = true): void => {
    const metadata = { key, source, providerVersion: SCENARIO_FIELDS[key].providerVersion, current, baselineHash: input.sourceBaseline,
      anchors: anchors.map((item) => ({ ...item })), coverage: range, reasons: [...reasons] };
    facts.push(value === undefined ? { ...metadata, status: "unknown" } : { ...metadata, status: "known", value });
  };
  add("task.kind", "observed", [taskAnchor], coverage([], [], true), input.taskKind);
  add("task.explicitRepositories", "observed", [taskAnchor], coverage(explicitRepositories, [], true), explicitRepositories);
  add("retrieval.repositories", "observed", [indexAnchor], coverage(retrievalRepositories, [], true), retrievalRepositories);
  add("scope.languages", "observed", [indexAnchor], coverage(retrievalRepositories, selectedFileIds, languageReasons.length === 0,
    [...new Set(languageReasons)]), [...new Set(files.map((file) => file.language.toLowerCase()))].sort());
  add("task.intent", "declared", [declarationAnchor], coverage([], [], true), input.intent,
    input.intent === undefined ? ["missing-operator-intent"] : []);
  if (input.changes !== undefined) {
    const state = validateChanges(input.changes, index, retrievalRepositories);
    const changedFiles = input.changes.files.map((file) => file.file).sort();
    const changeAnchor = anchor("change", `change:${input.changes.repo}:${input.changes.base}`, input.changes.fingerprint);
    add("change.files", "observed", [changeAnchor], coverage([input.changes.repo], changedFiles, state.complete, state.reasons),
      state.current ? changedFiles : undefined, state.current ? [] : ["change-head-mismatch"], state.current);
    add("change.fileCount", "observed", [changeAnchor], coverage([input.changes.repo], changedFiles, state.complete, state.reasons),
      state.complete ? changedFiles.length : undefined, state.complete ? [] : state.reasons, state.current);
  } else {
    add("change.files", "observed", [], coverage([], [], false, ["no-change-selection"]), undefined, ["no-change-selection"]);
    add("change.fileCount", "observed", [], coverage([], [], false, ["no-change-selection"]), undefined, ["no-change-selection"]);
  }
  const scenario: TaskScenario = { version: 1, projectId: index.projectId, taskKind: input.taskKind, inputHash: input.inputHash,
    sourceBaseline: input.sourceBaseline, explicitRepositories: [...explicitRepositories], retrievalRepositories: [...retrievalRepositories],
    selectedFileIds, declarationHash, engineVersion: SCENARIO_ENGINE_VERSION, registryVersion: SCENARIO_REGISTRY_VERSION,
    facts: facts.slice(0, maxFacts), complete: facts.length <= maxFacts, reasons: facts.length <= maxFacts ? [] : ["fact-budget-exceeded"] };
  scenarioSnapshotHash(scenario);
  return scenario;
}
