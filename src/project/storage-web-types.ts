/**
 * 工作台存储计划的只读 DTO。与原生计划分开，避免对象展开把本机绝对路径带入 HTTP 响应。
 * 此处的 approved 只表示历史审核；当前资格必须由原生执行服务重新核验。
 */
export type StorageWebKind = "sqlite-maintain" | "sqlite-compact" | "namespace";
export interface StorageWebPlanSummary {
    kind: StorageWebKind;
    action: "checkpoint" | "compact" | "retire" | "restore";
    id: string;
    projectId: string;
    planHash: string;
    createdAt: string;
    review: "pending-review" | "approved" | "rejected";
    reviewCount: number;
    approvalHash: string | null;
    reviewAt: string | null;
    database: { version: 1 | 2; rows: number; bytes: number; walBytes: number; contentHash: string };
    targetNamespaces: number | null;
    targetRows: number | null;
    targetVectorBytes: number | null;
    previousOperationId: string | null;
    backupManifestHash: string;
    execution: "not-read-select-operation";
    currentness: "not-evaluated-use-stopped-service-cli";
    physicalFreedBytes: null;
}
