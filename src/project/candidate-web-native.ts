/** Web结果只读核对：原生决定/账本回执优先，绝不以Web result自述证明提交。 */
import { QueryError } from "./query-snapshot";
import { candidateDigest } from "./candidate-validation";
import { readCandidateBundle } from "./candidate-store";
import { readCandidateOperation, parseCandidateLedger } from "./candidate-import";
import { candidateJson } from "./candidate-store";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { CandidateWebStore } from "./candidate-web-store";
import type { CandidateWebAccepted, CandidateWebOutcome, CandidateWebView } from "./candidate-web-types";
export function readCandidateWebNative(root: string, accepted: CandidateWebAccepted, budget = new EvolutionGovernanceBudget()): CandidateWebOutcome | null {
    const i = accepted.input, { bundle, review } = readCandidateBundle(root, i.bundleId, budget);
    if (bundle.projectId !== accepted.projectId || bundle.bundleHash !== ("expectedHash" in i ? i.expectedHash : i.planHash)) throw new Error("candidate-web-native-bundle-binding");
    const base = { action: accepted.action, bundleId: i.bundleId, operationId: i.operationId, reviewHash: review?.reviewHash ?? null, receiptHash: null, outputRevisions: [] };
    if (accepted.action === "candidate-review" && "decision" in i) {
        if (!review) return null;
        if (review.operationId !== i.operationId || review.decision !== i.decision || review.note !== i.note) throw new Error("candidate-web-native-review-conflict");
        return { ...base, nativeState: "reviewed" };
    }
    if (!("kind" in i) || !review || review.decision !== "accept" || review.reviewHash !== i.reviewHash || bundle.request.kind !== i.kind) throw new Error("candidate-web-native-approval-binding");
    const { requestId, ...command } = i; void requestId;
    const operation = readCandidateOperation(root, i.operationId, budget);
    if (operation && candidateDigest(operation.command) !== candidateDigest(command)) throw new Error("candidate-web-native-command-conflict");
    const file = candidateJson(root, i.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", budget, 8000000);
    if (!file) throw new Error("candidate-web-native-ledger-missing");
    const ledger = parseCandidateLedger(file.value, i.kind, accepted.projectId), receipt = ledger.candidateImports?.find(r => r.operationId === i.operationId);
    if (receipt) {
        if (!operation?.prepared || candidateDigest(receipt) !== candidateDigest(operation.prepared.receipt)) throw new Error("candidate-web-native-receipt-conflict");
        return { ...base, nativeState: "committed", receiptHash: receipt.recordHash, outputRevisions: receipt.outputRevisions };
    }
    if (operation?.result) throw new Error("candidate-web-result-without-authority");
    return { ...base, nativeState: !operation ? "not-started" : !operation.prepared ? "incomplete" : file.hash === operation.prepared.sourceHash ? "prepared-not-committed" : "conflict" };
}
/** 没有result的命令也尝试只读核对权威；损坏保留unverified，不写日志。 */
export function inspectCandidateWeb(root: string, projectId: string, requestId: string, active = false, budget = new EvolutionGovernanceBudget(), store = new CandidateWebStore(root, projectId)): CandidateWebView {
    const chain = store.read(requestId, budget.charge);
    if (!chain) throw new QueryError(404, "candidate-command-not-found");
    const a = chain.accepted, journalStatus = chain.result?.status ?? (active ? chain.running ? "running" : "accepted" : "outcome-unknown");
    const base = { version: 1 as const, requestId, commandHash: a?.commandHash ?? null, action: a?.action ?? null, journalStatus };
    if (!a) return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null, code: "candidate-command-incomplete" };
    try {
        const outcome = readCandidateWebNative(root, a, budget), committed = outcome && ["reviewed", "committed"].includes(outcome.nativeState);
        if (chain.result?.status === "completed" && (!committed || candidateDigest(chain.result.outcome) !== candidateDigest(outcome))) throw new Error("candidate-web-native-result-changed");
        return { ...base, status: committed ? "completed" : active ? journalStatus : chain.result?.status === "rejected" ? "rejected" : "outcome-unknown", authority: committed ? "committed" : chain.result?.status === "rejected" && (!outcome || outcome.nativeState === "not-started") ? "not-committed" : "unverified", outcome, code: committed ? "candidate-native-confirmed" : "candidate-query-before-recovery" };
    } catch (error) {
        // 预算错误有独立类别；不能在读取已超限后假装成功报告未知。
        if (error instanceof importBudgetError || error instanceof QueryError) throw error;
        return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null, code: "candidate-native-unverified" };
    }
}
import { EvolutionGovernanceBudgetError as importBudgetError } from "./evolution-governance-store";
