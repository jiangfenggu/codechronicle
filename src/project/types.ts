import type { AiConfig } from "../ai/client";
import type { HttpNetwork } from "../ai/http";
import type { ModelTask } from "./profiles";
import type { ServerConfig } from "./server-config";
import type { LinuxDeployment } from "./deployment";
import type { KnowledgeServiceConfig } from "./external/types";
import type { CacheMaintenanceConfig } from "./cache-types";
import type { SemanticConfig } from "./semantic-types";
import type { StorageInspectionConfig, StorageMaintenanceConfig } from "./storage-types";
import type { ContractConfig } from "./contract-types";
import type { WebConfig } from "./web-types";
import type {EvolutionConfig} from "./evolution-types";

/** 记忆生命周期独立于人工决定；归档不表示驳回或删除。 */
export type MemoryLifecycle = "active" | "archived";

/** v3新增候选导入回执；格式升级必须显式进行，普通提取/人审不升级。 */
export type MemoryLedgerVersion = 1 | 2 | 3;

/**
 * 与新candidate修订在同一文件中原子提交的回执。Java对照：事务结果record。
 * 它证明某个独立导入操作写入了哪些原始候选，不证明人审接受或业务正确。
 */
export interface MemoryCandidateImport {
  version: 1;
  operationId: string;
  projectId: string;
  kind: "knowledge" | "experience";
  sourceTriggerId: string;
  sourceAcceptedHash: string;
  sourceResultHash: string;
  draftBundleHash: string;
  reviewHash: string;
  planHash: string;
  expectedLedgerHash: string;
  outputRevisions: string[];
  /** 与outputRevisions逐项对应，防止后来重写最初candidate正文或锚点。 */
  outputRecordHashes: string[];
  recordHash: string;
}

/** 与单个权威账本共同提交的整理回执；Java 对照：不可丢失的事务结果 DTO。 */
export interface MemoryAppliedOperation {
  /** 同一操作重试时保持不变的标识。 */
  operationId: string;
  /** 已批准的完整提案修订引用。 */
  proposalRef: string;
  /** 批准计划的 SHA-256；相同操作标识不能换计划。 */
  planHash: string;
  /** 该操作实际产生的完整 K/X 修订引用。 */
  outputRevisions: string[];
  /** 绑定审核决定及审核内容的 SHA-256。 */
  approvalHash: string;
}

/** 实际执行的任务，不根据用户文本或模型推断切换类型。 */
export type ScenarioTaskKind = "ask" | "explain" | "audit" | "develop" | "knowledge-extract" | "experience-extract";
/** 只允许固定注册字段；接口类型仍不能代替 JSON 运行时校验。 */
export type ScenarioFactKey = "task.kind" | "task.intent" | "task.explicitRepositories" | "retrieval.repositories" |
  "scope.languages" | "change.files" | "change.fileCount";
/** 事实来源不使用模型自评置信度；suggested 永远不能证明硬条件。 */
export type ScenarioFactSource = "observed" | "declared" | "suggested";
/** 有限标量与同类型集合；不隐式转换数字字符串或版本号。 */
export type ScenarioValue = string | number | boolean | string[] | number[] | boolean[];
/** 条件运算是三值逻辑，缺失事实的否定仍为 unknown。 */
export type ScenarioTruth = "true" | "false" | "unknown";
/** 单次任务的适用性；matched 不代表解决方法正确或测试通过。 */
export type ScenarioResult = "matched" | "blocked" | "unknown";
/** 白名单条件运算，不接受脚本、正则、SQL 或递归表达式。 */
export type ScenarioOperator = "eq" | "in" | "contains" | "intersects" | "gte" | "lte";

/** 场景治理独立于 embedding 排名；已生效规则不能通过关闭向量检索绕过。 */
export interface ScenarioGovernanceConfig {
  /** off 排除强制条件；observe 对旧文字条件保留兼容但执行已审核规则；enforce 额外排除无结构化规则旧记忆。 */
  mode: "off" | "observe" | "enforce";
  /** 单轮事实预算，1～128，默认 128；遗漏保持 unknown。 */
  maxFacts: number;
  /** 单轮场景条目预算，1～20000，默认 2000；生效规则不能因预算被跳过。 */
  maxEntries: number;
}

