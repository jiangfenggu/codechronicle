/** Web请求ID与原生操作ID分离。Java对照：判别联合类似sealed命令DTO；运行时仍需严格校验。 */
import type { CandidateImportCommand } from "./candidate-types";
export type CandidateWebAction = "candidate-review" | "candidate-import";
export interface CandidateReviewInput {
    version: 1; requestId: string; projectId: string; bundleId: string; expectedHash: string;
    decision: "accept" | "reject"; note: string; operationId: string;
}
export type CandidateWebInput = CandidateReviewInput | (CandidateImportCommand & { requestId: string });
export interface CandidateWebAccepted {
    version: 1; kind: "candidate-web-accepted"; projectId: string; requestId: string;
    action: CandidateWebAction; commandHash: string; createdAt: string; input: CandidateWebInput;
}
export interface CandidateWebRunning { version: 1; kind: "candidate-web-running"; requestId: string; previousHash: string; startedAt: string }
export interface CandidateWebOutcome {
    action: CandidateWebAction; bundleId: string; operationId: string; nativeState: "reviewed" | "committed" | "prepared-not-committed" | "incomplete" | "conflict" | "not-started";
    reviewHash: string | null; receiptHash: string | null; outputRevisions: string[];
}
export interface CandidateWebResult {
    version: 1; kind: "candidate-web-result"; requestId: string; previousHash: string; finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown"; outcome: CandidateWebOutcome | null;
}
export interface CandidateWebView {
    version: 1; requestId: string; commandHash: string | null; action: CandidateWebAction | null;
    status: string; journalStatus: string; authority: "committed" | "not-committed" | "unverified";
    outcome: CandidateWebOutcome | null; code: string;
}
