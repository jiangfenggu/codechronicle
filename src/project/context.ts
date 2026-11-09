/**
 * 同步上下文装配器：把已经排序的源码和记忆放进有限字符预算，并记录实际读入的证据。
 * 异步网络查询由 rag.ts 负责；此处在渲染 K/X 前再次检查账本，排序分数不能充当审核权限。
 */
import type { SourceVectorReceipt } from "./vector-namespace-identity";
import type { MemoryRetrievalResult, MemoryRetrievalTrace, ProjectConfig, ProjectIndex, RetrievalRepositoryScope, SourceFile } from "./types";
import { knowledgeContext } from "./knowledge";
import { acceptedKnowledgeContext } from "./domain-store";
import { lexicalChunks, sourceChunks, terms as tokenize, type RankedChunk, type SourceChunk } from "./chunks";
import { hash } from "./paths";
import { taskPolicy } from "./policies";
import type { GraphHint } from "./graph";
import { acceptedExperienceContext } from "./experience-store";
import type { ExternalMaterial, ExternalTrace, KnowledgeTask } from "./external/types";
import type { ExternalKnowledgeSession } from "./external/session";
import { createScenarioSession, isScenarioSession, type ScenarioSession, type ScenarioRetrievalTrace } from "./scenario-session";
import { collectMemoryEligibility, isMemoryEligibility, type MemoryEligibility } from "./memory-eligibility";
import { scenarioGovernance } from "./scenario-config";

/**
 * 使用共享的中英文分词规则，并去除重复查询词。
 * @param value 待分词的文本。
 * @returns 词集合；Set 可类比 Java 的 Set<String>。
 */
export const terms = (value: string): Set<string> => new Set(tokenize(value));

/**
 * 将片段排名转换为去重后的文件顺序。
 * @param index 当前源码索引。
 * @param query 查询文本。
 * @returns 按首个命中片段排序的文件；文件在地图中出现不等于已经读取其全部内容。
 */
export function rankFiles(index: ProjectIndex, query: string): SourceFile[] {
  const ranked = lexicalChunks(sourceChunks(index).chunks, query);
  const ids = new Set<string>(); const files: SourceFile[] = [];
  for (const { chunk } of ranked) if (!ids.has(chunk.file.id)) { ids.add(chunk.file.id); files.push(chunk.file); }
  return files;
}

/** 模型提出的源码补读请求；行号从 1 开始，缺省终点表示读到文件末尾。 */
export interface ReadRequest { id: string; startLine?: number; endLine?: number }
/** 已实际读入的源码范围及内容，后续引用校验以此为准。 */
export interface SourceSpan { file: string; hash: string; startLine: number; endLine: number; text: string; reason: string }
/** 可序列化的检索轨迹，记录预算、覆盖缺口与实际使用的证据，不保存凭证。 */
export interface RetrievalTrace {
  version: 1;
  queryHash: string;
  policy: string;
  strategy: string;
  totalChunks: number;
  candidateChunks: number;
  oversizedLines: number;
  selected: Omit<SourceSpan, "text">[];
  contextChars: number;
  budget: number;
  unavailable: string[];
  historyIncomplete: string[];
  serviceHints: { from: string; to: string; reason: string }[];
  experiences?: { evidence: string[]; repositories: string[]; budget: number };
  /** 已通过资格及排名门槛但超出正文字符预算的记忆；不混同零分或条数上限。 */
  memoryBudgetOmitted?: string[];
  /** 可选 K/X 语义策略的独立轨迹；selected 只包含最终放入上下文的修订。 */
  memory?: MemoryRetrievalTrace;
  aliases?:import("./term-alias").AliasTrace;
  /** 本轮场景结果与实际 K/X 选中；完整事实保存在 scenario.json。 */
  scenario?: ScenarioRetrievalTrace;
  external?: ExternalTrace;
  embedding?: { cacheHits: number; candidates: number; store?: { backend: string; search: string; indexedChunks: number; upserted: number; removed: number; generation: string; namespaceReceipt?: SourceVectorReceipt } };
  graph?: { basis: string; hints: GraphHint[]; truncated: boolean; limitations: string[]; unresolvedCalls: number; unresolvedImports: number };
}
/** 提供给模型和引用校验器的同一份上下文结果，防止“声称读过”与“实际读入”脱节。 */
export interface ContextBundle { text: string; files: string[]; evidence: Set<string>; spans: SourceSpan[]; trace: RetrievalTrace }
/** 调用方提供的检索辅助信息；不会替代源码、知识和经验的有效性校验。 */
export interface RetrievalOptions {
  /** 内部实验边界只做交集；不授予审核、来源或场景资格，不接受外部扩展材料。 */
  boundary?: RetrievalBoundary;
  priorityFiles?: string[];
  graph?: RetrievalTrace["graph"];
  externalSession?: ExternalKnowledgeSession;
  externalMaterial?: ExternalMaterial;
  task?: KnowledgeTask;
  /** 已通过异步向量查询得到的排序快照，装配时只接受仍有效且修订号一致的条目。 */
  memory?: MemoryRetrievalResult;
  /** 任务入口持有的会话，所有补读轮次复用原来源绑定。 */
  scenarioSession?: ScenarioSession;
  /** 内部共享资格；普通 JSON/Map 不能构造这个授权。 */
  memoryEligibility?: MemoryEligibility;
  /** 明确选择本地同步词法诊断，仍执行全部场景门禁；不会调用向量服务。 */
  lexicalOnly?: boolean;
}

