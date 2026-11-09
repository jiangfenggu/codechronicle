/**
 * 长期存储盘点 DTO。容量、归属、引用保护是三个不同问题，不能只凭“文件很旧”决定删除。
 * 本批提供只读报告及新产物登记；报告没有执行权限，也不会让旧 E3 自动接管新文件类型。
 */

/** 只读扫描预算，所有单位明确；开关和删除政策在后续维护动作中单独授权。 */
export interface StorageInspectionConfig {
  maxEntries: number;
  /** 包含哈希和内容解释阶段实际读取的累计字节，避免同一文件反复读却只收费一次。 */
  maxReadBytes: number;
  maxReferences: number;
  timeoutMs: number;
}

/**
 * SQLite 维护权限和容量预算独立于只读盘点。
 * allowPurge 先保留给 STORAGE-3，本版本解析它但不会把它当作 checkpoint/副本迁移权限。
 */
export interface StorageMaintenanceConfig {
  enabled: boolean;
  allowSqliteMaintenance: boolean;
  /** 独立紧凑化授权，缺省关闭，不授予namespace删除资格。 */
  allowSqliteCompaction?: boolean;
  /** 精确namespace退役与独立审核恢复，默认关闭，不授予永久清除。 */
  allowNamespaceRetirement?: boolean;
  allowPurge: boolean;
  maxDatabaseBytes: number;
  minFreeBytes: number;
  maxPlanBytes: number;
}

export type StorageCategory = "authority" | "evidence" | "run" | "database" | "derived" | "governance" | "unknown";

/** 每个物理目录项的实际状态。bytes=null 表示无法安全测量，不用 0 隐藏缺口。 */
export interface StorageFile {
  path: string;
  kind: "file" | "directory" | "link" | "special" | "unreadable";
  category: StorageCategory;
  bytes: number | null;
  allocatedBytes: number | null;
  /** inode 不可用时为 null，不能声称已经准确去重硬链接。 */
  physicalId: string | null;
  links: number | null;
  sha256: string | null;
  ownership: "managed" | "unmanaged" | "invalid";
  producer: string | null;
  protected: boolean;
  reasons: string[];
}

/** 通用产物依赖仍用明确类型，不把文件路径和 K/X 引用混成一个可执行字符串。 */
export interface ArtifactDependency {
  kind: "source-snapshot" | "artifact";
  reference: string;
  sha256: string;
}

/** 当前只登记已实现的语义图生产者；未来类型必须先新增校验器和保护规则。 */
export interface ArtifactManifest {
  version: 1;
  projectId: string;
  artifactId: string;
  producer: "native-semantic-graph";
  producerVersion: "semantic-artifact-v1";
  kind: "semantic-graph";
  createdAt: string;
  lastCompletedAt: string | null;
  basisHash: string;
  files: { path: string; sha256: string; bytes: number; mediaType: "application/json" }[];
  dependencies: ArtifactDependency[];
  rebuild: { mode: "on-index-replay"; network: false; toolAvailability: "not-probed" };
  retentionClass: "derived";
  state: "complete" | "partial";
}

/** 报告分别说明是否枚举完、内容摘要是否覆盖，以及保护闭包是否可证明。 */
export interface StorageReport {
  version: 1;
  kind: "storage-inspection";
  projectId: string;
  generatedAt: string;
  status: "complete" | "partial" | "unstable";
  enumerationComplete: boolean;
  /** 普通文件的摘要扫描是否完成；database 类明确仅检查元数据，不包含 SQLite 内部一致性。 */
  contentComplete: boolean;
  entries: number;
  readBytes: number;
  elapsedMs: number;
  /** 已观测普通文件的逻辑字节小计；status 非 complete 时不能解释成全目录总量。 */
  logicalBytes: number;
  uniqueFileBytes: number | null;
  allocatedBytes: number | null;
  categories: { category: StorageCategory; files: number; logicalBytes: number }[];
  files: StorageFile[];
  references: { from: string; to: string; reason: string }[];
  closure: { complete: boolean; hash: string };
  blockers: string[];
  /** 只有后续显式维护命令可以形成计划，盘点结果不能直接作为删除授权。 */
  execution: "inspection-only";
  snapshotHash: string;
}
