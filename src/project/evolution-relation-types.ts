/** MEMORY-2c 独立关系意图。建议发现、明确动作、意图确认和原生提案批准分别绑定。 */
import type { MaintenancePlan, MaintenanceProposal } from "./types";
export interface EvolutionRelationSelection {
    analysisId: string;
    suggestionId: string;
    expectedHash: string;
    ownerRef: string;
    targetRef: string;
    action: "supersede" | "conflict" | "remove-relation";
    relation: "supersedes" | "conflicts";
}
export interface EvolutionRelationPreview {
    version: 1;
    kind: "evolution-relation-preview";
    projectId: string;
    selection: EvolutionRelationSelection;
    manifestHash: string;
    basisHash: string;
    plan: MaintenancePlan;
    planHash: string;
    previewHash: string;
}
export interface EvolutionRelationIntent {
    version: 1;
    kind: "evolution-relation-intent";
    intentId: string;
    createdAt: string;
    preview: EvolutionRelationPreview;
    intentHash: string;
}
export interface EvolutionRelationReviewInput {
    intentId: string;
    expectedHash: string;
    decision: "accept" | "reject";
    note: string;
    operationId: string;
}
export interface EvolutionRelationReview {
    version: 1;
    kind: "evolution-relation-review";
    projectId: string;
    intentId: string;
    intentHash: string;
    planHash: string;
    decision: "accept" | "reject";
    note: string;
    operationId: string;
    createdAt: string;
    reviewHash: string;
}
export interface EvolutionRelationConvertInput {
    intentId: string;
    expectedHash: string;
    reviewHash: string;
    operationId: string;
}
export interface EvolutionRelationPrepared {
    version: 1;
    kind: "evolution-relation-prepared";
    projectId: string;
    operationId: string;
    intentId: string;
    intentHash: string;
    reviewHash: string;
    createdAt: string;
    proposal: MaintenanceProposal;
    preparedHash: string;
}
export interface EvolutionRelationResult {
    version: 1;
    kind: "evolution-relation-result";
    operationId: string;
    preparedHash: string;
    proposalId: string;
    planHash: string;
    status: "converted";
}
export interface EvolutionRelationHooks {
    accountRead?: (bytes: number) => void;
    beforeWrite?: () => void | Promise<void>;
    fault?: (point: "after-prepared" | "before-proposal" | "after-proposal" | "before-result" | "after-result") => void | Promise<void>;
}
