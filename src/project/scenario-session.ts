/**
 * 单个任务的场景会话：保存每轮事实、判定与实际选中，并在发布前复核原始来源。
 * Java 对照：这是应用层 Session，持有真实配置/声明引用；不是可从 JSON 恢复的许可令牌。
 * 前一轮结果只留作审计，不能被新一轮直接复用为 matched。
 */
import {isTermAliasSession,type TermAliasSession} from "./term-alias";
import * as path from "node:path";
import { collectTaskScenario } from "./scenario-facts";
import { evaluateScenarioRule, SCENARIO_ENGINE_VERSION, SCENARIO_REGISTRY_VERSION, scenarioRuleHash, scenarioSnapshotHash } from "./scenario-rules";
import { parseScenarioDeclaration, scenarioDeclarationHash, scenarioDeclarationSource, scenarioGovernance, verifyScenarioDeclaration } from "./scenario-config";
import { assertIndexedBaseline, fingerprint } from "./baseline";
import { domainFingerprint } from "./domain-store";
import { projectIdentity } from "./identity";
import { atomicWrite, hash } from "./paths";
import { taskFingerprint } from "./policies";
import type { ChangeSelection } from "./changes";
import type { ProjectConfig, ProjectIndex, ScenarioEvaluation, ScenarioRule, ScenarioTaskDeclaration, ScenarioTaskKind, TaskScenario } from "./types";

/** 真实任务入口提供的范围；声明仓库和实际检索仓库分别保留。 */
export interface ScenarioTaskScope {
  /** 任务入口已核对的明确仓库；有实际范围时优先于声明仓库，但仍独立校验声明。 */
  explicitRepositories?: string[];
  /** 现有变更选择与指纹；保留原引用，任务入口和会话共同复核。 */
  changes?: ChangeSelection;
}

/** retrieval.json 的轻量轨迹；完整事实另存 scenario.json。 */
export interface ScenarioRetrievalTrace {
  /** 从 1 开始的本任务检索轮次，不参与事实或 selectedMemoryHash。 */
  round: number;
  /** 本轮开始时的显式治理策略。 */
  mode: "off" | "observe" | "enforce";
  /** 绑定完整事实、来源、覆盖、输入及引擎版本的 SHA-256。 */
  snapshotHash: string;
  /** 通过基础门禁的修订在本轮的逐条确定性评估。 */
  evaluations: ScenarioEvaluation[];
  /** 仅实际进入最终模型材料的完整 K/X 修订引用，预算外命中不计入。 */
  selected: string[];
  /** 可以参与排序的完整修订引用，不等于实际选中或方法已应用。 */
  eligibleReferences: string[];
}

/** 每轮快照只保存摘要和有来源的元数据，不保存任务或记忆正文。 */
export interface ScenarioSessionRound extends ScenarioRetrievalTrace {
  /** 本轮内部事实；源码元数据锚点不会自动成为回答可引用的 F 范围。 */
  snapshot: TaskScenario;
}

/** 快照深复制只用于公开轨迹；真实配置和声明来源始终保留原引用复核。 */
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const sorted = (values: readonly string[]): string[] => [...new Set(values)].sort();
const sessions = new WeakSet<ScenarioSession>();

/**
 * 会话创建时的索引内容快照，用来在任务期间反复确认“内存中的索引没有被改动”。
 *
 * 原先每次复核都把整个索引（全部源码正文与提交 diff）序列化后再算 SHA-256，一次检索要做多次，
 * 成本随索引体积线性增长。JavaScript 字符串不可变，正文和 diff 只可能被整体替换，
 * 所以这两类大字符串改为逐个直接比较（同一引用时是常数时间），其余字段仍取序列化摘要。
 * 检出范围与整库摘要相同：文件增删/换序、任一元数据字段、任一正文或 diff 的变化都会不相等。
 */
class IndexContentSnapshot {
  readonly #skeleton: string;
  readonly #texts: readonly unknown[];
  readonly #diffs: readonly unknown[];

  constructor(index: ProjectIndex) {
    this.#skeleton = IndexContentSnapshot.skeleton(index);
    this.#texts = index.files.map((file) => file.text);
    this.#diffs = IndexContentSnapshot.diffs(index);
  }

