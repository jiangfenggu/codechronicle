/** MEMORY-3a 独立术语 DTO。原文位置使用 UTF-16，字节预算使用 UTF-8；人审术语不授予 K/X 资格。 */
import type { EvolutionInput } from "./evolution-types";
export interface TermRequest {
    scope: string;
    language: string;
    references: string[];
    phrases: string[];
}
export interface TermOccurrence {
    reference: string;
    recordHash: string;
    field: string;
    start: number;
    end: number;
    original: string;
    textHash: string;
}
/** 只保存允许字段的原文快照，recordHash 绑定完整原生修订；该投影不能代替 K/X 审核正文。 */
export interface TermSource {
    reference: string;
    recordHash: string;
    repositories: string[];
    fields: {
        field: string;
        text: string;
    }[];
}
export interface TermCandidate {
    id: string;
    normalized: string;
    occurrences: TermOccurrence[];
}
export interface TermBundle {
    version: 1;
    kind: "term-candidates";
    analysisId: string;
    projectId: string;
    createdAt: string;
    policyHash: string;
    request: TermRequest;
    input: EvolutionInput;
    sources: TermSource[];
    candidates: TermCandidate[];
    coverage: {
        sources: number;
        fields: number;
        occurrences: number;
        candidates: number;
        limitations: string[];
    };
    bundleHash: string;
}
export interface TermDraftInput {
    analysisId: string;
    analysisHash: string;
    candidateIds: string[];
    canonicalForm: string;
    note: string;
    operationId: string;
}
export interface TermReviseInput extends TermDraftInput {
    termId: string;
    revision: number;
    expectedHash: string;
}
export interface TermReviewInput {
    termId: string;
    revision: number;
    expectedHash: string;
    decision: "accept" | "reject" | "revoke";
    note: string;
    operationId: string;
}
export interface TermRevision {
    termId: string;
    revision: number;
    initialForm: string;
    canonicalForm: string;
    originalForms: string[];
    language: string;
    repositories: string[];
    sourceOccurrences: TermOccurrence[];
    analysisId: string;
    analysisHash: string;
    candidateIds: string[];
    decision: "candidate" | "accepted" | "rejected" | "revoked";
    lifecycle: "active" | "revoked";
    createdAt: string;
    note: string;
    previousRef: string | null;
    recordHash: string;
}
export interface TermOperation {
    operationId: string;
    action: "propose" | "revise" | "accept" | "reject" | "revoke";
    requestHash: string;
    outputReference: string;
    recordHash: string;
}
export interface TermLedger {
    version: 1;
    projectId: string;
    revisions: TermRevision[];
    appliedOperations: TermOperation[];
}
export interface TermHooks {
    accountRead?: (n: number) => void;
    beforeCommit?: () => void | Promise<void>;
    afterCommit?: () => void | Promise<void>;
}