/** 本地整理分析独立于检索开关；首版不使用模型或向量服务。 */
export interface MaintenanceGovernanceConfig {
  /** 默认关闭；关闭时仍可只读查看历史提案。 */
  enabled: boolean;
  /** 默认 false；首版显式 true 会报尚未支持，不会静默调用服务。 */
  useEmbedding: boolean;
  /** 本次分析最新条目数，最多 2000。 */
  maxEntries: number;
  /** 精确重复候选比较次数，最多 5000。 */
  maxPairs: number;
  /** 一次生成提案上限，最多 100；超限整体拒绝写入。 */
  maxProposals: number;
}

/** 场景检索与记忆整理分别授权；批准提案不会修改权威账本。 */
export interface MemoryGovernanceConfig {
  /** 规范化后的场景策略。 */
  scenario: ScenarioGovernanceConfig;
  /** 未配置时使用 disabled 的本地整理策略。 */
  maintenance?: MaintenanceGovernanceConfig;
}

/** 单个整理操作只能涉及同一种账本；Java 对照：领域枚举。 */
export type MaintenanceKind = "knowledge" | "experience";
/** 自动检测保守三类提案，其余关系与生命周期动作必须显式选择。 */
export type MaintenanceAction = "exact-duplicate" | "revalidate" | "structure-conditions" |
  "supersede" | "conflict" | "remove-relation" | "archive" | "restore";
/** 有效状态由最后修订的审核和当前依赖重新推导，不能由客户端指定。 */
export type MaintenanceState = "pending_review" | "approved" | "rejected" | "obsolete" | "applied";

/** 只绑定实际引用的依赖，避免无关工程事件使提案过期。 */
export interface MaintenanceDependency {
  /** 区分源码/提交、工程事件、产物以及知识关系。 */
  kind: "evidence" | "event" | "artifact" | "relation";
  /** 原始引用；产物引用只用于校验，不能作为任意读取指令。 */
  reference: string;
  /** 实际内容摘要；缺失时必须为 null。 */
  hash: string | null;
  /** 当前依赖是否满足原有有效性门禁。 */
  available: boolean;
}

/** 本次计划的完整来源快照，保留失效证据和旧规则供审阅。 */
export interface MaintenanceSource {
  /** 带版本的 K/X 引用，不能只保存条目 ID。 */
  reference: string;
  /** 原修订完整 JSON 的摘要。 */
  contentHash: string;
  /** 原有门禁对该修订的当前性结论。 */
  current: boolean;
  /** 原始完整修订；读取时仍由对应账本规则校验。 */
  record: Record<string, unknown>;
}

/** 计划绑定目标账本原始字节及索引基线，不借用包含全部事件的有效域摘要。 */
export interface MaintenanceBaseline {
  /** 缺失账本使用空字节摘要，任何真实字节变化都会过期。 */
  ledgerHash: string;
  /** 来源账本格式；不通过提案偷偷迁移 v1。 */
  ledgerVersion: MemoryLedgerVersion;
  /** 已建立索引的源码/历史摘要。 */
  indexHash: string;
  /** 有界的实际来源依赖快照。 */
  dependencies: MaintenanceDependency[];
}

/** 完整差异预览中的资格影响；只描述可能结果，不改变现有检索。 */
export interface MaintenanceImpact {
  /** 拟保留的完整来源引用。 */
  retained: string[];
  /** 拟退出检索的完整来源引用。 */
  retired: string[];
  /** 审核后可能重新进入资格评估的来源引用，不代表保证入选。 */
  potentiallyReselected: string[];
  /** 涉及的原有关系引用及处理说明。 */
  relations: string[];
}

