/** 整理命令 v2：与已发布 K/X 人审 v1 并存，批准/修订和应用是不同授权类型。 */
import type { MaintenanceApplyInput, MaintenanceProposalView, MemoryAppliedOperation } from "./types";
export interface MaintenanceReviewInput {
    id: string;
    revision: number;
    planHash: string;
    decision: "accept" | "reject" | "revise";
    note: string;
    draft?: unknown;
    survivorId?: string;
}
export interface WebMaintenanceReview extends MaintenanceReviewInput {
    requestId: string;
}
export interface WebMaintenanceApply extends MaintenanceApplyInput {
    requestId: string;
}
/** 内部原生控制不来自 JSON；在原生锁内核验，旧 CLI 调用省略保持原语义。 */
export interface MaintenanceReviewControl {
    beforeCommit?: () => void | Promise<void>;
    committed?: (view: MaintenanceProposalView) => void;
}
export interface MaintenanceApplyControl {
    beforeCommit?: () => void | Promise<void>;
    beforeProjection?: () => void | Promise<void>;
}
export type MaintenanceCommandTarget = {
    kind: "knowledge" | "experience";
    id: string;
    revision: number;
    planHash: string;
} & ({
    decision: "accept" | "reject" | "revise";
} | {
    approvalHash: string;
    operationId: string;
});
export interface MaintenanceCommandAccepted {
    version: 2;
    kind: "web-command-accepted";
    projectId: string;
    requestId: string;
    commandType: "maintenance-review" | "maintenance-apply";
    commandHash: string;
    createdAt: string;
    target: MaintenanceCommandTarget;
}
export interface MaintenanceReviewOutcome {
    type: "maintenance-review";
    kind: "knowledge" | "experience";
    id: string;
    revision: number;
    planHash: string;
    decision: "accept" | "reject" | "revise";
    approvalHash: string | null;
    recordHash: string;
}
export interface MaintenanceApplyOutcome {
    type: "maintenance-apply";
    kind: "knowledge" | "experience";
    id: string;
    revision: number;
    planHash: string;
    approvalHash: string;
    operationId: string;
    operationHash: string;
    recordHash: string;
    outputRevisions: string[];
    projection: "complete" | "pending" | "unknown";
}
export type MaintenanceCommandOutcome = MaintenanceReviewOutcome | MaintenanceApplyOutcome;
export interface MaintenanceCommandResult {
    version: 2;
    kind: "web-command-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown";
    outcome: MaintenanceCommandOutcome | null;
    code: "maintenance-completed" | "maintenance-not-committed" | "maintenance-outcome-unknown";
}
export interface MaintenanceNativeCommit {
    operation: MemoryAppliedOperation;
    operationHash: string;
    recordHash: string;
}