/** 增强模式采用固定观察计划，避免记忆预算反过来改变用来证明条件的文件范围。 */
export interface RetrievalBoundary {
  repositories: readonly string[];
  files: readonly string[];
  memoryReferences: readonly string[];
}
interface SourceObservationPlan { fileIds: string[]; keys: Set<string>; enforced: boolean; boundary: string }
const sourceObservations = new WeakMap<MemoryEligibility, SourceObservationPlan>();
const spanKey = (file: string, start: number, end: number): string => `${file}:${start}:${end}`;
const boundaryHash = (boundary?: RetrievalBoundary): string => hash(JSON.stringify(boundary ?? null));

/** 范围在观察和最终装配处都复核，避免补读、排名或缓存资格绕过集合交集。 */
function bounded(index: ProjectIndex, ranked: RankedChunk[], reads: ReadRequest[], options: RetrievalOptions): RankedChunk[] {
  const boundary = options.boundary;
  if (!boundary) return ranked;
  if (options.graph || options.externalSession || options.externalMaterial) throw new Error("受限检索不接受图或外部材料");
  const allows = (id: string) => boundary.files.includes(id) &&
    index.files.some(file => file.id === id && boundary.repositories.includes(file.repo));
  if (reads.some(read => !allows(read.id)) || options.priorityFiles?.some(id => !allows(id))) throw new Error("受限检索源码范围不符");
  return ranked.filter(item => allows(item.chunk.file.id));
}

/**
 * 确定源码选择和经验检索共用的仓库范围。
 * @param index 当前已索引的文件与仓库。
 * @param cfg 声明服务依赖所在的项目配置。
 * @param ranked 当前源码排序；优先文件未指定时，以前三个片段作为种子。
 * @param priorityFiles 显式审查或任务范围中的文件 ID。
 * @returns 种子、一跳邻居以及它们的并集，不修改任何输入集合。
 * @throws 声明依赖引用未索引仓库时抛错，避免错误映射进入记忆向量请求。
 */
export function retrievalScope(index: ProjectIndex, cfg: ProjectConfig, ranked: RankedChunk[], priorityFiles: string[] = [],
  readFiles: readonly string[] = [], boundary?: RetrievalBoundary): RetrievalRepositoryScope {
  if (boundary) ranked = bounded(index, ranked, readFiles.map(id => ({ id })), { boundary, priorityFiles });
  const allRepoIds = new Set(index.repositories.map((repo) => repo.id));
  for (const link of cfg.services ?? []) {
    if (!allRepoIds.has(link.from) || !allRepoIds.has(link.to)) {
      throw new Error("services 包含未索引的仓库ID，请按 knowledge.md 的仓库清单配置");
    }
  }
  const priority = new Set(priorityFiles);
  const seeds = priority.size ? ranked.filter((item) => priority.has(item.chunk.file.id)) : ranked.slice(0, 3);
  if (readFiles.some((id) => !index.files.some((file) => file.id === id))) throw new Error("场景补读范围包含未索引文件");
  const seedIds = new Set([...priorityFiles, ...readFiles]);
  const seedRepos = new Set([...seeds.map((item) => item.chunk.file.repo),
    ...index.files.filter((file) => readFiles.includes(file.id)).map((file) => file.repo)]);
  const links = (cfg.services ?? []).filter((link) => (!boundary || boundary.repositories.includes(link.from) && boundary.repositories.includes(link.to)) &&
    (seedRepos.has(link.from) || seedRepos.has(link.to))).slice(0, 12);
  const neighbors = new Set(links.flatMap((link) => [link.from, link.to]).filter((id) => !seedRepos.has(id)));
  return { seedIds, seedRepos, links, neighbors, repositories: new Set([...seedRepos, ...neighbors]) };
}