/** 不可原位编辑的计划正文；Java 对照：带基线的命令预览 DTO。 */
export interface MaintenancePlan {
  /** 唯一目标账本。 */
  kind: MaintenanceKind;
  /** 本地检测结果，不以相似度证明等价。 */
  action: MaintenanceAction;
  /** 显式关系操作才填写；来源第一项是关系持有者，targetId必须属于其他来源。 */
  relationChange?: { relation: "supersedes" | "conflicts"; targetId: string; enabled: boolean };
  /** 最多 20 份完整来源修订。 */
  sources: MaintenanceSource[];
  /** 初次计划的依赖基线；人工修订不能重新绑定旧证据。 */
  baseline: MaintenanceBaseline;
  /** 精确重复时拟保留的条目 ID；其他动作使用 null。 */
  survivorId: string | null;
  /** 完整新草稿或 null；系统身份、锚点及决定不能由草稿填写。 */
  proposedDraft: Record<string, unknown> | null;
  /** 新草稿实际引用的当前依赖；每次修订固定，审核时单独复核，不重绑旧来源基线。 */
  proposedDependencies: MaintenanceDependency[];
  /** 明确仓库集合，禁止通过合并取并集扩大范围。 */
  scope: string[];
  /** 检测原因或人工修订理由。 */
  rationale: string;
  /** 未解决阻断会禁止批准。 */
  validationErrors: string[];
  /** 关系、保留/退出及可能重新入选的差异说明。 */
  impact: MaintenanceImpact;
}

/** 计划修订只追加；planHash 绑定包含证据、规则和影响的完整正文。 */
export interface MaintenanceProposalRevision {
  /** 从 1 开始连续递增，单文件最多 100 份。 */
  revision: number;
  /** ISO 创建时间。 */
  createdAt: string;
  /** 完整待审核计划。 */
  plan: MaintenancePlan;
  /** 规范化 JSON 的 SHA-256。 */
  planHash: string;
}

/** 本地审核记录是审计数据，不声称具备团队身份认证。 */
export interface MaintenanceReview {
  /** 绑定操作者实际看到的修订号。 */
  revision: number;
  /** 绑定对应计划全文。 */
  planHash: string;
  /** 批准或驳回；revise 创建新的计划修订。 */
  decision: "accept" | "reject";
  /** 必填审核理由。 */
  note: string;
  /** ISO 审核时间。 */
  createdAt: string;
  /** 除本字段外的完整审核记录摘要，不是签名。 */
  approvalHash: string;
}

/** 独立提案文件最多 1 MB；不参与权威 K/X 有效域指纹。 */
export interface MaintenanceProposal {
  /** 提案格式版本。 */
  version: 1;
  /** 32 位小写十六进制文件标识。 */
  id: string;
  /** 稳定项目身份。 */
  projectId: string;
  /** 只追加的计划历史。 */
  revisions: MaintenanceProposalRevision[];
  /** 只追加的审核历史，旧批准不继承给新修订。 */
  reviews: MaintenanceReview[];
}

/** 每次查看重新计算的有效状态，不持久化为可伪造的授权字段。 */
export interface MaintenanceProposalView {
  /** 完整计划和审核历史。 */
  proposal: MaintenanceProposal;
  /** 当前计划历史中的最后一份。 */
  latest: MaintenanceProposalRevision;
  /** 依赖过期时优先返回 obsolete。 */
  state: MaintenanceState;
  /** 当前性及具体差异；不静默刷新旧计划基线。 */
  freshness: { current: boolean; reasons: string[] };
  /** 权威账本内的回执；已提交状态优先于提交导致的原基线变化。 */
  appliedOperation?: MemoryAppliedOperation;
}

/** 本地应用输入必须绑定所见计划、批准记录和稳定操作ID；Java 对照：明确授权的命令 DTO。 */
export interface MaintenanceApplyInput {
  /** 唯一目标账本，重试时先读取该账本回执。 */
  kind: MaintenanceKind;
  /** 32位小写十六进制提案ID。 */
  id: string;
  /** 实际已批准的计划修订号。 */
  revision: number;
  /** 所见完整计划摘要。 */
  planHash: string;
  /** 所见完整批准记录摘要，不是团队身份签名。 */
  approvalHash: string;
  /** 32位小写十六进制稳定操作ID，重试不能替换计划或审核。 */
  operationId: string;
}

/** 单账本提交结果；派生恢复失败不能被解释为权威修改未发生。 */
export interface MaintenanceApplyResult {
  /** 已完成，或已提交但派生展示待恢复。 */
  status: "applied" | "applied-projection-pending";
  /** 唯一已提交账本。 */
  kind: MaintenanceKind;
  /** 来自目标账本的权威回执。 */
  operation: MemoryAppliedOperation;
  /** 本次是否复用已有回执，未追加新修订。 */
  replayed: boolean;
  /** 当前账本原始字节摘要，重试后可能包含后续普通修订。 */
  ledgerHash: string;
  /** 派生展示恢复状态。 */
  projection: "complete" | "pending";
  /** 失败的固定说明，不回显底层敏感错误正文。 */
  warning?: string;
}

