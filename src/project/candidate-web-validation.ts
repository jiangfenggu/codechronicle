/** 用户JSON、日志DTO分别校验；没有actor、自报提交成功、任意路径或正文覆写字段。 */
import { JOB_UUID, JobError } from "./job-store";
import { evolutionExact } from "./evolution-validation";
import { candidateId, candidateSha, candidateDigest, parseCandidateImportCommand } from "./candidate-validation";
import type { CandidateWebAction, CandidateWebInput, CandidateWebAccepted, CandidateWebRunning, CandidateWebResult, CandidateWebOutcome } from "./candidate-web-types";
const stamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export function parseCandidateWebInput(action: CandidateWebAction, raw: unknown): CandidateWebInput {
    try {
        const o = evolutionExact(raw, action === "candidate-review" ? "version,requestId,projectId,bundleId,expectedHash,decision,note,operationId" : "version,requestId,projectId,kind,bundleId,planHash,reviewHash,operationId");
        if (!["candidate-review", "candidate-import"].includes(action) || o.version !== 1 || typeof o.requestId !== "string" || !JOB_UUID.test(o.requestId) || typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId)) throw new Error("identity");
        if (action === "candidate-review") {
            if (!candidateId(o.bundleId) || !candidateSha(o.expectedHash) || !candidateId(o.operationId) || !["accept", "reject"].includes(String(o.decision)) || typeof o.note !== "string" || !o.note.trim() || o.note.length > 4000) throw new Error("review");
        } else { const { requestId, ...native } = o; void requestId; parseCandidateImportCommand(native); }
        return raw as CandidateWebInput;
    } catch { throw new JobError(400, "candidate-command-input-invalid"); }
}
/** 固定字段顺序，HTTP属性顺序变化不改变操作含义；完整理由属于显式的人审输入。 */
export function candidateWebHash(action: CandidateWebAction, i: CandidateWebInput) {
    return candidateDigest([action, i.version, i.projectId, i.requestId, i.bundleId, i.operationId,
        "decision" in i ? [i.expectedHash, i.decision, i.note] : [i.kind, i.planHash, i.reviewHash]]);
}
export function parseCandidateWebAccepted(raw: unknown, project: string, id: string): CandidateWebAccepted {
    const o = evolutionExact(raw, "version,kind,projectId,requestId,action,commandHash,createdAt,input");
    if (o.version !== 1 || o.kind !== "candidate-web-accepted" || o.projectId !== project || o.requestId !== id || !JOB_UUID.test(id) || !["candidate-review", "candidate-import"].includes(String(o.action)) || !stamp(o.createdAt)) throw new Error("candidate-web-accepted-invalid");
    const i = parseCandidateWebInput(o.action as CandidateWebAction, o.input);
    if (i.projectId !== project || i.requestId !== id || o.commandHash !== candidateWebHash(o.action as CandidateWebAction, i)) throw new Error("candidate-web-intent-binding");
    return raw as CandidateWebAccepted;
}
export function parseCandidateWebRunning(raw: unknown, id: string, previous: string): CandidateWebRunning {
    const o = evolutionExact(raw, "version,kind,requestId,previousHash,startedAt");
    if (o.version !== 1 || o.kind !== "candidate-web-running" || o.requestId !== id || o.previousHash !== previous || !stamp(o.startedAt)) throw new Error("candidate-web-running-invalid"); return raw as CandidateWebRunning;
}
export function parseCandidateWebOutcome(raw: unknown, a: CandidateWebAccepted): CandidateWebOutcome {
    const o = evolutionExact(raw, "action,bundleId,operationId,nativeState,reviewHash,receiptHash,outputRevisions");
    if (o.action !== a.action || o.bundleId !== a.input.bundleId || o.operationId !== a.input.operationId || !["reviewed", "committed", "prepared-not-committed", "incomplete", "conflict", "not-started"].includes(String(o.nativeState)) || o.reviewHash !== null && !candidateSha(o.reviewHash) || o.receiptHash !== null && !candidateSha(o.receiptHash) || !Array.isArray(o.outputRevisions) || o.outputRevisions.length > 20 || o.outputRevisions.some(v => typeof v !== "string" || !/^[KX]:[a-f0-9]{24}:1$/.test(v)) || new Set(o.outputRevisions).size !== o.outputRevisions.length) throw new Error("candidate-web-outcome-invalid");
    if (a.action === "candidate-review" && (o.nativeState !== "reviewed" || !o.reviewHash || o.receiptHash !== null || o.outputRevisions.length) || a.action === "candidate-import" && (o.nativeState === "reviewed" || !o.reviewHash || "reviewHash" in a.input && o.reviewHash !== a.input.reviewHash || (o.nativeState === "committed" ? !o.receiptHash || !o.outputRevisions.length : o.receiptHash !== null || o.outputRevisions.length))) throw new Error("candidate-web-outcome-state");
    return raw as CandidateWebOutcome;
}
export function parseCandidateWebResult(raw: unknown, a: CandidateWebAccepted, previous: string): CandidateWebResult {
    const o = evolutionExact(raw, "version,kind,requestId,previousHash,finishedAt,status,outcome");
    if (o.version !== 1 || o.kind !== "candidate-web-result" || o.requestId !== a.requestId || o.previousHash !== previous || !stamp(o.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(o.status))) throw new Error("candidate-web-result-invalid");
    const outcome = o.outcome === null ? null : parseCandidateWebOutcome(o.outcome, a);
    if (o.status === "completed" && (!outcome || !["reviewed", "committed"].includes(outcome.nativeState)) || o.status === "rejected" && outcome) throw new Error("candidate-web-result-contradiction"); return raw as CandidateWebResult;
}