/**
 * 把显式补读请求转成经过边界检查的整行片段。
 * @param index 只允许读取当前索引中的文件。
 * @param reads 文件 ID 和可选行范围。
 * @returns 标记为 explicit-read 的源码片段；不读取任意磁盘路径。
 * @throws 文件未索引或行范围非法时抛错。
 */
function requestedChunks(index: ProjectIndex, reads: ReadRequest[]): RankedChunk[] {
  return reads.flatMap((read) => {
    const file = index.files.find((f) => f.id === read.id);
    if (!file) throw new Error(`模型请求了未索引文件: ${read.id}`);
    const lines = file.text.split(/\r?\n/); const start = read.startLine ?? 1; const end = read.endLine ?? lines.length;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || start > lines.length) {
      throw new Error(`无效源码行范围: ${read.id}`);
    }
    const subset = { ...file, text: lines.slice(start - 1, Math.min(end, lines.length)).join("\n") };
    return sourceChunks({ ...index, files: [subset] }).chunks.map((c) => ({
      chunk: { ...c, file, startLine: c.startLine + start - 1, endLine: c.endLine + start - 1 }, score: 0, reason: "explicit-read",
    }));
  });
}

/**
 * 在总预算内装配用户规范、K/X 记忆、源码和历史，输出可核对的读取轨迹。
 *
 * @param index 当前源码与 Git 证据索引。
 * @param query 当前任务问题，用于原有词法排序和历史检索。
 * @param cfg 预算、服务依赖、规范及可选语义配置。
 * @param reads 已解析的显式补读请求。
 * @param ranked 异步检索阶段得到的源码排名。
 * @param totalChunks 分块总数，供覆盖说明使用。
 * @param oversizedLines 未读入的超长行数量。
 * @param options 图、外部材料和可选 K/X 排序；记忆在此再次通过账本门禁。
 * @param embedding 源码向量检索统计，与 K/X 的 memory 轨迹分别记录。
 * @returns 实际上下文、已读证据集合和预算/覆盖轨迹。
 * @throws 配置、补读范围或规范预算无效时抛错；开启记忆语义却未经过异步排序时也拒绝装配。
 */
