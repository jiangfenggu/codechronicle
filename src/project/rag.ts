/**
 * 项目检索的异步协调入口。
 *
 * Java 对照：本模块相当于应用服务层，协调源码排序、可选外部资料和原生记忆排序，
 * 最后交给 context.ts 装配上下文；不修改源码、知识审核决定或工程事件。
 */
import { sourceChunks, type RankedChunk } from "./chunks";
import { assembleContext, prepareMemoryContext, rankSourceChunks, retrievalScope, type ContextBundle, type ReadRequest, type RetrievalOptions, type RetrievalTrace } from "./context";
import type { ProjectConfig, ProjectIndex } from "./types";
import { searchVectors } from "./vector-store";
import { graphConfig, graphNeighbors, projectGraph } from "./graph";
import { resolveSemanticGraph, semanticNeighbors } from "./semantic-service";
import { assertIndexedBaseline } from "./baseline";
import { createExternalSession } from "./external/session";
import { knowledgeMemoryCandidates } from "./domain-store";
import { experienceMemoryCandidates } from "./experience-store";
import { rankMemories } from "./memory-retrieval";
import { createScenarioSession, isScenarioSession } from "./scenario-session";

/**
 * 为已排序的源码补充可选 K/X 排名，再执行同步上下文装配。
 * @param index 当前项目证据索引。
 * @param query 用户任务问题。
 * @param cfg 已校验的检索配置和预算。
 * @param reads 显式补读的源码范围。
 * @param ranked 最终源码排序，经验仓库范围必须从这份排序推导。
 * @param totalChunks 源码片段总数。
 * @param oversizedLines 未读入的超长行数量。
 * @param options 图线索及外部资料；旧 memory 快照会被本次结果覆盖。
 * @param embedding 可选源码向量统计，与记忆统计分开记录。
 * @returns 完成有效性复核和字符预算裁剪的上下文。
 * @throws 账本损坏、记忆超限或向量请求失败时抛错，不静默降级。
 */
async function assembleRetrievedContext(
  index: ProjectIndex, query: string, cfg: ProjectConfig, reads: ReadRequest[],
  ranked: RankedChunk[], totalChunks: number, oversizedLines: number,
  options: RetrievalOptions, embedding?: RetrievalTrace["embedding"],
): Promise<ContextBundle> {
  // 关闭时不收集或发送 K/X 文本，旧 embedding 配置不会开启新增数据路径。
  let memory: RetrievalOptions["memory"];
  const eligibility = prepareMemoryContext(index, query, cfg, reads, ranked, totalChunks, oversizedLines, options, embedding);
  if (cfg.rag?.memory?.enabled === true && !options.lexicalOnly) {
    const scope = retrievalScope(index, cfg, ranked, options.priorityFiles, reads.map((read) => read.id));
    const candidates = [
      ...knowledgeMemoryCandidates(index, cfg, query, eligibility),
      ...experienceMemoryCandidates(index, cfg, query, scope.repositories, eligibility),
    ];
    const aliasScores=eligibility.aliasScores(candidates);
    memory = await rankMemories(cfg, query, aliasScores?candidates.map(c=>({...c,lexicalScore:aliasScores.get(c.reference)!})):candidates);
  }
  eligibility.assert(index, cfg, query, retrievalScope(index, cfg, ranked, options.priorityFiles, reads.map((read) => read.id)).repositories);
  if (eligibility.session.mode !== "off") await eligibility.session.verify();
  // await 期间可能出现新修订或产物变化；装配器会重新读取账本，不直接信任候选快照。
  return assembleContext(index, query, cfg, reads, ranked, totalChunks, oversizedLines,
    { ...options, memory, memoryEligibility: eligibility }, embedding);
}

/**
 * 为问答、解释、审查和开发构建统一的检索上下文。
 *
 * 源码先做 BM25 与可选向量融合，再补充图和外部线索，最后对 K/X 做可选语义排序并装配。
 * 未开启增强时保留原词法行为；显式开启的向量请求失败时明确报错。
 *
 * @param index 当前源码及 Git 证据索引，由任务入口负责基线校验。
 * @param query 当前任务的问题或需求。
 * @param cfg 已解析的项目配置。
 * @param reads 额外源码行范围，只能指向索引内文件。
 * @param options 任务类型、显式范围和可复用外部会话。
 * @returns Promise 包装的上下文，可类比 CompletableFuture<ContextBundle>，调用方通过 await 获取结果。
 * @throws 网络、配置、证据读取或账本检查失败时抛错，由任务入口阻止旧结果发布。
 * @remarks 按配置请求向量/知识服务并更新派生缓存；不自动审核知识或改写业务代码。
 */
