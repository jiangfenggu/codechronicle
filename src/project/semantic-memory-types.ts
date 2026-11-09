/** MEMORY-4独立协议。网络输入限原query与原生合格K/X全文；候选相似不代表内容等价。 */
import type { ScenarioTaskKind } from "./types";
import type { EvolutionInput } from "./evolution-types";
import type { ScenarioRetrievalTrace } from "./scenario-session";
import type { EmbeddingRequestReceipt } from "./embedding-execution";
export interface SemanticMemoryRequest {
    version: 1;
    projectId: string;
    query: string;
    taskKind: ScenarioTaskKind;
    repositories: string[];
    memoryReferences: string[];
    providerHash: string;
    minSimilarity: number;
    budget: {
        maxRequests: number;
        maxInputBytes: number;
        maxBodyBytes: number;
        maxTotalBodyBytes: number;
        maxPairs: number;
    };
    cache: {
        mode: "cold" | "reuse" | "rebuild";
        sourceAnalysisId: string | null;
    };
}
export interface SemanticMemoryCandidate {
    reference: string;
    kind: "knowledge" | "experience";
    recordHash: string;
    textHash: string;
    text: string;
    repositories: string[];
    record: Record<string, unknown>;
}
export interface SemanticMemoryInput {
    version: 1;
    kind: "semantic-memory-input";
    analysisId: string;
    projectId: string;
    createdAt: string;
    model: string;
    request: SemanticMemoryRequest;
    protocolHash: string;
    configurationHash: string;
    retrievalPolicyHash: string;
    /** 计划阶段封存复用/重建来源；只读检查本身不递归重放旧请求。 */
    cacheSource: {
        analysisId: string;
        manifestHash: string;
    } | null;
    source: EvolutionInput;
    candidates: SemanticMemoryCandidate[];
    scenario: ScenarioRetrievalTrace;
    pairs: [
        string,
        string
    ][];
    coverage: {
        declared: number;
        eligible: number;
        excluded: string[];
        possiblePairs: number;
        prefilterOmitted: number;
        budgetOmitted: number;
    };
    inputHash: string;
}
export interface SemanticMemoryAttempt {
    version: 1;
    id: string;
    analysisId: string;
    inputHash: string;
    providerHash: string;
    createdAt: string;
    bodyHash: string;
    bodyBytes: number;
    inputBytes: number;
    positions: number[];
    inputs: {
        reference: string;
        hash: string;
        bytes: number;
    }[];
}
export interface SemanticMemoryReceipt extends EmbeddingRequestReceipt {
    version: 1;
    id: string;
    finishedAt: string;
}
export interface SemanticMemorySuggestion {
    type: "semantic-duplicate-candidate";
    references: [
        string,
        string
    ];
    similarity: number;
    confidence: "weak-signal";
    state: "pending-review-not-converted";
    limitations: string[];
}
export interface SemanticMemoryObservation {
    version: 1;
    analysisId: string;
    inputHash: string;
    dimensions: number | null;
    cacheHits: number;
    requestCount: number;
    inputBytes: number;
    bodyBytes: number;
    tokens: {
        prompt: number | null;
        total: number | null;
    };
    fees: "not-measured";
    vectors: {
        reference: string;
        key: string;
        vectorHash: string;
    }[];
    suggestions: SemanticMemorySuggestion[];
    comparedPairs: number;
    elapsedMs: number;
}
export interface SemanticMemoryHooks {
    signal?: AbortSignal;
    point?: (point: "before-request" | "after-request" | "before-publish") => void | Promise<void>;
}
/** 独立人类决定与转换回执；语义接受不等于原生重复证明或维护批准。 */
export interface SemanticReviewInput {
    analysisId: string;
    references: [
        string,
        string
    ];
    expectedHash: string;
    decision: "accept" | "reject";
    note: string;
    operationId: string;
}
export interface SemanticReview {
    version: 1;
    kind: "semantic-memory-review";
    projectId: string;
    analysisId: string;
    references: [
        string,
        string
    ];
    suggestionHash: string;
    inputHash: string;
    decision: "accept" | "reject";
    note: string;
    operationId: string;
    createdAt: string;
    reviewHash: string;
}
export interface SemanticConvertInput {
    analysisId: string;
    references: [
        string,
        string
    ];
    expectedHash: string;
    reviewHash: string;
    operationId: string;
}