/** 有界分析结果；容量不足整体拒绝，不返回已保存的半批提案。 */
export interface MaintenancePlanResult {
  /** 本轮新保存提案的完整预览。 */
  proposals: MaintenanceProposalView[];
  /** 本轮检查的最新记忆数。 */
  scanned: number;
  /** 本轮比较的条目对数。 */
  pairs: number;
}

/** 操作者明确声明的本轮任务数据；Java 对照：严格输入 DTO，不接受事实或来源标签。 */
export interface ScenarioTaskDeclaration {
  /** 明确声明的业务意图，最多 256 字符；模型不能填写此字段。 */
  intent?: string;
  /** 明确指定的仓库 ID，最多 200 个且不能重复；不是本地路径或授权白名单。 */
  repositories?: string[];
}

/** 事实覆盖只描述明确的目标范围；部分观察不能证明某元素不存在。 */
export interface ScenarioCoverage {
  /** 本事实覆盖的仓库；任务元数据使用空集合。 */
  repositories: string[];
  /** 范围语言等事实涉及的索引文件 ID；不是模型已读取的证据范围。 */
  fileIds: string[];
  /** 仅提供器能声明范围完整，不能由客户端传入可信标签。 */
  complete: boolean;
  /** 截断、未索引等覆盖缺口；空集合只表示未记录缺口。 */
  reasons: string[];
}

/** 内部来源锚点不自动进入回答可引用的 F 行范围。 */
export interface ScenarioFactAnchor {
  /** 区分真实任务输入、索引元数据、操作者声明和变更快照。 */
  kind: "task" | "index" | "declaration" | "change";
  /** 来源标识，不包含正文；不是任意可执行路径。 */
  reference: string;
  /** 来源快照的 SHA-256。 */
  hash: string;
}

/** 已知与未知事实的公共来源信息；Java 对照：带 provenance 的领域值对象。 */
export interface ScenarioFactMetadata {
  /** 已登记字段。 */
  key: ScenarioFactKey;
  /** 来源必须满足该字段的注册要求。 */
  source: ScenarioFactSource;
  /** 固定提供器语义版本；过期版本不会参与硬条件。 */
  providerVersion: string;
  /** 来源是否仍属于本轮快照；过期来源只能得到 unknown。 */
  current: boolean;
  /** 绑定本轮源码基线，阻止跨轮次事实直接复用。 */
  baselineHash: string;
  /** 原始来源锚点及相互矛盾的来源均保留。 */
  anchors: ScenarioFactAnchor[];
  /** 指定范围的完整性。 */
  coverage: ScenarioCoverage;
  /** 提供器保存的缺口或矛盾原因。 */
  reasons: string[];
}

/** 判别联合确保 unknown 没有 value；Java 对照：两类结果而不是用 null 代表 false。 */
export type ScenarioFact = ScenarioFactMetadata & (
  { status: "known"; value: ScenarioValue } | { status: "unknown"; value?: never }
);

/** 一条有界条件；id 参与完整审核摘要，但不参与语义等价摘要。 */
export interface ScenarioCondition {
  /** 同一规则内唯一的条件 ID。 */
  id: string;
  /** 固定事实字段。 */
  field: ScenarioFactKey;
  /** 字段注册表允许的运算。 */
  operator: ScenarioOperator;
  /** 严格类型匹配的比较值。 */
  value: ScenarioValue;
}

/** 与 K/X 修订共同人工审核的规则；未填写规则仍是 legacy-text，不自动生成空规则。 */
export interface ScenarioRule {
  /** 首版规则语法，不等于权威账本的 v2 格式号。 */
  version: 1;
  /** scope-only 由人工确认无额外限制，不允许附加条件。 */
  mode: "conditions" | "scope-only";
  /** conditions 模式至少一条必要条件。 */
  requiresAll: ScenarioCondition[];
  /** 任一真即排除，优先于必要条件与未知结果。 */
  forbidsAny: ScenarioCondition[];
  /** 仅解释偏好，不能把 blocked/unknown 提升为 matched。 */
  prefersAll: ScenarioCondition[];
}