function assembleContextInternal(index: ProjectIndex, query: string, cfg: ProjectConfig, reads: ReadRequest[],
  ranked: RankedChunk[], totalChunks: number, oversizedLines: number, options: RetrievalOptions = {},
  embedding?: RetrievalTrace["embedding"], observationOnly = false, eligibility?: MemoryEligibility,
  sourceObservation?: SourceObservationPlan): ContextBundle {
  ranked = bounded(index, ranked, reads, options);
  if (options.boundary && embedding) throw new Error("受限检索只接受 BM25 源码观察");
  if (!observationOnly && cfg.rag?.memory?.enabled && !options.memory && !options.lexicalOnly) {
    throw new Error("记忆语义检索需要通过异步 ragContext 完成排序，不能静默退回同步词法装配");
  }
  const policy = taskPolicy(cfg, "retrieval");
  const limit = cfg.rag?.maxChunks ?? 2000;
  const candidates = ranked.slice(0, limit);
  const { seedIds, seedRepos, links, neighbors, repositories } = retrievalScope(index, cfg, ranked, options.priorityFiles, reads.map((read) => read.id), options.boundary);
  const hinted: RankedChunk[] = [];
  for (const repo of neighbors) {
    const match = ranked.find((r) => r.chunk.file.repo === repo);
    if (match) hinted.push({ ...match, reason: "declared-service-dependency" });
  }
  const scopeChunks: RankedChunk[] = [];
  const bestByFile = new Map<string, RankedChunk>();
  for (const item of ranked) if (!bestByFile.has(item.chunk.file.id)) bestByFile.set(item.chunk.file.id, item);
  for (const id of seedIds) { const match = bestByFile.get(id); if (match) scopeChunks.push({ ...match, reason: "audit-scope" }); }
  const graphChunks = requestedChunks(index, (options.graph?.hints ?? []).map((h) => ({ id: h.file, startLine: h.startLine, endLine: h.endLine })))
    .map((r) => ({ ...r, reason: "static-graph-neighbor" }));
  const externalChunks = requestedChunks(index, [...new Set(options.externalMaterial?.hints.map((hint) => hint.file) ?? [])].map((id) => ({ id })))
    .map((r) => ({ ...r, reason: "external-code-hint-local-read" }));
  const selected = [...requestedChunks(index, reads), ...scopeChunks, ...externalChunks, ...(scopeChunks.length ? [] : candidates.slice(0, 1)),
    ...graphChunks, ...candidates.slice(0, 3), ...hinted, ...candidates];
  const trace: RetrievalTrace = { version: 1, queryHash: hash(query), policy: policy.fingerprint,
    strategy: embedding ? "bm25+embedding-rrf" : "bm25", totalChunks, candidateChunks: candidates.length, oversizedLines,
    selected: [], contextChars: 0, budget: cfg.contextChars, unavailable: [],
    historyIncomplete: Object.entries(index.history).filter(([, h]) => !h.complete).map(([repo]) => repo), serviceHints: links,
    ...(embedding ? { embedding } : {}), ...(options.graph ? { graph: options.graph } : {}) };
  if (totalChunks > limit) trace.unavailable.push(`${totalChunks - limit} chunks outside the final candidate limit; full-corpus vector search remains available when configured`);
  if (options.graph?.truncated) trace.unavailable.push("static graph neighbor expansion limit reached");
  if (oversizedLines) trace.unavailable.push(`${oversizedLines} source lines exceed 8000 characters and were not read`);
  if (index.omissions.length) trace.unavailable.push(`${index.omissions.length} files omitted by source indexing policy`);
  const output: string[] = []; const evidence = new Set<string>(); const spans: SourceSpan[] = []; const fileIds = new Set<string>(); let used = 0;
  const add = (text: string): boolean => {
    if (used + text.length > cfg.contextChars) return false;
    used += text.length; output.push(text); return true;
  };
  if (!add(`检索规范（操作者配置，需遵守）：\n${policy.content}\n`)) throw new Error("上下文预算不足以加载检索规范");
  if (!options.boundary) add(knowledgeContext(index, cfg, Math.floor(cfg.contextChars * 0.05)));
  // 观察阶段保留 K/X 最大 20% 预算，实际装配仅使用这份固定源码计划；观察不额外生成 F 引用。
  if (observationOnly && (options.boundary || scenarioGovernance(cfg).mode !== "off")) used += Math.floor(cfg.contextChars * 0.12) + Math.floor(cfg.contextChars * 0.08);
  // Map 可类比 Java 的 Map<String, Double>。完整修订引用作为键，旧排名无法命中新修订。
  const memoryRanking = options.memory ? new Map(options.memory.ranks.map((rank) => [rank.reference, rank.score])) : undefined;
  if (!observationOnly) {
    const business = acceptedKnowledgeContext(index, cfg, query, Math.floor(cfg.contextChars * 0.12), memoryRanking, eligibility);
    const businessAdded = add(business.text);
    if (businessAdded) for (const id of business.evidence) evidence.add(id);
    const experience = acceptedExperienceContext(index, cfg, query, repositories, Math.floor(cfg.contextChars * 0.08), memoryRanking, eligibility);
    const experienceAdded = add(experience.text);
    if (experienceAdded) {
      for (const id of experience.evidence) evidence.add(id);
      trace.experiences = { evidence: experience.evidence, repositories: [...seedRepos, ...neighbors], budget: Math.floor(cfg.contextChars * 0.08) };
    }
    if (options.boundary) trace.memoryBudgetOmitted = [...business.budgetOmitted, ...experience.budgetOmitted,
      ...(businessAdded ? [] : business.evidence), ...(experienceAdded ? [] : experience.evidence)];
  }
  if (!observationOnly && options.memory) {
    // 有排名不等于已读取：只有复核通过且真正放进预算的引用才进入 selected。
    trace.memory = { ...options.memory.trace, selected: options.memory.ranks.filter((rank) => evidence.has(rank.reference)) };
  }
  const external = options.externalMaterial;
  if (external && (external.coverage.length || external.pages.length || external.hints.length)) {
    const externalTrace: ExternalTrace = { version: 1, config: options.externalSession?.config ?? "", sources: [], hints: external.hints,
      coverage: external.coverage, budget: external.budget };
    trace.external = externalTrace;
    let externalChars = 0;
    for (const page of external.pages) {
      const header = `\n[${page.reference}] 外部Wiki节选（不是已读源码或人工知识；未读部分不能作为依据） provider=${page.provider} service=${page.service} asset=${page.asset} location=${page.location} version=${page.version ?? "未提供"} SHA256=${page.contentHash}\n`;
      const available = Math.min(external.budget - externalChars - header.length - 2, cfg.contextChars - used - header.length - 2);
      if (available < 100) { trace.unavailable.push("外部页面节选未进入上下文：内容预算不足"); continue; }
      // A bounded window near query terms prevents long-page introductions from hiding the hit.
      const word = [...terms(query)].find((term) => page.text.toLowerCase().includes(term.toLowerCase()));
      const match = word ? page.text.toLowerCase().indexOf(word.toLowerCase()) : 0;
      const start = page.text.length <= available ? 0 : Math.max(0, match - Math.floor(available / 4));
      const excerpt = page.text.slice(start, start + available);
      const rendered = `${header}${excerpt}\n`;
      if (add(rendered)) {
        externalChars += rendered.length; evidence.add(page.reference);
        const { text: _fullText, ...metadata } = page;
        externalTrace.sources.push((observationOnly ? undefined : options.externalSession?.usePage(page, excerpt, start)) ?? { ...metadata,
          excerptHash: hash(excerpt), excerptChars: excerpt.length, startChar: start, endChar: start + excerpt.length, truncated: excerpt !== page.text });
      }
    }
    for (const entry of external.coverage) for (const gap of entry.gaps) trace.unavailable.push(`外部 ${entry.service}/${entry.asset}：${gap}`);
    if (external.hints.length && add(`\n外部代码图阅读线索（远程版本仅作线索，不能证明当前调用关系；以实际本地源码为准）：\n${JSON.stringify(external.hints)}\n`) && !observationOnly) options.externalSession?.useHints(external.hints);
  }
  let map = "\n文件地图（符号是线索，不是已解析调用图；地图本身不算已读证据）：\n";
  const seenMap = new Set<string>();
  for (const { chunk } of ranked) {
    const file = chunk.file; if (seenMap.has(file.id)) continue; seenMap.add(file.id);
    const row = `${file.id}: ${file.language}; ${file.symbols.slice(0, 4).map((s) => `${s.name}:L${s.line}`).join(",")}\n`;
    if (map.length + row.length > Math.min(8000, cfg.contextChars * 0.1)) break;
    map += row;
  }
  add(map);
  if (links.length && !add(`\n声明的服务依赖（不是调用链证明）：\n${JSON.stringify(links)}\n`)) trace.unavailable.push("declared service hint text exceeds context budget");
  if (options.graph?.hints.length && !add(`\n静态图关联线索（不是运行时链路，只有实际读取源码后才能作为证据）：\n${JSON.stringify(options.graph.hints)}\n`)) {
    trace.unavailable.push("static graph hint text exceeds context budget");
  }
  const seen = new Set<string>(); let omitted = 0;
  const sourceLimit = cfg.contextChars - Math.min(4000, Math.floor(cfg.contextChars * 0.1));
  for (const { chunk, reason } of selected) {
    const key = `${chunk.file.id}:${chunk.startLine}:${chunk.endLine}`;
    if (sourceObservation?.enforced && !sourceObservation.keys.has(key)) continue;
    if (seen.has(key)) continue; seen.add(key);
    if (!fileIds.has(chunk.file.id) && fileIds.size >= cfg.maxReadFiles) { omitted++; continue; }
    const rendered = `\n[F:${chunk.file.id}] SHA256=${chunk.file.hash} L${chunk.startLine}-L${chunk.endLine} (${reason})\n${chunk.text}\n`;
    if (used + rendered.length > sourceLimit) { omitted++; continue; }
    add(rendered); evidence.add(`F:${chunk.file.id}`); fileIds.add(chunk.file.id);
    const span: SourceSpan = { file: chunk.file.id, hash: chunk.file.hash, startLine: chunk.startLine,
      endLine: chunk.endLine, text: chunk.text, reason };
    spans.push(span); const { text: _text, ...record } = span; trace.selected.push(record);
  }
  if (omitted) trace.unavailable.push(`${omitted} candidate excerpts omitted by context/file budget`);
  if (external && !observationOnly) {
    for (const hint of external.hints) if (!fileIds.has(hint.file)) trace.unavailable.push(`外部代码线索对应源码未进入上下文：${hint.file}`);
    options.externalSession?.useHints(external.hints.filter((hint) => fileIds.has(hint.file)));
    options.externalSession?.requireContext(external, trace.external?.sources ?? [], fileIds);
  }
  const words = terms(query);
  const history = (options.boundary ? [] : Object.entries(index.history)).flatMap(([repo, h]) => h.entries.map((entry) => {
    const tokens = terms(`${entry.subject}\n${entry.body}\n${entry.diff}\n${entry.files.map((f) => f.path).join(" ")}`);
    return { repo, entry, score: [...words].filter((word) => tokens.has(word)).length };
  }));
  history.sort((a, b) => b.score - a.score || b.entry.date.localeCompare(a.entry.date));
  for (const { repo, entry, score } of history.slice(0, 6)) {
    if (!score) continue;
    const id = `C:${repo}:${entry.sha}`;
    if (add(`\n[${id}] ${entry.date} ${entry.subject}\n${entry.body.slice(0, 1200)}\n${entry.diff.slice(0, 2400)}\n（历史节选；不能证明当前有效）\n`)) evidence.add(id);
    else trace.unavailable.push(`history excerpt omitted: ${id}`);
  }
  add(`\n覆盖说明：${JSON.stringify({ unavailable: trace.unavailable, historyIncomplete: trace.historyIncomplete })}\n`);
  trace.contextChars = used;
  return { text: output.join(""), files: [...fileIds], evidence, spans, trace };
}

