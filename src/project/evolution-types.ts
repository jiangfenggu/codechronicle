/** MEMORY-1 派生分析 DTO。完整引用和原生状态是事实，独立建议不授予审核/场景资格。 */
import type { CommitTriggerConfig } from "./commit-trigger-types";
export interface EvolutionConfig {
    enabled: boolean;
    semantic: {
        enabled: boolean;
    };
    allowGeneration: boolean;
    /** 生成独立选择模型；有模型配置不等于允许调用。 */
    maintenanceGeneration?: { modelId: string };
    onIndexedCommit: boolean;
    /** 固定目标分支的本地提交触发；只做证据分析，不授予候选导入或生成权限。 */
    commitTrigger?: CommitTriggerConfig;
    aliasRanking: boolean;
    maxEntries: number;
    maxRevisions: number;
    maxPairs: number;
    maxSuggestions: number;
    maxInputBytes: number;
    maxOutputBytes: number;
}

export interface EvolutionOptions {
    scope?: string;
    since?: string;
}
export interface EvolutionSource {
    reference: string;
    before: string;
    after: string | null;
    state: "current" | "changed" | "missing";
    category: "evidence" | "event" | "artifact";
}
export interface EvolutionNode {
    reference: string;
    kind: "knowledge" | "experience";
    id: string;
    revision: number;
    recordHash: string;
    title: string;
    recordedAt: string;
    latest: boolean;
    decision: string;
    lifecycle: string;
    sourceCurrent: boolean;
    baseConditionsMet: boolean | null;
    scenario: "not-evaluated-no-task";
    repositories: string[];
    record: Record<string, unknown>;
    sources: EvolutionSource[];
    /** 范围/窗口外关联不回显 ID；recordHash 始终绑定未删减原生修订，投影不是原生完整副本。 */
    omittedLinks: number;
}
export interface EvolutionEdge {
    from: string;
    to: string;
    kind: "revision-next" | "derived-from" | "supersedes" | "conflicts" | "operation-output";
    basisHash: string;
}
export interface EvolutionEvent {
    id: string;
    kind: string;
    occurredAt: string;
    summary: string;
    outcome: string;
    evidence: string[];
    artifact: {
        path: string;
        hash: string;
    } | null;
    recordHash: string;
}
export interface EvolutionOperation {
    id: string;
    kind: "knowledge" | "experience";
    proposalRef: string;
    planHash: string;
    approvalHash: string;
    outputRevisions: string[];
    recordHash: string;
}
export interface EvolutionSuggestion {
    id: string;
    type: "revalidate" | "exact-duplicate" | "structure-conditions" | "relation-anomaly";
    references: string[];
    reason: string;
    counterEvidence: string;
    confidenceLabel: "evidence-backed" | "candidate";
    suggestionHash: string;
    basisHash: string;
    state: "pending-review-not-converted";
}
export interface EvolutionCoverage {
    totalRevisions: number;
    selectedRevisions: number;
    latestEntries: number;
    scopeOmitted: number;
    windowOmitted: number;
    omittedLinks: number;
    events: number;
    operations: number;
    pairs: number;
    sourceChanges: number;
    limitations: string[];
}
export interface EvolutionTimeline {
    version: 1;
    nodes: EvolutionNode[];
    events: EvolutionEvent[];
    operations: EvolutionOperation[];
    edges: EvolutionEdge[];
}
export interface EvolutionInput {
    version: 1;
    projectId: string;
    protocolHash: string;
    configurationHash: string;
    basisHash: string;
    options: EvolutionOptions;
    files: {
        relative: string;
        sha256: string | null;
        bytes: number;
    }[];
}
export interface EvolutionAnalysis {
    version: 1;
    kind: "memory-evolution";
    analysisId: string;
    projectId: string;
    basisHash: string;
    generatedAt: string;
    timeline: EvolutionTimeline;
    suggestions: EvolutionSuggestion[];
    coverage: EvolutionCoverage;
}
export interface EvolutionStart {
    version: 1;
    kind: "evolution-start";
    analysisId: string;
    projectId: string;
    basisHash: string;
    createdAt: string;
}
export interface EvolutionManifest {
    version: 1;
    kind: "evolution-manifest";
    analysisId: string;
    projectId: string;
    basisHash: string;
    files: {
        path: string;
        sha256: string;
        bytes: number;
    }[];
}
export interface EvolutionHooks {
    beforePublish?: () => void | Promise<void>;
}
