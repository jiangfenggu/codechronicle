/**
 * K/X 共用资格管线：先原有人工/证据/关系/仓库门禁，再执行本轮场景门禁。
 * Java 对照：应用服务返回受控资格对象，而非允许调用方用 Map<引用,分数> 声明授权。
 * 资格绑定完整修订及内容，装配器重读账本后仍须逐项核对。
 */
import { knowledgeBaseRevisions, type KnowledgeRevision } from "./domain-store";
import { experienceBaseRevisions, type ExperienceRevision } from "./experience-store";
import { domainFingerprint } from "./domain-store";
import { createScenarioSession, isScenarioSession, type ScenarioSession } from "./scenario-session";
import { hash } from "./paths";
import type { ProjectConfig, ProjectIndex,MemoryCandidate } from "./types";
import {TermAliasSession} from "./term-alias";

const TOKEN = Symbol("memory-eligibility");
const registered = new WeakSet<MemoryEligibility>();
const scopeHash = (repositories: Iterable<string>): string => hash(JSON.stringify([...new Set(repositories)].sort()));

/** 受控本轮资格；JSON 或普通引用映射不能构造它。 */
export class MemoryEligibility {
  /** 本次检索的索引对象，与后续装配使用相同身份。 */
  readonly #index: ProjectIndex;
  /** 本轮检索配置，允许入口有意调整字符预算，目录和治理边界仍须一致。 */
  readonly #cfg: ProjectConfig;
  /** 当前原始任务输入，用于防止资格跨问题复用。 */
  readonly #query: string;
  /** 排序后最终允许仓库集合的稳定摘要。 */
  readonly #scope: string;
  /** 资格所属轮次；旧轮条件即使仍 matched 也不能直接复用。 */
  readonly #round: number;
  /** 完整修订引用到完整内容哈希，防止同引用换正文、规则或审核状态。 */
  readonly #revisions: ReadonlyMap<string, string>;
  /** 资格建立时的记忆/事件/依据产物联合指纹。 */
  readonly #ledger: string;
  /** 原注册会话，实例冻结后不能被普通属性赋值替换。 */
  readonly session: ScenarioSession;
  /** 排序会话属于这次真实资格；外部排名Map不能取得别名来源授权。 */
  readonly aliases?:TermAliasSession;

  /**
   * 用模块私有令牌封装本轮资格。
   * @param token 仅共享管线持有的真实令牌，不是 JSON 可传入的标志。
   * @param index 当前索引。
   * @param cfg 当前检索配置。
   * @param query 本轮原始输入。
   * @param repositories 最终允许仓库。
   * @param session 已注册且已开始本轮的真实会话。
   * @param revisions 通过完整门禁的修订引用与内容摘要。
   * @throws 外部伪造令牌、账本损坏或来源指纹读取失败时抛错。
   * @remarks 复制资格映射并冻结实例，读取联合记忆指纹；不修改审核决定、源码或磁盘产物。
   */
  constructor(token: symbol, index: ProjectIndex, cfg: ProjectConfig, query: string, repositories: Set<string>,
    session: ScenarioSession, revisions: Map<string, string>) {
    if (token !== TOKEN) throw new Error("不能从外部构造记忆资格许可");
    this.#index = index; this.#cfg = cfg; this.#query = query; this.#scope = scopeHash(repositories);
    this.session = session; this.#round = session.currentRound; this.#revisions = new Map(revisions);
    this.#ledger = domainFingerprint(cfg);
    if(cfg.memoryEvolution?.aliasRanking){this.aliases=new TermAliasSession(index,cfg,query,repositories,new Set(revisions.keys()));session.bindAliases(this.aliases);}
    registered.add(this); Object.freeze(this);
  }

