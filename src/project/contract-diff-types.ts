/** 契约差异只描述封存事实；compatible仅对应一条明确规则，不授予部署/合并或知识资格。 */
import type { ContractGraph, ContractSource, ContractScalar } from "./contract-types";
export interface ContractComparisonSide {
    snapshotHash: string;
    projectId: string;
    protocolHash: string;
    scopeHash: string;
    toolHash: string;
    /** 从封存原文读取的方言；OpenAPI info.version是API版本，不能把它误当3.0/3.1方言。 */
    dialects: Record<string, string>;
    graph: ContractGraph;
}
export type ContractDiffDirection = "operation" | "request" | "response";
export interface ContractDiffFinding {
    id: string;
    operation: string;
    direction: ContractDiffDirection;
    path: string;
    ruleId: string;
    result: "compatible" | "potentially-breaking" | "unknown";
    explanation: string;
    before: ContractSource | null;
    after: ContractSource | null;
    beforeValue: ContractScalar | ContractScalar[];
    afterValue: ContractScalar | ContractScalar[];
    /** 仅现有HTTP static-linked给出的操作级候选，不冒充消费者字段读取证明。 */
    potentialConsumers: { snapshot: "before" | "after"; client: string; serviceId: string; source: import("./contract-java-types").JavaContractSource; assumptions: string[]; fieldRead: "not-proven" }[];
    omittedConsumers: number;
}
export interface ContractDiffOptions {
    maxOperations: number;
    maxComparisons: number;
    maxFindings: number;
    maxDepth: number;
}
export interface ContractOperationComparison {
    key: string;
    status: "added" | "removed" | "compared" | "unchanged" | "incomparable" | "budget-excluded";
    reasons: string[];
    before: string[];
    after: string[];
}
export interface ContractDiffReport {
    version: 1;
    kind: "contract-direction-diff";
    ruleVersion: "contract-direction-v1";
    projectId: string;
    beforeHash: string;
    afterHash: string;
    status: "observed" | "partial" | "incomparable";
    reasons: string[];
    operations: ContractOperationComparison[];
    findings: ContractDiffFinding[];
    coverage: { beforeOperations: number | null; afterOperations: number | null; compared: number; incomparable: number; omittedOperations: number; comparisons: number; omittedFindings: number };
    limitations: string[];
    reportHash: string;
}
