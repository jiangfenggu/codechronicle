/** 工作台建议治理 DTO。Web requestId 是请求标识，原生 operationId 是恢复标识，二者不混用。 */
import type { EvolutionReviewInput, EvolutionConvertInput } from "./evolution-governance-types";
export type EvolutionWebAction = "evolution-review" | "evolution-convert";
export type EvolutionWebInput = ({
    requestId: string;
} & EvolutionReviewInput) | ({
    requestId: string;
    planHash: string;
} & EvolutionConvertInput);
export interface EvolutionWebAccepted {
    version: 1;
    kind: "evolution-web-accepted";
    projectId: string;
    requestId: string;
    action: EvolutionWebAction;
    commandHash: string;
    createdAt: string;
    target: {
        analysisId: string;
        suggestionId: string;
        suggestionHash: string;
        operationId: string;
        decision: "accept" | "reject" | null;
        reviewIntentHash: string | null;
        reviewHash: string | null;
        planHash: string | null;
    };
}
export interface EvolutionWebRunning {
    version: 1;
    kind: "evolution-web-running";
    requestId: string;
    previousHash: string;
    startedAt: string;
}
export interface EvolutionWebOutcome {
    type: EvolutionWebAction;
    reviewHash: string | null;
    operationId: string;
    proposalId: string | null;
    preparedHash: string | null;
    nativeState: string;
}
export interface EvolutionWebResult {
    version: 1;
    kind: "evolution-web-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown";
    outcome: EvolutionWebOutcome | null;
}
export interface EvolutionWebView {
    version: 1;
    requestId: string;
    action: EvolutionWebAction | null;
    commandHash: string | null;
    status: string;
    journalStatus: string;
    authority: "committed" | "not-committed" | "unverified";
    outcome: EvolutionWebOutcome | null;
    code: string;
}
