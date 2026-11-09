/**
 * 自有知识与经验的可选语义排序层。
 *
 * 本模块只接收调用方已经核验过的候选，不读取知识账本，也不决定候选是否通过审核、
 * 是否仍有有效证据或是否处于当前仓库范围。这个职责边界可以类比 Java 服务层调用
 * 一个独立的排序组件：排序结果不能反过来修改服务层已经作出的权限和有效性判断。
 *
 * 词法排名和向量排名分别计算，再使用 RRF 合并。向量相似度仅表示文本接近程度，
 * 不表示知识正确、经验适用或结论具有相应的置信度。
 */
import { cosine, embedTexts } from "./embeddings";
import { projectIdentity } from "./identity";
import { hash } from "./paths";
import type { EmbeddingExecutionControl } from "./embedding-execution";
import type {
  MemoryCandidate,
  MemoryRank,
  MemoryRetrievalResult,
  ProjectConfig,
} from "./types";

/**
 * RRF 的平滑常数，与源码混合检索使用的值一致。
 * 排名从 1 开始，第 n 名贡献 1 / (60 + n)，而不是直接叠加量纲不同的词频和余弦值。
 */
const RRF_OFFSET = 60;

/**
 * 记忆文本表示及排序算法的版本标记。
 * 改变输入文本的组织方式或排名语义时应升级版本，使缓存与检索轨迹能够区分新旧实现。
 */
const MEMORY_RETRIEVAL_VERSION = "memory-v1";

/**
 * 把一份已经排好序的榜单累加到 RRF 得分表。
 *
 * `Map<string, number>` 可以类比 Java 的 `Map<String, Double>`：以完整修订引用为键，
 * 保存该条目在不同榜单获得的累计分数。只按排名累加，可避免高词频压过余弦值的尺度差异。
 *
 * @param ranked 一种检索方式的正向命中榜单，已经按分数降序和引用升序排序。
 * @param scores 当前累计分数表；本函数会原地更新这张表，不修改输入榜单或候选对象。
 * @returns 无返回值；累计结果保存在调用方提供的 `scores` 中。
 */
function accumulateRanks(ranked: readonly MemoryRank[], scores: Map<string, number>): void {
  for (const [index, rank] of ranked.entries()) {
    const position = index + 1;
    const contribution = 1 / (RRF_OFFSET + position);
    const previous = scores.get(rank.reference) ?? 0;
    scores.set(rank.reference, previous + contribution);
  }
}

/**
 * 对已通过门禁的 K/X 候选进行可选的词法与语义融合排序。
 *
 * 默认关闭：只有 `cfg.rag.memory.enabled === true` 才会进入语义路径。知识 K 和经验 X
 * 分别形成自己的词法/语义榜单，避免知识条目数量改变经验在其独立上下文预算中的排名。
 * 所有候选都会返回；两种检索方式均未命中的条目保留 `score: 0`，最终是否读入由上下文层决定。
 *
 * Java 阅读提示：`Promise<T>` 可以类比表示未来结果的 `CompletableFuture<T>`。`await`
 * 等待网络结果时会把执行权交回 JavaScript 事件循环，本函数并不会因此创建一条 Java 式工作线程。
 * `readonly MemoryCandidate[]` 禁止本函数通过这个数组引用增删或重排元素，不等同于运行时冻结对象；
 * 因此这里始终创建新的排名对象和排序数组，也不会改写候选对象。
 *
 * @param cfg 已解析的项目配置；开启功能时必须包含 embedding 服务及记忆检索限制。
 * @param query 当前任务的问题原文，只用于向量请求；检索轨迹不保存该原文。
 * @param candidates 调用方已完成审核、证据有效性、冲突/替代和项目/仓库范围检查的候选。
 * 每个 `reference` 必须唯一，并包含 K/X 前缀、条目 ID 和修订号。
 * @param execution 可选内部执行器配置，隔离缓存输出并拦截请求；绝不替换原生权威配置。
 * @returns 关闭时返回 `undefined`，由调用方继续原有词法流程；开启时返回全部候选的融合排名和脱敏轨迹。
 * 轨迹中的 `selected` 初始为空，由上下文层填入实际进入模型上下文的条目。
 * @throws 开启但缺少 embedding、候选超过上限或引用重复时，在向量请求前抛错。
 * 项目身份损坏、向量服务失败或返回非法向量时同样抛错，不静默回退为词法检索。
 * @remarks 开启且存在候选时会读取项目身份，调用配置的向量服务，并读写项目输出目录中的
 * 内容哈希向量缓存；重复输入可只读缓存而不发请求。关闭或候选为空时不发起记忆向量请求。
 * 原生知识账本、审核决定和源码文件均不在本模块的写入范围内。
 */
