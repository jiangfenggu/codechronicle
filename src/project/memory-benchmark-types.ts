/**
 * E4b 资料准备的值对象。Java 对照：独立 DTO；类型声明不替代 data.ts 中的运行时校验。
 * 本模块只描述本地资料、人工工作单和预算计划，不授予模型调用或原生账本写入权限。
 */
import type { FileLanguageCapabilities } from "../languages/registry";
import type { RagConfig, ScenarioTaskKind } from "./types";

/** 显式源码来源；sha256 为 null 时允许编辑草稿，但不能封存真实任务计划。 */
export interface BenchmarkSource {
  id: string;
  repository: string;
  path: string;
  file: string;
  sha256: string | null;
}

/** 既有记忆的完整检索文本快照；不是重新批准记忆，也不是完整原生账本。 */
export interface BenchmarkMemory {
  reference: string;
  title: string;
  text: string;
  repositories: string[];
  decision: "accepted" | "candidate" | "rejected";
  lifecycle: "active" | "archived";
  evidence: { sourceId: string; sha256: string; startLine: number; endLine: number }[];
}

/** 一个固定查询与仓库范围；contextChars 是字符预算，不是 token 数或费用。 */
export interface BenchmarkTask {
  id: string;
  query: string;
  kind: ScenarioTaskKind;
  repositories: string[];
  mode: "off" | "observe" | "enforce";
  contextChars: number;
  originNote: string;
}

/** 来源真实性、人员身份及使用声明由操作者提供，软件只能检查其结构与完整性。 */
export interface BenchmarkDataset {
  version: 1;
  kind: "memory-benchmark";
  origin: "unverified" | "redacted-real" | "synthetic-example";
  projectId: string | null;
  title: string | null;
  author: string | null;
  permission: {
    localUse: boolean;
    externalEmbeddingUse: boolean;
    reviewedBy: string | null;
    reviewedAt: string | null;
    note: string | null;
  };
  repositories: string[];
  sources: BenchmarkSource[];
  memories: BenchmarkMemory[];
  tasks: BenchmarkTask[];
}

/** 独立人工标签；null 表示尚未裁定，不能被计分器当作 false 或成功。 */
export interface BenchmarkGold {
  version: 1;
  kind: "independent-annotations";
  materialHash: string | null;
  method: "unreviewed" | "independent-human";
  annotator: string | null;
  reviewedAt: string | null;
  note: string | null;
  tasks: {
    taskId: string;
    expectedAnswer: string | null;
    memories: {
      reference: string;
      baseAllowed: boolean | null;
      scenario: "matched" | "blocked" | "unknown" | null;
      eligible: boolean | null;
      relevant: boolean | null;
      rationale: string | null;
    }[];
  }[];
}

/** 仅保存端点配置和环境变量名；预算为整个计划的请求数、UTF-8 输入量及单批请求体上限。 */
export interface BenchmarkProvider {
  version: 1;
  kind: "embedding-preparation";
  scope: "local-only" | "external-redacted";
  embedding: NonNullable<RagConfig["embedding"]> | null;
  budget: { repetitions: number; maxRequests: number; maxInputBytes: number; maxRequestBodyBytes: number };
}

/** 内存中的原始字节快照；不得直接序列化到 CLI，避免把源码或 Gold 回显到控制台。 */
export interface BenchmarkFile { path: string; sha256: string; bytes: Buffer }

/** 只读检查的来源元数据；语言能力按实际文件名计算，未知语言仍保留文本路径。 */
export interface BenchmarkSourceObservation {
  id: string;
  file: string;
  sha256: string;
  bytes: number;
  lines: number;
  language: FileLanguageCapabilities;
}

/** 完整受检资料；ready 仅表示准备完整，不代表真实执行、身份验证或业务正确率。 */
export interface BenchmarkPackage {
  dataset: BenchmarkDataset;
  gold: BenchmarkGold;
  provider: BenchmarkProvider;
  materialHash: string;
  datasetHash: string;
  ready: boolean;
  issues: string[];
  files: BenchmarkFile[];
  sources: BenchmarkSourceObservation[];
}

/** 待编码文本的摘要；query 引用任务 ID，memory 引用完整 K/X 修订。 */
export interface BenchmarkInput {
  kind: "query" | "memory";
  reference: string;
  sha256: string;
  inputBytes: number;
}

/** 空缓存假设下的一个实际 JSON 请求体；只保留摘要与字节，不复制正文。 */
export interface BenchmarkBatch {
  inputs: BenchmarkInput[];
  bodyHash: string;
  bodyBytes: number;
  inputBytes: number;
}

/** Gold 不参与本清单的计算；候选是待进一步通过原生资格复核的保守上界。 */
export interface BenchmarkInputManifest {
  version: 1;
  kind: "memory-embedding-inputs";
  model: string;
  batchSize: 16;
  tasks: {
    taskId: string;
    query: BenchmarkInput;
    candidates: BenchmarkInput[];
    excluded: { reference: string; reasons: string[] }[];
    batches: BenchmarkBatch[];
    /** 后续资格过滤可能重排批次，按任意最多 16 条输入的最坏 JSON 字节计。 */
    maxRequestBodyBytes: number;
  }[];
}

/** 当前准备实现及 Node 版本绑定；hash 防止旧计划静默套用新协议。 */
export interface BenchmarkProtocol {
  version: "e4b-preparation-v1";
  node: string;
  files: { path: string; sha256: string }[];
  hash: string;
}

/** 计划不是执行授权。每个 real 组都按空缓存计算上界，不假定热缓存必然命中。 */
export interface BenchmarkPlan {
  version: 1;
  kind: "memory-benchmark-preparation";
  datasetHash: string;
  materialHash: string;
  inputsHash: string;
  protocol: BenchmarkProtocol;
  files: { path: string; sha256: string; bytes: number }[];
  arms: { name: "lexical" | "real-cold" | "real-hot" | "real-rebuilt";
    repetitions: number; observations: number; maxRequests: number; maxInputBytes: number }[];
  totals: { observations: number; maxRequests: number; maxInputBytes: number; largestRequestBodyBytes: number };
  execution: "not-authorized";
  requiredRuntimeChecks: string[];
  notMeasured: { realTasks: null; realEmbedding: null; modelReasoning: null;
    maintenanceInformationPreservation: null; providerTokenUsage: null; providerCost: null };
}
