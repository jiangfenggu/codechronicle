/**
 * STORAGE-2 的 SQLite 维护数据结构。
 *
 * 这里把“计划”和“运行回执”分开：计划描述允许做什么，回执描述实际上做了什么。
 * Java 对照：StoragePlan/StorageOperation 是不可变 DTO，任何 unknown JSON 都必须先经过
 * storage-maintenance-validation.ts 的运行时校验，不能因为 TypeScript 类型断言而直接使用。
 */

/** checkpoint 维护动作；已交付副本迁移使用 project-migration-* 的独立计划协议。 */
export type StorageOperationKind = "sqlite-maintain";

/** SQLite 文件的有限快照；摘要和文件身份用于防止计划期间被替换。 */
export interface VectorDatabaseSnapshot {
  path: "rag/vectors.sqlite";
  bytes: number;
  sha256: string;
  device: string;
  inode: string;
  mtimeNs: string;
  nlink: number;
  userVersion: 1 | 2;
  schemaHash: string;
  wal: { exists: boolean; bytes: number; sha256: string | null };
  /** SHM 是协调区，sha256 固定 null；读取行为本身可能改变 reader mark。 */
  shm: { exists: boolean; bytes: number; sha256: string | null };
  rows: number;
  namespaces: { namespace: string; rows: number; dimensions: number[] }[];
  integrity: "ok";
  /** 按主键顺序摘要全部行和向量原字节，checkpoint 前后必须相同。 */
  contentHash: string;
  /** v2 必有、v1 不出现；绑定项目元数据和完整 namespace 归属。 */
  metadataHash?: string;
}

/** 不可变 STORAGE-2 计划；计划本身不包含数据库正文或向量内容。 */
export interface StoragePlan {
  version: 1;
  kind: "storage-plan";
  id: string;
  operationKind: StorageOperationKind;
  projectId: string;
  createdAt: string;
  schemaEpoch: 1;
  /** 绑定当前应用代码与运行时，升级之后必须重新准备计划。 */
  protocolHash: string;
  /** 解析后配置的摘要，只保存摘要，凭证环境变量的值不参与。 */
  configHash: string;
  /** 原生身份文件原字节摘要，不能仅靠 projectId 同名接管另一个输出。 */
  identityHash: string;
  /** RELEASE-2 完整备份；执行时仍须核对清单与实际负载。 */
  backup: { directory: string; manifestHash: string };
  snapshotHash: string;
  database: VectorDatabaseSnapshot;
  steps: ["checkpoint-wal-truncate"];
  preconditions: ["service-stopped", "project-lock", "database-current", "sqlite-checkpoint-not-busy"];
  limitations: ["does-not-migrate-schema", "does-not-delete-vectors", "does-not-open-source"];
}

/** 计划审核历史；批准只授予精确摘要，不会自动执行。 */
export interface StoragePlanReview {
  decision: "approved" | "rejected";
  note: string;
  reviewedAt: string;
  approvalHash: string;
}

export interface StoragePlanRecord {
  version: 1;
  plan: StoragePlan;
  planHash: string;
  reviews: StoragePlanReview[];
}

/** 每个操作阶段都落盘，进程中断时仍能区分未开始、已完成和结果未知。 */
export interface StorageOperationJournal {
  version: 1;
  kind: "storage-operation";
  operationId: string;
  planId: string;
  planHash: string;
  approvalHash: string;
  projectId: string;
  operationKind: StorageOperationKind;
  status: "prepared" | "complete" | "failed" | "interrupted";
  phase: "prepared" | "checkpointing" | "verified" | "failed" | "interrupted";
  revision: number;
  updatedAt: string;
  before: VectorDatabaseSnapshot;
  after: VectorDatabaseSnapshot | null;
  checkpoint: { busy: number; logFrames: number; checkpointedFrames: number } | null;
  error: string | null;
  /** 追加式日志链；中间文件缺失或被修改会拒绝解释为成功。 */
  previousHash: string | null;
  journalHash: string;
}

/** 内部测试故障点不接受配置或 CLI 注入。 */
export interface StorageMaintenanceHooks {
  signal?: AbortSignal;
  /** 仅测试可缩短固定 120 秒限制，不能延长，也不能从 CLI 配置。 */
  checkpointTimeoutMs?: number;
  point?: (point: "locked" | "before-worker" | "before-checkpoint-worker" | "after-worker" | "before-complete") => void | Promise<void>;
}