/**
 * 在网络排序前建立与最终装配共用的有界源码观察及记忆资格。
 * @param index 当前索引。
 * @param query 原任务输入。
 * @param cfg 检索预算与治理配置。
 * @param reads 当前轮已校验的显式补读。
 * @param ranked 最终源码排名；调用方必须在源码向量融合后执行本函数。
 * @param totalChunks 源码片段数量。
 * @param oversizedLines 源码覆盖缺口。
 * @param options 真实任务会话及图/外部材料；不从材料正文生成硬事实。
 * @param embedding 可选源码向量统计。
 * @returns 绑定本轮完整修订与固定源码观察计划的资格对象。
 * @throws 非法资格、输入/范围变化、观察预算或生效规则容量异常时抛错。
 * @remarks Java 对照：共享 Application Service；预观察不会登记外部页面使用，也不增加模型 F 引用。
 */
export function prepareMemoryContext(index: ProjectIndex, query: string, cfg: ProjectConfig, reads: ReadRequest[],
  ranked: RankedChunk[], totalChunks: number, oversizedLines: number, options: RetrievalOptions = {},
  embedding?: RetrievalTrace["embedding"]): MemoryEligibility {
  if (options.scenarioSession !== undefined && !isScenarioSession(options.scenarioSession)) throw new Error("场景会话不能由普通对象伪造");
  if(options.boundary&&cfg.memoryEvolution?.aliasRanking)throw new Error("固定评测范围不支持别名排名");
  ranked = bounded(index, ranked, reads, options);
  const scope = retrievalScope(index, cfg, ranked, options.priorityFiles, reads.map((read) => read.id), options.boundary);
  if (options.memoryEligibility !== undefined) {
    if (!isMemoryEligibility(options.memoryEligibility)) throw new Error("场景资格必须由共享管线构造");
    options.memoryEligibility.assert(index, cfg, query, scope.repositories);
    if (!sourceObservations.has(options.memoryEligibility)) throw new Error("记忆资格缺少本轮源码观察计划");
    if (sourceObservations.get(options.memoryEligibility)!.boundary !== boundaryHash(options.boundary)) throw new Error("记忆资格检索边界已变化");
    return options.memoryEligibility;
  }
  const session = options.scenarioSession ?? createScenarioSession(index, cfg, options.task ?? "ask", query);
  session.assertCurrent(index, cfg, query);
  const preview = assembleContextInternal(index, query, cfg, reads, ranked, totalChunks, oversizedLines,
    options, embedding, true);
  const observed = preview.spans.filter((span) => scope.repositories.has(index.files.find((file) => file.id === span.file)!.repo));
  const fileIds = [...new Set(observed.map((span) => span.file))];
  session.begin([...scope.repositories], fileIds);
  const eligibility = collectMemoryEligibility(index, cfg, query, scope.repositories, session,
    options.boundary ? new Set(options.boundary.memoryReferences) : undefined);
  sourceObservations.set(eligibility, { fileIds, keys: new Set(preview.spans.map((span) => spanKey(span.file, span.startLine, span.endLine))),
    enforced: !!options.boundary || session.mode !== "off", boundary: boundaryHash(options.boundary) });
  return eligibility;
}

