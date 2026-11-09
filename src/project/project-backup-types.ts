/** 备份/恢复契约：计划绑定所见字节，清单绑定实际产物；二者不能用同一个哈希冒充。 */
export type ProjectBackupKind = "authority" | "full-output";

export interface BackupFile {
  path: string;
  bytes: number;
  sha256: string;
  mode: number;
}

/** WAL/SHM 被 SQLite 一致快照替代，进程锁则明确排除，不随备份复活。 */
export interface BackupExclusion { path: string; reason: "process-lock" | "sqlite-sidecar" | "derived-not-selected" }

export interface BackupPlan {
  version: 1;
  kind: "project-backup-plan";
  backupKind: ProjectBackupKind;
  operationId: string;
  createdAt: string;
  projectId: string;
  protocolHash: string;
  config: { path: string; sha256: string; profile: string | null; parsedHash: string };
  sourceRoot: string;
  outputRoot: string;
  files: BackupFile[];
  directories: string[];
  selected: string[];
  exclusions: BackupExclusion[];
  snapshotHash: string;
  closureHash: string;
  /** 配置只保留本机定位和诊断概要，凭证、端点、命令参数不进入备份元数据。 */
  configSummary: { root: string; output: string; projectId: string; modelConfigured: boolean; embeddingConfigured: boolean;
    validationCommands: number; credentialEnvironmentNames: string[] };
  sourceSummary: { state: "indexed-snapshot-not-a-source-backup" | "no-index"; indexHash: string | null;
    repositories: { id: string; head: string | null }[]; indexedFiles: number; omissions: number };
}

export interface BackupManifest {
  version: 1;
  kind: "project-backup";
  status: "complete";
  backupKind: ProjectBackupKind;
  operationId: string;
  projectId: string;
  createdAt: string;
  planHash: string;
  /** payload 路径相对于 output/，保持原输出根内的相对位置。 */
  files: BackupFile[];
  directories: string[];
  databases: { path: string; sourceSha256: string; snapshotSha256: string; userVersion: number }[];
  exclusions: BackupExclusion[];
  configSummary: BackupPlan["configSummary"];
  sourceSummary: BackupPlan["sourceSummary"];
  closureHash: string;
}

export interface RestorePlan {
  version: 1;
  kind: "project-restore-plan";
  operationId: string;
  createdAt: string;
  backupDirectory: string;
  manifestHash: string;
  projectId: string;
  protocolHash: string;
  files: BackupFile[];
  directories: string[];
}

/** 内部故障点仅用于验收，外部 JSON/CLI 不能提供函数。 */
export interface BackupHooks {
  signal?: AbortSignal;
  point?: (point: "locked" | "before-copy" | "after-copy" | "before-publish", relative?: string) => void | Promise<void>;
}