export async function ragContext(
  index: ProjectIndex, query: string, cfg: ProjectConfig,
  reads: ReadRequest[] = [], options: RetrievalOptions = {},
): Promise<ContextBundle> {
  // 无任务入口会话的直接调用同样在任何网络等待前绑定原始输入与配置。
  if (options.scenarioSession !== undefined && !isScenarioSession(options.scenarioSession)) throw new Error("场景会话不能由普通对象伪造");
  const scenarioSession = options.scenarioSession ?? createScenarioSession(index, cfg, options.task ?? "ask", query);
  scenarioSession.assertCurrent(index, cfg, query);
  options = { ...options, scenarioSession, memoryEligibility: undefined };
  const { chunks, oversizedLines } = sourceChunks(index);
  const lexical = rankSourceChunks(chunks, query, options);
  const externalSession = options.externalSession ?? createExternalSession(index, cfg, options.task ?? "ask");
  if (externalSession) {
    const seeds = options.priorityFiles?.length
      ? options.priorityFiles : lexical.slice(0, 3).map((item) => item.chunk.file.id);
    const repositories = new Set(index.files.filter((file) => seeds.includes(file.id)).map((file) => file.repo));
    for (const link of cfg.services ?? []) {
      if (repositories.has(link.from) || repositories.has(link.to)) {
        repositories.add(link.from);
        repositories.add(link.to);
      }
    }
    const externalMaterial = await externalSession.collect(query, repositories, Math.floor(cfg.contextChars * 0.15));
    options = { ...options, externalSession, externalMaterial };
  }
  const graph = projectGraph(index, cfg);
  const semanticGraph = cfg.semanticAnalysis?.enabled && !options.boundary
    ? await resolveSemanticGraph(index, cfg, () => assertIndexedBaseline(index, cfg)) : undefined;
  const settings = graphConfig(cfg);
  // 闭包捕获当前图和配置，类似 Java 中捕获外部变量的 lambda；这里不会创建新线程。
  const graphOptions = (ranked: RankedChunk[]): RetrievalOptions => {
    const seeds = options.priorityFiles?.length
      ? options.priorityFiles : [...new Set(ranked.slice(0, 3).map((item) => item.chunk.file.id))];
    const neighbors = semanticGraph ? semanticNeighbors(semanticGraph, seeds, settings.expansionDepth, settings.expansionLimit)
      : graphNeighbors(graph, seeds, settings.expansionDepth, settings.expansionLimit);
    return { ...options, graph: {
      basis: semanticGraph?.basisHash ?? graph.basis, hints: neighbors.hints, truncated: neighbors.truncated,
      limitations: semanticGraph?.limitations ?? graph.coverage.limitations, unresolvedCalls: semanticGraph?.unresolved.length ?? graph.coverage.unresolvedCalls,
      unresolvedImports: graph.coverage.unresolvedImports,
    } };
  };
  if (!cfg.rag?.embedding || !lexical.length || options.lexicalOnly) {
    return assembleRetrievedContext(index, query, cfg, reads, lexical, chunks.length, oversizedLines, graphOptions(lexical));
  }
  const limit = cfg.rag.maxChunks ?? 2000;
  const vectors = await searchVectors(cfg, chunks, query, limit);
  const shortlist = lexical.slice(0, limit);
  const semantic = vectors.hits.filter((hit) => hit.score > 0);
  const scores = new Map<string, number>();
  // RRF 叠加排名贡献，避免 BM25 词频与余弦值不同的量纲互相压制。
  for (const [position, item] of shortlist.entries()) {
    if (item.score > 0) scores.set(item.chunk.id, 1 / (60 + position + 1));
  }
  for (const [position, hit] of semantic.entries()) {
    scores.set(hit.id, (scores.get(hit.id) ?? 0) + 1 / (60 + position + 1));
  }
  const ranked: RankedChunk[] = lexical
    .map((item) => ({ ...item, score: scores.get(item.chunk.id) ?? 0, reason: "bm25+embedding-rrf" }))
    .sort((left, right) => right.score - left.score
      || left.chunk.file.id.localeCompare(right.chunk.file.id)
      || left.chunk.startLine - right.chunk.startLine);
  return assembleRetrievedContext(index, query, cfg, reads, ranked, chunks.length, oversizedLines, graphOptions(ranked), {
    cacheHits: vectors.stats.cacheHits, candidates: chunks.length, store: vectors.stats,
  });
}
