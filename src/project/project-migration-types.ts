/**
 * 副本迁移 DTO。version 是协议版本，from/to 是 SQLite 版本，epoch 是客户端能力版本，三者分别校验。
 * Java 对照：计划类似不可变请求对象，journal 类似追加的事务阶段记录；类型不会自动验证文件 JSON。
 */
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";
import type { BackupFile } from "./project-backup-types";

/** 仅 sqlite-v2 目标，新增其他格式必须扩展确定性转换器与校验器。 */
export interface ProjectMigrationPlan {
  version: 1;
  kind: "project-migration-plan";
  target: "sqlite-v2";
  operationId: string;
  createdAt: string;
  projectId: string;
  protocolHash: string;
  config: { path: string; sha256: string; parsedHash: string; profile: string | null };
  sourceRoot: string;
  outputRoot: string;
  snapshotHash: string;
  /** 原兼容标记的精确字节摘要；缺失为 null，不能在副本里伪造历史标记。 */
  previousCompatibilityHash: string | null;
  database: VectorDatabaseSnapshot;
  backup: { directory: string; manifestHash: string };
}

export type MigrationPhase = "prepared" | "candidate-verified" | "old-preserved" | "new-installed" | "verified";

/** 目标文件证据使用相对路径与完整摘要；原库和候选都在新副本内。 */
export interface MigrationJournal {
  version: 1;
  kind: "project-migration-journal";
  operationId: string;
  projectId: string;
  planHash: string;
  phase: MigrationPhase;
  revision: number;
  updatedAt: string;
  /** 全行逻辑摘要忽略新元数据，v1/v2 必须相同。 */
  contentHash: string;
  beforeFile: BackupFile;
  /** 迁移完成的独立候选文件摘要，安装后路径变化但原字节不变。 */
  candidate: BackupFile | null;
  previousHash: string | null;
  journalHash: string;
}

/** 内部测试可在明确阶段注入取消或冲突；外部 CLI 不能传函数。 */
export interface MigrationHooks {
  signal?: AbortSignal;
  /** 测试仅可缩短固定助手超时，不能延长或从 CLI 提供。 */
  workerTimeoutMs?: number;
  point?: (phase: MigrationPhase | "before-copy" | "before-candidate" | "before-install" | "before-publish") => void | Promise<void>;
}