/** 单次任务的事实快照；Java 对照：应用层不可跨任务复用的请求上下文 DTO。 */
export interface TaskScenario {
  /** 快照格式版本。 */
  version: 1;
  /** 稳定项目身份。 */
  projectId: string;
  /** 实际调用的任务类型。 */
  taskKind: ScenarioTaskKind;
  /** 原始任务输入摘要，不保存正文。 */
  inputHash: string;
  /** 当前源码/历史基线摘要，由任务入口取得并复核。 */
  sourceBaseline: string;
  /** 用户明确选择的仓库，与推导范围分别保存。 */
  explicitRepositories: string[];
  /** 最终检索管线允许的仓库范围。 */
  retrievalRepositories: string[];
  /** 语言事实实际观察的索引文件集合。 */
  selectedFileIds: string[];
  /** 操作者结构化声明摘要；没有声明也有确定性摘要。 */
  declarationHash: string;
  /** 规则引擎语义版本。 */
  engineVersion: string;
  /** 白名单字段和来源要求的语义版本。 */
  registryVersion: string;
  /** 有界事实；缺少某字段不能解释为假。 */
  facts: ScenarioFact[];
  /** 整轮采集是否因预算省略事实。 */
  complete: boolean;
  /** 本轮全局缺口，例如事实预算不足。 */
  reasons: string[];
}

/** 单条件解释不含记忆正文，保留事实及覆盖不可信的具体原因。 */
export interface ScenarioConditionEvaluation {
  /** 对应规则条件 ID。 */
  conditionId: string;
  /** 必要、禁止或偏好组。 */
  group: "requiresAll" | "forbidsAny" | "prefersAll";
  /** 当前求值的字段。 */
  field: ScenarioFactKey;
  /** 三值结果。 */
  result: ScenarioTruth;
  /** 判定及未知原因。 */
  reasons: string[];
}

/** 绑定完整修订、规则与事实摘要的可重放适用性结果。 */
export interface ScenarioEvaluation {
  /** 完整 K:ID:revision / X:ID:revision。 */
  memoryRef: string;
  /** 完整规则审核摘要；无结构化规则有独立 legacy 摘要。 */
  ruleHash: string;
  /** 整轮事实、来源、覆盖及输入的摘要。 */
  factsHash: string;
  /** 当前快照中的适用性，不授予审核或发布权限。 */
  result: ScenarioResult;
  /** 逐条件解释，包括非阻断的偏好说明。 */
  conditions: ScenarioConditionEvaluation[];
  /** 必要或禁止条件无法判定的字段。 */
  missingFacts: ScenarioFactKey[];
  /** 汇总阻断、未知或成功原因。 */
  reasons: string[];
}

/**
 * 已审核知识（K）与工程经验（X）的语义检索开关。
 *
 * Java 对照：interface 在这里描述配置 DTO 的形状，编译后不会生成运行时校验代码；
 * 来自 JSON 的值仍必须经过 config.ts 的显式检查。
 */
export interface MemoryRetrievalConfig {
  /** 只有显式开启才向已配置的 embedding 服务发送有效记忆的文本。默认关闭。 */
  enabled: boolean;
  /** 单次允许参与语义排序的有效 K/X 总数；超限报错，不按关键词偷偷截断。 */
  maxEntries: number;
  /** 获得语义排名贡献的余弦下限，范围 0～1；词法命中和 K 的零分兜底不受此阈值限制。 */
  minSimilarity: number;
}

/** 已通过审核、证据与作用域检查的记忆输入；不是尚待审核的模型候选。 */
export interface MemoryCandidate {
  /** 完整修订引用，如 K:条目ID:修订号；不能只用条目 ID，否则会混淆历史修订。 */
  reference: string;
  /** 区分独立预算的知识和经验，两类记录各自融合排名。 */
  kind: "knowledge" | "experience";
  /** 允许发送给 embedding 服务的条目文本，不包含证据源码或事件产物正文。 */
  text: string;
  /** 原有关键词算法的分数，用于兼容并融合词法召回。 */
  lexicalScore: number;
}