export async function rankMemories(
  cfg: ProjectConfig,
  query: string,
  candidates: readonly MemoryCandidate[],
  execution?: { cacheConfig: ProjectConfig; control: EmbeddingExecutionControl },
): Promise<MemoryRetrievalResult | undefined> {
  const settings = cfg.rag?.memory;

  // 提前返回必须先于身份、凭证和缓存访问，旧 embedding 配置不会自动获得发送 K/X 的权限。
  if (settings?.enabled !== true) {
    return undefined;
  }

  const embedding = cfg.rag?.embedding;
  if (!embedding) {
    throw new Error("记忆语义检索需要配置 rag.embedding");
  }
  if (candidates.length > settings.maxEntries) {
    throw new Error("有效记忆条目超过 rag.memory.maxEntries，无法完整进行语义检索；请缩小范围或提高上限");
  }

  const references = new Set(candidates.map((candidate) => candidate.reference));
  if (references.size !== candidates.length) {
    throw new Error("记忆语义检索候选包含重复修订引用");
  }

  // 轨迹只保存摘要：正文先变为内容哈希，再与完整修订引用一起形成此次候选集合的指纹。
  // 排序副本保证输入顺序变化不会无意义地改变 generation，也不改变调用方的候选数组。
  const manifest = candidates
    .map((candidate) => [candidate.reference, candidate.kind, hash(candidate.text)])
    .sort((left, right) => left[0]!.localeCompare(right[0]!));
  const generation = hash(JSON.stringify([MEMORY_RETRIEVAL_VERSION, manifest]));
  const result: MemoryRetrievalResult = {
    ranks: [],
    trace: {
      strategy: "lexical+embedding-rrf",
      eligibleKnowledge: candidates.filter((candidate) => candidate.kind === "knowledge").length,
      eligibleExperiences: candidates.filter((candidate) => candidate.kind === "experience").length,
      cacheHits: 0,
      cacheReferenceVersion: 1,
      cacheReferences: [],
      minSimilarity: settings.minSimilarity,
      generation,
      selected: [],
    },
  };

  // 空集合没有可排序的条目；不为获得一个用不到的问题向量而访问外部服务。
  if (candidates.length === 0) {
    return result;
  }

  const cacheScope = `${MEMORY_RETRIEVAL_VERSION}:${projectIdentity(cfg)}`;
  // 权威配置只读；专属缓存配置仅交给缓存生产者，不能用于加载 K/X 账本。
  const cacheConfig = execution?.cacheConfig ?? cfg;
  if (execution && projectIdentity(cacheConfig) !== projectIdentity(cfg)) throw new Error("记忆评测缓存项目身份不符");
  const texts = candidates.map((candidate) => candidate.text);
  const ownership = cacheConfig.cacheMaintenance === undefined ? undefined : { cfg: cacheConfig, dependencies: [
    [{ kind: "query" as const, reference: null, hash: hash(query) }],
    ...candidates.map(candidate => [{ kind: "memory-revision" as const, reference: candidate.reference, hash: hash(candidate.text) }]),
  ] };
  const embedded = await embedTexts(embedding, cacheConfig.output, [query, ...texts], cacheScope, ownership, execution?.control);
  result.trace.cacheHits = embedded.cacheHits;
  result.trace.cacheReferences = [...new Set(embedded.cacheFiles)].sort();

  // embedTexts 保证输出数量与输入数量一致，并已校验非零向量、有限数值和统一维度。
  // 下标 0 对应问题；第 i 个候选对应下标 i + 1。非空断言 ! 只告知编译器这一已验证约定。
  const queryVector = embedded.vectors[0]!;
  const groupedRanks = candidates.map((candidate, index) => ({
    kind: candidate.kind,
    rank: {
      reference: candidate.reference,
      lexicalScore: candidate.lexicalScore,
      semanticScore: cosine(queryVector, embedded.vectors[index + 1]!),
      score: 0,
    },
  }));
  const scores = new Map<string, number>();
  const kinds: MemoryCandidate["kind"][] = ["knowledge", "experience"];

  for (const kind of kinds) {
    const group = groupedRanks
      .filter((item) => item.kind === kind)
      .map((item) => item.rank);

    const lexical = group
      .filter((rank) => rank.lexicalScore > 0)
      .sort((left, right) => right.lexicalScore - left.lexicalScore || left.reference.localeCompare(right.reference));

    // 同时要求正相似度和阈值命中：即使阈值设为 0，正交或负相关文本也不能获得语义贡献。
    const semantic = group
      .filter((rank) => rank.semanticScore > 0 && rank.semanticScore >= settings.minSimilarity)
      .sort((left, right) => right.semanticScore - left.semanticScore || left.reference.localeCompare(right.reference));

    accumulateRanks(lexical, scores);
    accumulateRanks(semantic, scores);
  }

  result.ranks = groupedRanks
    .map(({ rank }) => ({ ...rank, score: scores.get(rank.reference) ?? 0 }))
    .sort((left, right) => right.score - left.score || left.reference.localeCompare(right.reference));

  return result;
}
