/** 术语Web命令严格映射：requestId仅属于HTTP，原生operationId随原子账本回执绑定，不携带actor。 */
import { JOB_UUID, JobError } from "./job-store";
import { evolutionExact } from "./evolution-validation";
import { parseTermDraft, parseTermReview } from "./term-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import type { TermDraftInput, TermReviseInput, TermReviewInput } from "./term-types";
export type TermWebAction = "term-propose" | "term-revise" | "term-review";
export type TermWebInput = {
    requestId: string;
} & (TermDraftInput | TermReviseInput | TermReviewInput);
export interface TermWebAccepted {
    version: 1;
    kind: "term-web-accepted";
    projectId: string;
    requestId: string;
    action: TermWebAction;
    input: TermWebInput;
    commandHash: string;
    createdAt: string;
}
export interface TermWebRunning {
    version: 1;
    kind: "term-web-running";
    requestId: string;
    previousHash: string;
    startedAt: string;
}
export interface TermWebOutcome {
    operationId: string;
    reference: string;
    recordHash: string;
    decision: string;
    analysisId: string;
    analysisHash: string;
}
export interface TermWebResult {
    version: 1;
    kind: "term-web-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown";
    outcome: TermWebOutcome | null;
}
export interface TermWebView {
    version: 1;
    requestId: string;
    action: TermWebAction | null;
    commandHash: string | null;
    status: string;
    journalStatus: string;
    authority: "committed" | "not-committed" | "unverified";
    outcome: TermWebOutcome | null;
}
const stamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function parseTermWebInput(action: TermWebAction, raw: unknown): TermWebInput { try {
    if (!["term-propose", "term-revise", "term-review"].includes(action))
        throw new Error();
    const fields = action === "term-review" ? "termId,revision,expectedHash,decision,note,operationId" : "analysisId,analysisHash,candidateIds,canonicalForm,note,operationId" + (action === "term-revise" ? ",termId,revision,expectedHash" : ""), o = evolutionExact(raw, "requestId," + fields);
    if (typeof o.requestId !== "string" || !JOB_UUID.test(o.requestId))
        throw new Error();
    const { requestId, ...native } = o;
    if (action === "term-review")
        parseTermReview(native);
    else
        parseTermDraft(native, action === "term-revise");
    return raw as TermWebInput;
}
catch {
    throw new JobError(400, "term-command-input-invalid");
} }
export const termWebHash = (action: TermWebAction, input: TermWebInput) => digest([action, input]);
export function parseTermWebAccepted(raw: unknown, projectId: string, id: string): TermWebAccepted { const o = evolutionExact(raw, "version,kind,projectId,requestId,action,input,commandHash,createdAt"); if (o.version !== 1 || o.kind !== "term-web-accepted" || o.projectId !== projectId || o.requestId !== id || !stamp(o.createdAt))
    throw new Error("术语Web受理无效"); const input = parseTermWebInput(o.action as TermWebAction, o.input); if (input.requestId !== id || termWebHash(o.action as TermWebAction, input) !== o.commandHash)
    throw new Error("术语Web输入绑定无效"); return raw as TermWebAccepted; }
export function parseTermWebRunning(raw: unknown, id: string, previous: string): TermWebRunning { const o = evolutionExact(raw, "version,kind,requestId,previousHash,startedAt"); if (o.version !== 1 || o.kind !== "term-web-running" || o.requestId !== id || o.previousHash !== previous || !stamp(o.startedAt))
    throw new Error("术语Web运行无效"); return raw as TermWebRunning; }
export function parseTermWebResult(raw: unknown, a: TermWebAccepted, previous: string): TermWebResult { const o = evolutionExact(raw, "version,kind,requestId,previousHash,finishedAt,status,outcome"); if (o.version !== 1 || o.kind !== "term-web-result" || o.requestId !== a.requestId || o.previousHash !== previous || !stamp(o.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(o.status)))
    throw new Error("术语Web结果无效"); if (o.outcome !== null) {
    const r = evolutionExact(o.outcome, "operationId,reference,recordHash,decision,analysisId,analysisHash");
    if (r.operationId !== a.input.operationId || typeof r.reference !== "string" || !/^T:[a-f0-9]{24}:[1-9][0-9]*$/.test(r.reference) || !sha(r.recordHash) || !sha(r.analysisHash) || typeof r.analysisId !== "string" || !/^[a-f0-9-]{36}$/.test(r.analysisId) || r.decision !== (a.action === "term-review" ? (a.input as TermReviewInput).decision === "accept" ? "accepted" : (a.input as TermReviewInput).decision === "reject" ? "rejected" : "revoked" : "candidate"))
        throw new Error("术语Web原子回执绑定无效");
} if (o.status === "completed" && o.outcome === null || o.status === "rejected" && o.outcome !== null)
    throw new Error("术语Web结果矛盾"); return raw as TermWebResult; }