/** 单条记忆的排序说明，不包含正文、凭证或服务地址。 */
export interface MemoryRank {
  /** 对应本次参与排序的完整 K/X 修订引用。 */
  reference: string;
  /** 关键词匹配分数；零分条目仍可由语义检索找到。 */
  lexicalScore: number;
  /** 向量余弦相似度；不能当成结论置信度。 */
  semanticScore: number;
  /** RRF 融合分数，只用于相对排序。 */
  score: number;
}

/** 随 retrieval.json 保存的记忆检索轨迹，便于解释一次任务实际使用了哪些修订。 */
export interface MemoryRetrievalTrace {
  /** 固定策略名称，避免把源码检索和记忆检索的策略混为一谈。 */
  strategy: "lexical+embedding-rrf";
  /** 网络请求前通过全部门禁的知识条目数。 */
  eligibleKnowledge: number;
  /** 网络请求前通过全部门禁及任务仓库过滤的经验条目数。 */
  eligibleExperiences: number;
  /** 本次复用的查询及条目向量缓存数量。 */
  cacheHits: number;
  /** E2 固定格式的实际缓存引用；缺失该格式的历史语义轨迹保守阻断清理。 */
  cacheReferenceVersion?: 1;
  cacheReferences?: string[];
  /** 本次采用的语义入选阈值。 */
  minSimilarity: number;
  /** 参与排序的修订及文本的摘要，用于区分不同候选集合。 */
  generation: string;
  /** 最终通过复核并实际放入上下文的条目；预算外命中不算已读取。 */
  selected: MemoryRank[];
}

/** 异步排序与同步上下文装配之间传递的数据，不拥有审核或持久化账本的权限。 */
export interface MemoryRetrievalResult {
  /** 全部有效输入的排序分数；装配时还会再次检查修订和证据是否有效。 */
  ranks: MemoryRank[];
  /** 不含正文的运行说明，selected 由上下文装配填充。 */
  trace: MemoryRetrievalTrace;
}

/** 源码选择与经验过滤共用的仓库范围，防止两条路径各自扩展而发生越界。 */
export interface RetrievalRepositoryScope {
  /** 用户显式指定的优先文件；空集合时使用源码排序的前三个片段作为种子。 */
  seedIds: Set<string>;
  /** 种子文件所属的仓库。 */
  seedRepos: Set<string>;
  /** 与种子直接相连的声明依赖，最多十二条；不递归扩展整个服务图。 */
  links: { from: string; to: string; reason: string }[];
  /** 由上述一跳依赖加入的仓库。 */
  neighbors: Set<string>;
  /** 经验必须完全落入该集合，不能只匹配其中一个仓库。 */
  repositories: Set<string>;
}

/** 源码检索以及可选的自有记忆检索配置。 */
export interface RagConfig {
  /** 源码排序后进入上下文选择的候选片段上限。 */
  maxChunks: number;
  /** 可选源码向量索引允许的完整片段总数。问号表示字段可省略。 */
  maxIndexChunks?: number;
  /** 共享向量服务配置；仅配置它不会自动启用 K/X 文本发送。 */
  embedding?: HttpNetwork & { type?: "openai-compatible"; baseUrl: string; model: string; apiKeyEnv?: string; timeoutMs: number };
  /** 独立于源码向量和腾讯服务的记忆增强开关；缺省时保持原有关键词行为。 */
  memory?: MemoryRetrievalConfig;
}

export interface GraphConfig {
  enabled: boolean;
  maxFiles: number;
  maxNodes: number;
  maxEdges: number;
  expansionDepth: number;
  expansionLimit: number;
}

export interface SyncConfig {
  enabled: boolean;
  repositories: string[];
  timeoutMs: number;
  refreshVectors: boolean;
  proxyEnv?: string;
}

/** Language-neutral evidence. A symbol hint is not a resolved call graph. */
export interface SourceFile {
  id: string;
  repo: string;
  path: string;
  hash: string;
  bytes: number;
  mode?: number;
  language: string;
  kind: "code" | "build" | "doc" | "config";
  text: string;
  truncated: boolean;
  symbols: { name: string; line: number }[];
  imports: string[];
}