  /**
   * 重新核对本轮来源及作用域，防止异步等待后继续使用旧条件许可。
   * @param index 当前索引。
   * @param cfg 本轮真实检索配置。
   * @param query 当前原始输入。
   * @param repositories 可选最终仓库范围；经验装配与异步协调器必须传入。
   * @throws 非注册对象、旧轮次、输入/规则/依据或范围变化时抛错。
   */
  assert(index: ProjectIndex, cfg: ProjectConfig, query: string, repositories?: Set<string>): void {
    if (!registered.has(this) || this.session.currentRound !== this.#round || index !== this.#index ||
      query !== this.#query || (repositories && scopeHash(repositories) !== this.#scope)) throw new Error("记忆资格与当前场景轮次、输入或范围不符");
    this.session.assertCurrent(index, cfg, query);
    if (cfg.root !== this.#cfg.root || cfg.output !== this.#cfg.output) throw new Error("记忆资格配置不符");
    if (this.session.mode !== "off" && domainFingerprint(cfg) !== this.#ledger) throw new Error("记忆规则或依据在排序等待期间变化，请重新运行");
  }

  /**
   * 核对重读修订是否仍与本轮合格记录完全一致。
   * @param reference 完整 K/X 修订引用。
   * @param revision 已重新通过基础门禁的完整修订。
   * @returns 真实注册资格包含该引用且完整内容摘要匹配时为 true。
   * @throws 修订对象无法序列化时抛错。
   * @remarks 只计算单条内存摘要，不读写整库；调用方须先 assert，本方法不把分数映射当授权。
   */
  allows(reference: string, revision: KnowledgeRevision | ExperienceRevision): boolean {
    return registered.has(this) && this.#revisions.get(reference) === hash(JSON.stringify(revision));
  }
  aliasScores(candidates:readonly MemoryCandidate[]):ReadonlyMap<string,number>|undefined{return this.aliases?.scores(candidates);}
}

/**
 * 在已建立事实的会话中收集全部通过原有及场景门禁的修订。
 * @param index 当前索引。
 * @param cfg 已校验的项目配置。
 * @param query 原始任务输入。
 * @param repositories 最终源码检索允许范围，不能由候选记忆自行扩大。
 * @param session 已开始当前轮的受信任会话。
 * @returns 本轮资格对象；不进行词法截断、向量排序或正文预算选择。
 * @throws 独立场景容量、规则、账本或事实来源异常时抛错。
 */
export function collectMemoryEligibility(index: ProjectIndex, cfg: ProjectConfig, query: string,
  repositories: Set<string>, session: ScenarioSession, allowedReferences?: ReadonlySet<string>): MemoryEligibility {
  if (!isScenarioSession(session)) throw new Error("场景会话必须由受信任工厂创建，不能伪造评估许可");
  session.assertCurrent(index, cfg, query);
  const revisions = new Map<string, string>();
  const knowledge = knowledgeBaseRevisions(index, cfg);
  const experiences = experienceBaseRevisions(index, cfg, repositories);
  for (const entry of knowledge) {
    const reference = `K:${entry.id}:${entry.revision}`;
    if (allowedReferences && !allowedReferences.has(reference)) continue;
    if (session.evaluate(reference, entry.scenarioRule)) revisions.set(reference, hash(JSON.stringify(entry)));
  }
  for (const entry of experiences) {
    const reference = `X:${entry.id}:${entry.revision}`;
    if (allowedReferences && !allowedReferences.has(reference)) continue;
    if (session.evaluate(reference, entry.scenarioRule)) revisions.set(reference, hash(JSON.stringify(entry)));
  }
  session.assertCurrent(index, cfg, query);
  return new MemoryEligibility(TOKEN, index, cfg, query, repositories, session, revisions);
}

/**
 * 兼容直接调用 store 的同步入口，仍执行确定性场景检查。
 * @param index 当前证据索引。
 * @param cfg 项目配置。
 * @param query 直接问答输入。
 * @param repositories 候选过滤范围，取与已索引仓库的交集；它不是必须严格拒绝未知 ID 的操作者声明。
 * @returns 默认 ask 任务的独立资格；交集为空时返回空资格，不能用分数映射或空观察证明许可。
 * @throws 账本/配置/规则损坏、作用域越界或独立场景预算不足时抛错。
 * @remarks 没有明确源码观察时使用空观察集合，语言缺失保持 unknown；读取账本，不写产物或联网。
 */
export function directMemoryEligibility(index: ProjectIndex, cfg: ProjectConfig, query: string,
  repositories = new Set(index.repositories.map((repo) => repo.id))): MemoryEligibility {
  // 这里是候选过滤 API，不是 CLI/HTTP 声明。未知过滤值只能缩小范围，不能生成新仓库事实。
  const indexed = new Set(index.repositories.map((repo) => repo.id));
  const scope = new Set([...repositories].filter((repo) => indexed.has(repo)));
  const session = createScenarioSession(index, cfg, "ask", query);
  // 没有已索引目标时返回空许可，不借空观察集合去证明某种语言或禁止条件不存在。
  if (!scope.size) return new MemoryEligibility(TOKEN, index, cfg, query, scope, session, new Map());
  session.begin([...scope], []);
  return collectMemoryEligibility(index, cfg, query, scope, session);
}

/**
 * 检查对象是否由本模块的真实资格管线注册。
 * @param value 未信任的普通对象或类型断言结果。
 * @returns 已注册 MemoryEligibility 为 true，普通引用/分数映射为 false。
 * @remarks 只查 WeakSet，无文件/网络副作用；不宣称隔离任意恶意同进程代码。
 */
export function isMemoryEligibility(value: unknown): value is MemoryEligibility {
  return typeof value === "object" && value !== null && registered.has(value as MemoryEligibility);
}
