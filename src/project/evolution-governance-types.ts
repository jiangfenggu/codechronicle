/** MEMORY-2a DTO。审核、转换和原生应用是三个独立事实，不用一个布尔字段混在一起。 */
import type { MaintenanceProposal,MaintenancePlan } from "./types";
export interface EvolutionReviewInput {
    analysisId: string;
    suggestionId: string;
    expectedHash: string;
    decision: "accept" | "reject";
    note: string;
    operationId: string;
}
export interface EvolutionConvertInput {
    analysisId: string;
    suggestionId: string;
    expectedHash: string;
    reviewHash: string;
    operationId: string;
}
export interface EvolutionReview {
    version: 1;
    kind: "evolution-review";
    projectId: string;
    analysisId: string;
    manifestHash: string;
    basisHash: string;
    suggestionId: string;
    suggestionHash: string;
    sources: {
        reference: string;
        recordHash: string;
    }[];
    decision: "accept" | "reject";
    note: string;
    createdAt: string;
    requestId: string;
    reviewHash: string;
}
export interface EvolutionConversionPrepared {
    version: 1;
    kind: "evolution-conversion-prepared";
    projectId: string;
    operationId: string;
    analysisId: string;
    suggestionId: string;
    suggestionHash: string;
    reviewHash: string;
    manifestHash: string;
    basisHash: string;
    createdAt: string;
    proposal: MaintenanceProposal;
    proposalHash: string;
    preparedHash: string;
}
export interface EvolutionConversionResult {
    version: 1;
    kind: "evolution-conversion-result";
    operationId: string;
    preparedHash: string;
    proposalId: string;
    planHash: string;
    status: "converted";
}
/** 故障注入仅供测试，不能从配置或客户端 JSON 获取函数。 */
export interface EvolutionGovernanceHooks {
    /** 内部执行控制：HTTP 预算、停机/权限与所见原生计划绑定；不接受客户端回调。 */
    accountRead?:(bytes:number)=>void;
    beforeConversion?:(plan:MaintenancePlan)=>void|Promise<void>;
    beforeReview?: () => void | Promise<void>;
    fault?: (point: "after-prepared" | "before-proposal" | "after-proposal" | "before-result" | "after-result") => void | Promise<void>;
}