/**
 * 同步装配统一场景管线的合格材料；显式 lexicalOnly 可以用于完全本地诊断。
 * @param index 当前索引。
 * @param query 本轮原始输入。
 * @param cfg 项目配置和预算。
 * @param reads 当前轮源码补读。
 * @param ranked 最终源码排名。
 * @param totalChunks 总片段数。
 * @param oversizedLines 未读超长行数。
 * @param options 网络阶段资格、记忆排名及真实任务场景会话。
 * @param embedding 可选源码向量统计，不在这里发起网络请求。
 * @returns 实际材料、来源范围与本轮场景轨迹；selected 只包含实际正文 K/X。
 * @throws 来源/范围变化、强制规则无法评估或同步语义未显式完成时抛错。
 */
export function assembleContext(index: ProjectIndex, query: string, cfg: ProjectConfig, reads: ReadRequest[],
  ranked: RankedChunk[], totalChunks: number, oversizedLines: number, options: RetrievalOptions = {},
  embedding?: RetrievalTrace["embedding"]): ContextBundle {
  if (cfg.rag?.memory?.enabled && !options.memory && !options.lexicalOnly) {
    throw new Error("记忆语义检索需要通过异步 ragContext 完成排序，不能静默退回同步词法装配");
  }
  const eligibility = prepareMemoryContext(index, query, cfg, reads, ranked, totalChunks, oversizedLines, options, embedding);
  const plan = sourceObservations.get(eligibility)!;
  const result = assembleContextInternal(index, query, cfg, reads, ranked, totalChunks, oversizedLines,
    options, embedding, false, eligibility, plan);
  if (plan.enforced && plan.fileIds.some((file) => !result.files.includes(file))) {
    throw new Error("场景源码观察计划未实际进入本轮装配，不能发布旧条件许可");
  }
  const selected = [...result.evidence].filter((reference) => /^[KX]:/.test(reference));
  eligibility.session.select(selected);
  result.trace.scenario = eligibility.session.trace();
  if(eligibility.aliases)result.trace.aliases=eligibility.aliases.trace(selected);
  const excluded = result.trace.scenario.evaluations.filter((evaluation) => !result.trace.scenario!.eligibleReferences.includes(evaluation.memoryRef));
  if (excluded.length) {
    const note = `\n场景记忆覆盖说明：${excluded.length} 条条件未知、被禁止或引擎未启用的记忆未进入正文；仍须以本轮实际源码证据判断。\n`;
    result.trace.unavailable.push(`${excluded.length} memories omitted by scenario eligibility`);
    if (result.trace.contextChars + note.length <= cfg.contextChars) { result.text += note; result.trace.contextChars += note.length; }
  }
  eligibility.assert(index, cfg, query, retrievalScope(index, cfg, ranked, options.priorityFiles, reads.map((read) => read.id), options.boundary).repositories);
  return result;
}

/**
 * 仅供不需要网络的同步词法调用；需要语义检索时应 await ragContext。
 * @param index 当前证据索引。
 * @param query 检索问题。
 * @param cfg 配置；开启 K/X 语义时会明确拒绝同步降级。
 * @param reads 可选的显式源码补读请求。
 * @returns 按词法顺序装配的上下文。
 */
export function projectContext(index: ProjectIndex, query: string, cfg: ProjectConfig, reads: ReadRequest[] = [],
  options: RetrievalOptions = {}): ContextBundle {
  const { chunks, oversizedLines } = sourceChunks(index);
  return assembleContext(index, query, cfg, reads, lexicalChunks(chunks, query), chunks.length, oversizedLines, options);
}

/**
 * 组织源码向量输入，保留文件路径帮助区分相同代码在不同模块中的含义。
 * @param chunk 已索引的整行源码片段。
 * @returns 路径和片段正文；不负责发送请求或存储向量。
 */
export function chunkEmbeddingText(chunk: SourceChunk): string { return `${chunk.file.id}\n${chunk.text}`; }