  /** 除正文和 diff 以外的全部字段；键的位置保持不变，只把大字符串换成空串。 */
  private static skeleton(index: ProjectIndex): string {
    return hash(JSON.stringify({ ...index, files: index.files.map((file) => ({ ...file, text: "" })),
      history: Object.fromEntries(Object.entries(index.history).map(([repo, history]) =>
        [repo, { ...history, entries: history.entries.map((entry) => ({ ...entry, diff: "" })) }])) }));
  }

  private static diffs(index: ProjectIndex): unknown[] {
    return Object.values(index.history).flatMap((history) => history.entries.map((entry) => entry.diff));
  }

  /**
   * @param index 会话原索引对象，或调用方传入的另一份索引。
   * @returns 内容与创建会话时完全一致时为 true；结构异常导致无法比较时为 false。
   */
  matches(index: ProjectIndex): boolean {
    try {
      if (index.files.length !== this.#texts.length || index.files.some((file, i) => file.text !== this.#texts[i])) return false;
      const diffs = IndexContentSnapshot.diffs(index);
      if (diffs.length !== this.#diffs.length || diffs.some((diff, i) => diff !== this.#diffs[i])) return false;
      return IndexContentSnapshot.skeleton(index) === this.#skeleton;
    } catch { return false; }
  }
}

/**
 * 单任务场景会话；只能通过 createScenarioSession 创建。
 * @remarks 私有字段保护轮次与原始引用，外部传入的结果标签或引用映射不能修改许可。
 */
export class ScenarioSession {
  /** 原始索引对象，完整内容摘要用于检查内存中的证据变化。 */
  readonly #index: ProjectIndex;
  /** 原始配置对象，不能用 clone 掩盖用户配置在等待期间变化。 */
  readonly #cfg: ProjectConfig;
  /** 由任务入口确定的真实命令，不从模型或问题文本猜测。 */
  readonly #taskKind: ScenarioTaskKind;
  /** 任务输入摘要；会话不保存问题原文。 */
  readonly #inputHash: string;
  /** 原声明对象及其 WeakMap 文件来源，发布时复读原文件。 */
  readonly #declaration?: ScenarioTaskDeclaration;
  /** 原始明确范围和变更选择；不无条件并入新的检索范围。 */
  readonly #scope?: ScenarioTaskScope;
  /** 初始化时的完整配置与规范内容摘要。 */
  readonly #initialConfig: string;
  /** 初始化时的完整索引内容快照，涵盖语言等 fingerprint 之外的元数据。 */
  readonly #initialIndex: IndexContentSnapshot;
  /** 原明确声明语义摘要，包含仓库集合而不仅是 intent。 */
  readonly #initialDeclaration: string;
  /** 原任务明确范围及变更对象摘要。 */
  readonly #initialScope: string;
  /** 原始策略用于失败报告，保存时不重新读取已变为非法的配置。 */
  readonly #initialMode: "off" | "observe" | "enforce";
  /** 初始化时的源码/历史基线；没有 begin 的任务也能保存来源绑定。 */
  readonly #initialBaseline: string;
  /** 原稳定项目身份用于报告，不从已变动对象重新推断。 */
  readonly #initialProject: string;
  /** 可选声明文件原始字节摘要；报告不泄露其绝对路径。 */
  readonly #declarationSourceHash?: string;
  /** 每轮独立记录，公开读取返回深副本。 */
  readonly #rounds: ScenarioSessionRound[] = [];
  /** 最近安全开始轮次时的记忆/事件/产物联合指纹。 */
  #ledger: string;
  readonly #aliases:TermAliasSession[]=[];
  /** 内部工具依赖持续到任务发布；只接受真实注册的只读别名会话。 */
  bindAliases(value:TermAliasSession):void{if(!isTermAliasSession(value))throw new Error("非法别名会话");if(this.#aliases.length>=100)throw new Error("别名检索轮次超过预算");this.#aliases.push(value);}


  /**
   * 捕获真实任务来源，建立注册且不可覆盖方法的实例。
   * @param index 当前已核验的源码/历史索引。
   * @param cfg 原始项目配置对象。
   * @param taskKind 任务入口确定的真实命令。
   * @param input 原始检索输入，只保留摘要。
   * @param declaration 可选明确声明原对象；文件来源不能通过 clone 丢失。
   * @param scope 可选已核对任务范围和变更选择原对象。
   * @throws 子类构造、非法输入、未知/重复仓库、配置或账本损坏时抛错。
   * @remarks 读取配置规范、身份及记忆指纹，不创建身份文件或任务产物，不调用模型/网络。
   */
  constructor(index: ProjectIndex, cfg: ProjectConfig, taskKind: ScenarioTaskKind, input: string,
    declaration?: ScenarioTaskDeclaration, scope?: ScenarioTaskScope) {
    if (new.target !== ScenarioSession) throw new Error("场景会话不能由可覆盖评估方法的子类构造");
    if (typeof input !== "string") throw new Error("场景会话需要原始任务输入");
    const repositories = new Set(index.repositories.map((repo) => repo.id));
    const parsedDeclaration = parseScenarioDeclaration(declaration);
    if (parsedDeclaration.repositories?.some((repo) => !repositories.has(repo))) throw new Error("场景声明包含未索引仓库，不能由显式任务范围覆盖忽略");
    if (scope !== undefined && (!scope || typeof scope !== "object" || Array.isArray(scope) ||
      Object.keys(scope).some((key) => !["explicitRepositories", "changes"].includes(key)))) throw new Error("场景任务范围字段无效");
    if (scope?.explicitRepositories !== undefined && (!Array.isArray(scope.explicitRepositories) || scope.explicitRepositories.length > 2000 ||
      new Set(scope.explicitRepositories).size !== scope.explicitRepositories.length ||
      scope.explicitRepositories.some((repo) => typeof repo !== "string" || !repositories.has(repo)))) throw new Error("场景任务范围包含未索引或重复仓库");
    this.#index = index; this.#cfg = cfg; this.#taskKind = taskKind; this.#inputHash = hash(input);
    this.#declaration = declaration; this.#scope = scope;
    this.#initialConfig = this.configHash(); this.#initialIndex = new IndexContentSnapshot(index);
    this.#initialDeclaration = scenarioDeclarationHash(declaration); this.#initialScope = hash(JSON.stringify(scope ?? null));
    this.#initialMode = scenarioGovernance(cfg).mode; this.#initialBaseline = fingerprint(index);
    this.#initialProject = index.projectId ?? projectIdentity(cfg);
    this.#declarationSourceHash = declaration ? scenarioDeclarationSource(declaration)?.sourceHash : undefined;
    this.#ledger = domainFingerprint(cfg);
    sessions.add(this); Object.freeze(this);
  }

  /**
   * 读取当前实际治理模式，直接构造配置也执行运行时校验。
   * @returns off、observe 或 enforce；缺省为 off。
   * @throws 当前治理配置不合法时抛错，不静默回退。
   * @remarks 只读配置；失败产物使用 initialMode，避免新配置错误覆盖原拒绝原因。
   */
  get mode(): "off" | "observe" | "enforce" { return scenarioGovernance(this.#cfg).mode; }

  /**
   * 计算当前真实配置及操作者规范摘要。
   * @returns 完整配置与 taskFingerprint 的 SHA-256，不返回正文、地址或凭证值。
   * @throws 规范不可读、配置不合法或对象不可序列化时抛错。
   * @remarks 读取规范文件，不写文件；只在管线边界复核，避免逐记忆整库读取。
   */
  private configHash(): string { return hash(JSON.stringify({ cfg: this.#cfg, policy: taskFingerprint(this.#cfg) })); }

  /**
   * 检查原始活对象及本轮输入；不使用初始化时的 clone 来掩盖变化。
   * @param index 可选本轮索引，必须与会话创建时的证据对象一致。
   * @param cfg 可选本轮检索配置；允许提取器有意缩减字符预算，治理与源目录必须一致。
   * @param input 可选本轮检索原文，其摘要必须与任务输入一致。
   * @throws 原配置、声明文件/对象、任务输入、索引或生效记忆来源变化时抛错。
   */
  assertCurrent(index?: ProjectIndex, cfg?: ProjectConfig, input?: string): void {
    for(const aliases of this.#aliases)aliases.assert();
    if (this.configHash() !== this.#initialConfig || !this.#initialIndex.matches(this.#index) ||
      scenarioDeclarationHash(this.#declaration) !== this.#initialDeclaration || hash(JSON.stringify(this.#scope ?? null)) !== this.#initialScope) {
      throw new Error("场景配置、声明、范围或索引在任务期间变化，请重新运行");
    }
    verifyScenarioDeclaration(this.#declaration);
    if (index && index !== this.#index && !this.#initialIndex.matches(index)) throw new Error("场景索引与任务会话不符");
    if (cfg && (cfg.root !== this.#cfg.root || cfg.output !== this.#cfg.output ||
      JSON.stringify(scenarioGovernance(cfg)) !== JSON.stringify(scenarioGovernance(this.#cfg)) ||
      JSON.stringify(cfg.services ?? []) !== JSON.stringify(this.#cfg.services ?? []))) throw new Error("场景检索配置与会话不符");
    if (input !== undefined && hash(input) !== this.#inputHash) throw new Error("场景任务输入已变化，不能复用旧会话");
    if (this.mode !== "off" && domainFingerprint(this.#cfg) !== this.#ledger) throw new Error("场景记忆规则或依据在任务期间变化，请重新运行");
  }

  /**
   * 用本轮真实观察文件建立新快照；旧轮事实不会无条件并入新许可。
   * @param repositories 最终源码排名确定的允许检索仓库。
   * @param observedFileIds 有界源码观察计划实际读取的文件，不能传整个仓库文件图冒充观察。
   * @returns 当前轮次编号。
   * @throws 来源变化、越界观察或事实预算不足时抛错；缺少业务声明仍得到 unknown。
   */
  begin(repositories: readonly string[], observedFileIds: readonly string[]): number {
    this.assertCurrent();
    const settings = scenarioGovernance(this.#cfg);
    const normalizedIndex = this.#index.projectId ? this.#index : { ...this.#index, projectId: projectIdentity(this.#cfg) };
    const explicit = this.#scope?.explicitRepositories ?? this.#declaration?.repositories ?? [];
    const snapshot = collectTaskScenario({ index: normalizedIndex, taskKind: this.#taskKind, inputHash: this.#inputHash,
      sourceBaseline: fingerprint(this.#index), explicitRepositories: [...explicit], retrievalRepositories: sorted(repositories),
      selectedFileIds: sorted(observedFileIds), intent: this.#declaration?.intent, changes: this.#scope?.changes, maxFacts: settings.maxFacts });
    // A 采集器可验证一个明确子集；B 必须额外说明是否观察完整检索范围，未发现不能证明不存在。
    const allFiles = this.#index.files.filter((file) => snapshot.retrievalRepositories.includes(file.repo));
    const seen = new Set(snapshot.selectedFileIds);
    const gaps: string[] = [];
    if (allFiles.some((file) => !seen.has(file.id))) gaps.push("unobserved-source-files");
    if (!this.#index.inventory) gaps.push("missing-source-inventory");
    else for (const repo of snapshot.retrievalRepositories) if ((this.#index.inventory[repo] ?? []).some((file) =>
      !allFiles.some((entry) => entry.id === `${repo}/${file}`))) gaps.push("unindexed-files-in-scope");
    if (this.#index.omissions.some((omission) => snapshot.retrievalRepositories.some((repo) =>
      omission.path === repo || omission.path.startsWith(`${repo}/`)) && omission.reason !== "excluded")) gaps.push("index-coverage-gap");
    const language = snapshot.facts.find((fact) => fact.key === "scope.languages");
    if (language && gaps.length) { language.coverage.complete = false; language.coverage.reasons = sorted([...language.coverage.reasons, ...gaps]); }
    if (!snapshot.complete && settings.mode !== "off") throw new Error("场景事实超过 memoryGovernance.scenario.maxFacts，不能跳过生效条件");
    const round: ScenarioSessionRound = { round: this.#rounds.length + 1, mode: settings.mode, snapshot,
      snapshotHash: scenarioSnapshotHash(snapshot), evaluations: [], eligibleReferences: [], selected: [] };
    this.#rounds.push(round); this.#ledger = domainFingerprint(this.#cfg);
    return round.round;
  }

  /**
   * 获取当前检索轮次。
   * @returns 尚未 begin 时为 0，否则为最近一次独立快照编号。
   * @remarks 不读取文件、不修改快照；编号不参与条件求值或记忆稳定摘要。
   */
  get currentRound(): number { return this.#rounds.length; }

  /**
   * 在本轮评估一个原有门禁已通过的修订，返回治理资格。
   * @param reference 完整 K/X 修订引用。
   * @param rule 已审核修订里的规则；缺省是 legacy unknown，不自动 scope-only。
   * @returns 是否可进入排序；off 排除 conditions，observe 保留 legacy，enforce 排除 legacy。
   * @throws 独立条目上限或来源变化时抛错；相似度不参与此判断。
   */
  evaluate(reference: string, rule?: ScenarioRule): boolean {
    const round = this.#rounds.at(-1); if (!round) throw new Error("场景会话尚未建立本轮事实");
    const previous = round.evaluations.find((item) => item.memoryRef === reference);
    if (previous && rule !== undefined && previous.ruleHash !== scenarioRuleHash(rule)) throw new Error("同轮记忆规则已变化，不能复用先前匹配");
    let evaluation = previous;
    if (!evaluation) {
      if (round.mode !== "off" && round.evaluations.length >= scenarioGovernance(this.#cfg).maxEntries) {
        throw new Error("场景记忆超过 memoryGovernance.scenario.maxEntries，不能跳过生效规则");
      }
      evaluation = evaluateScenarioRule(reference, rule, round.snapshot);
      if (round.mode === "off" && rule?.mode === "conditions") evaluation = { ...evaluation, result: "unknown", conditions: [], missingFacts: [], reasons: ["scenario-engine-off"] };
      round.evaluations.push(evaluation);
    }
    const eligible = rule?.mode === "scope-only" || (rule?.mode === "conditions" ? round.mode !== "off" && evaluation.result === "matched" : round.mode !== "enforce");
    if (eligible && !round.eligibleReferences.includes(reference)) round.eligibleReferences.push(reference);
    return eligible;
  }

  /**
   * 由装配器回填本轮实际正文选中，不能把排名或预算外命中计为已读取。
   * @param references ContextBundle.evidence 中最终实际出现的完整 K/X 修订引用。
   * @returns 无返回值；更新当前轮的去重排序 selected。
   * @throws 尚无轮次或出现未通过本轮资格的引用时抛错。
   * @remarks 只修改内部轨迹，不改变账本审核、规则、源码或磁盘产物。
   */
  select(references: readonly string[]): void {
    const round = this.#rounds.at(-1); if (!round) throw new Error("场景会话尚未建立事实");
    if (references.some((reference) => !round.eligibleReferences.includes(reference))) throw new Error("场景实际选中包含未通过资格的记忆");
    round.selected = sorted(references);
  }

  /**
   * 返回当前轮轻量检索轨迹的独立深副本。
   * @returns 轮次、模式、事实摘要、评估、合格引用及实际 selected，不含完整事实正文。
   * @throws 尚无检索轮次时抛错。
   * @remarks 不读写文件；修改返回值不能修改会话事实或许可。
   */
  trace(): ScenarioRetrievalTrace {
    const round = this.#rounds.at(-1); if (!round) throw new Error("场景会话没有可保存轮次");
    const { snapshot: _snapshot, ...trace } = round; return copy(trace);
  }

  /**
   * 计算最新实际记忆和相关事实/规则的稳定摘要。
   * @returns SHA-256；没有检索轮次时返回确定性的空摘要。
   * @throws 内部轨迹无法序列化时抛错。
   * @remarks 不包含轮次和时间，相同事实/范围/修订/规则跨补读或修复轮次摘要相同；不读写文件。
   */
  selectedMemoryHash(): string {
    const round = this.#rounds.at(-1);
    return hash(JSON.stringify(round ? { selected: round.selected, facts: round.snapshotHash,
      rules: round.evaluations.filter((item) => round.selected.includes(item.memoryRef)).map((item) => [item.memoryRef, item.ruleHash]) } : null));
  }

  /**
   * 保存所有检索轮次的独立事实、评估与实际选中。
   * @param directory 任务入口已验证的本次运行产物目录。
   * @returns 无返回值；原子写入该目录的 scenario.json。
   * @throws 目标目录不可写或原子文件写入失败时抛错。
   * @remarks 使用初始身份/模式/来源摘要，拒绝结果也可留痕；不保存模型草稿或 K/X 正文。
   */
  save(directory: string): void {
    atomicWrite(path.join(directory, "scenario.json"), JSON.stringify(this.report(), null, 2));
  }

  /**
   * 返回完整场景诊断报告的独立深副本。
   * @returns 原输入、声明来源、基线、配置摘要与所有轮次；无 begin 时 rounds 为空。
   * @throws 内部诊断数据不可序列化时抛错。
   * @remarks 只读取已捕获状态，无文件/网络副作用，不包含模型草稿、K/X 正文或声明文件路径。
   */
  report() {
    return copy({ version: 1, projectId: this.#initialProject,
      taskKind: this.#taskKind, inputHash: this.#inputHash, mode: this.#initialMode, engineVersion: SCENARIO_ENGINE_VERSION,
      registryVersion: SCENARIO_REGISTRY_VERSION, declarationHash: this.#initialDeclaration, declarationSourceHash: this.#declarationSourceHash,
      sourceBaseline: this.#initialBaseline, scopeHash: this.#initialScope, configFingerprint: this.#initialConfig,
      currentRound: this.currentRound, rounds: this.#rounds });
  }

  /**
   * 发布前统一复核最新实际使用轮次、原来源文件和现存源码基线。
   * @returns 全部来源一致时 resolve；没有检索轮次的任务仍检查原始配置与声明。
   * @throws 原输入、声明、规则、依据、事实范围或实时源码变化时 reject，不发布旧结论。
   */
  async verify(): Promise<void> {
    this.assertCurrent();
    if (this.#index.inventory) await assertIndexedBaseline(this.#index, this.#cfg);
    else if (this.mode !== "off") throw new Error("场景发布需要完整已索引源码基线");
    this.assertCurrent();
    const latest = this.#rounds.at(-1);
    if (latest && scenarioSnapshotHash(latest.snapshot) !== latest.snapshotHash) throw new Error("场景事实快照已变化");
  }
}

/**
 * 创建保留原始来源引用的单任务会话。
 * @param index 已核验索引。
 * @param cfg 原始项目配置。
 * @param taskKind 真实任务命令。
 * @param input 原始检索输入。
 * @param declaration 可选明确声明原对象。
 * @param scope 可选明确范围和变更选择原对象。
 * @returns 已注册、实例方法不能被覆盖的 ScenarioSession。
 * @throws 构造器发现非法来源或账本/配置损坏时抛错。
 * @remarks Java 对照：Application Session 工厂；读取来源指纹，不创建输出或调用网络。
 */
export function createScenarioSession(index: ProjectIndex, cfg: ProjectConfig, taskKind: ScenarioTaskKind, input: string,
  declaration?: ScenarioTaskDeclaration, scope?: ScenarioTaskScope): ScenarioSession {
  return new ScenarioSession(index, cfg, taskKind, input, declaration, scope);
}

/**
 * 对真实任务会话执行统一发布复核。
 * @param session 已注册的任务会话。
 * @returns 全部来源一致时 resolve。
 * @throws 伪造会话、配置/声明/事实/规则/基线变化时 reject。
 * @remarks 复读来源文件与 Git/源码基线，不写账本或产物。
 */
export async function verifyScenarioSnapshot(session: ScenarioSession): Promise<void> {
  if (!isScenarioSession(session)) throw new Error("不能验证伪造场景会话");
  await session.verify();
}

/**
 * 检查对象是否由本模块实际构造并注册。
 * @param value 未信任的调用方对象。
 * @returns 只有本模块注册的真实实例为 true；类型断言或同形 JSON 不能生成该保证。
 * @remarks WeakSet 检查无文件/网络副作用，不宣称抵抗任意恶意同进程代码。
 */
export function isScenarioSession(value: unknown): value is ScenarioSession {
  return typeof value === "object" && value !== null && sessions.has(value as ScenarioSession);
}