export interface Repository {
  id: string;
  root: string;
  git: boolean;
  head: string | null;
}

export interface HistoryEntry {
  sha: string;
  parents: string[];
  date: string;
  subject: string;
  body: string;
  files: { status: string; path: string; previousPath?: string }[];
  diff: string;
  truncated: boolean;
}

export interface HistoryIndex {
  head: string | null;
  complete: boolean;
  shallow: boolean;
  entries: HistoryEntry[];
  added: number;
  reset: boolean;
}

export interface ProjectIndex {
  version: 1;
  projectId?: string;
  historyPolicy?: string;
  sourcePolicy?: string;
  inventory?: Record<string, string[]>;
  root: string;
  generatedAt: string;
  repositories: Repository[];
  files: SourceFile[];
  history: Record<string, HistoryIndex>;
  omissions: { path: string; reason: string }[];
  reusedFiles: number;
}

/**
 * 内部只读执行器可为基线文件读取提供有界 reader；不改变仓库/HEAD/清单/内容判定。
 * 普通调用省略时保留原生读取行为。类似 Java 的受控 FileReader 依赖注入。
 */
export interface BaselineReadControl {
  readFile(root: string, relative: string, maxBytes: number): Buffer;
}

export interface CommandSpec {
  command: string;
  args: string[];
  timeoutMs: number;
  allowEnv?: string[];
}

export interface ProjectConfig {
  /** 独立派生演进分析；默认关闭，不授予知识/场景/网络资格。 */
  memoryEvolution?:EvolutionConfig;
  root: string;
  output: string;
  projectId?: string;
  gitExe: string;
  maxFiles: number;
  maxFileBytes: number;
  maxIndexBytes: number;
  historyBatch: number;
  maxHistory: number;
  maxDiffChars: number;
  contextChars: number;
  maxReadFiles: number;
  maxRepairAttempts?: number;
  /** 模型输出未通过本地校验时带校验意见重试的次数，0～2，缺省 1；与验证失败后的修复重试无关。 */
  maxFormatRetries?: number;
  /**
   * 相关度截断比例，0～1。排名靠后的补位片段得分低于“最高分 × 该比例”时不再放进上下文；
   * 显式补读、范围文件、图邻居和关键词命中不受影响。缺省或 0 表示不截断（填满预算，原行为）。
   */
  contextRelevance?: number;
  /** 计划阶段（让模型选补读文件和关键词）使用的上下文字符预算；缺省与 contextChars 相同。 */
  planContextChars?: number;
  rag?: RagConfig;
  /** 场景使用策略，不提供记忆整理或团队权限。 */
  memoryGovernance?: MemoryGovernanceConfig;
  /** E1/E2 独立开关与只读扫描预算；不授予隔离或删除权限。 */
  cacheMaintenance?: CacheMaintenanceConfig;
  graph?: GraphConfig;
  /** 独立深度语言助手；未配置时保持原 JS/TS 图行为，不启动新进程。 */
  semanticAnalysis?: SemanticConfig;
  /** 只读容量、归属及引用扫描预算；此字段不允许删除、隔离或数据库迁移。 */
  storageInspection?: StorageInspectionConfig;
  /** STORAGE-2 受控 SQLite 维护授权；默认关闭，副本迁移还须显式计划/run，不授予永久清除能力。 */
  storageMaintenance?: StorageMaintenanceConfig;
  /** 显式服务与规格解析，默认关闭；声明关系不扩展仓库权限或知识资格。 */
  contracts?: ContractConfig;
  sync?: SyncConfig;
  policies?: { review?: string; retrieval?: string };
  services?: { from: string; to: string; reason: string }[];
  knowledgeServices?: KnowledgeServiceConfig[];
  exclude: string[];
  ai?: AiConfig;
  models?: Record<string, AiConfig>;
  modelRouting?: Partial<Record<ModelTask, string>>;
  server?: ServerConfig;
  /** 本地单操作者工作台，默认关闭；不会扩大旧 Bearer allowedActions。 */
  web?: WebConfig;
  deployment?: LinuxDeployment;
  schedule?: { at: string; taskName: string; timeoutSeconds: number };
  validation: Record<string, CommandSpec[]>;
}

export type Model = (prompt: string) => Promise<string>;
