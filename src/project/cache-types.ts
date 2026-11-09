/** E1/E2/E3 语言无关的缓存 DTO；Java 对照：值对象，不替代磁盘与 JSON 的运行时检查。 */
export interface CacheMaintenanceConfig {
  enabled: boolean;
  allowQuarantine: boolean;
  maxFiles: number;
  maxScanBytes: number;
  maxReferences: number;
  maxPlanFiles: number;
}
export interface CacheDependency { kind: "query" | "memory-revision"; reference: string | null; hash: string }
/** 每个清单只登记一份新生成的 JSON 向量，历史命中不自动认领。 */
export interface CacheManifest {
  version: 1;
  projectId: string;
  namespace: string;
  producer: "native-memory-embedding-json";
  producerVersion: "memory-embedding-json-v1";
  configHash: string;
  files: { path: string; hash: string; bytes: number; mediaType: "application/json"; key: string; dimensions: number }[];
  dependencies: CacheDependency[];
  generation: { hash: string; createdAt: string };
}
export interface CacheFileView {
  path: string;
  hash: string | null;
  bytes: number;
  status: "managed" | "unmanaged" | "protected" | "invalid";
  reasons: string[];
  manifestPath?: string;
  manifestHash?: string;
  quarantineLocation?: string;
}
export interface CacheReferenceEdge { from: string; sourceHash: string; to: string; reason: string }
export interface CacheReport {
  version: 1;
  projectId: string;
  enabled: boolean;
  complete: boolean;
  blockers: string[];
  files: CacheFileView[];
  protectedRoots: string[];
  closure: { hash: string; edges: CacheReferenceEdge[] };
  snapshotHash: string;
  scannedBytes: number;
}
export interface CachePlan {
  version: 1;
  id: string;
  projectId: string;
  operationKind: "cache-quarantine";
  createdAt: string;
  snapshotHash: string;
  closureHash: string;
  items: { sourceRelative: string; targetRelative: string; sourceHash: string; bytes: number;
    manifestPath: string; manifestHash: string; reason: "managed-unreferenced-rebuildable" }[];
}
export interface CachePlanRecord {
  version: 1;
  plan: CachePlan;
  planHash: string;
  reviews: { decision: "approved" | "rejected"; note: string; reviewedAt: string; approvalHash: string }[];
}
