/** 关系工作台独立 v1 命令：旧 evolution-web v1 不接收关系字段。运行时校验才赋予 DTO 类型。 */
import { evolutionExact } from "./evolution-validation";
import { JOB_UUID, JobError } from "./job-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { parseRelationSelection, parseRelationReviewInput, parseRelationConvertInput, relationHash } from "./evolution-relation-validation";
import type { EvolutionRelationSelection, EvolutionRelationReviewInput, EvolutionRelationConvertInput } from "./evolution-relation-types";
export type RelationWebAction = "relation-save" | "relation-review" | "relation-convert";
export type RelationWebInput = {
    requestId: string;
} & ({
    selection: EvolutionRelationSelection;
    expectedPreviewHash: string;
} | EvolutionRelationReviewInput | EvolutionRelationConvertInput);
export interface RelationWebAccepted {
    version: 1;
    kind: "relation-web-accepted";
    projectId: string;
    requestId: string;
    action: RelationWebAction;
    input: RelationWebInput;
    commandHash: string;
    createdAt: string;
}
export interface RelationWebRunning {
    version: 1;
    kind: "relation-web-running";
    requestId: string;
    previousHash: string;
    startedAt: string;
}
export interface RelationWebOutcome {
    intentId: string;
    intentHash: string;
    reviewHash: string | null;
    operationId: string | null;
    proposalId: string | null;
    nativeState: string;
}
export interface RelationWebResult {
    version: 1;
    kind: "relation-web-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown";
    outcome: RelationWebOutcome | null;
}
export interface RelationWebView {
    version: 1;
    requestId: string;
    action: RelationWebAction | null;
    commandHash: string | null;
    status: string;
    journalStatus: string;
    authority: "committed" | "not-committed" | "unverified";
    outcome: RelationWebOutcome | null;
}
const stamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
export function parseRelationWebInput(action: RelationWebAction, raw: unknown): RelationWebInput {
    try {
        if (!["relation-save", "relation-review", "relation-convert"].includes(action))
            throw new Error();
        const o = evolutionExact(raw, action === "relation-save" ? "requestId,selection,expectedPreviewHash" : action === "relation-review" ? "requestId,intentId,expectedHash,decision,note,operationId" : "requestId,intentId,expectedHash,reviewHash,operationId");
        if (typeof o.requestId !== "string" || !JOB_UUID.test(o.requestId))
            throw new Error();
        const { requestId, ...native } = o;
        if (action === "relation-save") {
            parseRelationSelection(native.selection);
            if (!relationHash(native.expectedPreviewHash))
                throw new Error();
        }
        else if (action === "relation-review")
            parseRelationReviewInput(native);
        else
            parseRelationConvertInput(native);
        return raw as RelationWebInput;
    }
    catch {
        throw new JobError(400, "relation-command-input-invalid");
    }
}
export const relationWebHash = (action: RelationWebAction, input: RelationWebInput) => digest([action, input]);
export function parseRelationWebAccepted(raw: unknown, projectId: string, id: string): RelationWebAccepted { const o = evolutionExact(raw, "version,kind,projectId,requestId,action,input,commandHash,createdAt"); if (o.version !== 1 || o.kind !== "relation-web-accepted" || o.projectId !== projectId || o.requestId !== id || !stamp(o.createdAt))
    throw new Error("关系Web受理无效"); const input = parseRelationWebInput(o.action as RelationWebAction, o.input); if (input.requestId !== id || relationWebHash(o.action as RelationWebAction, input) !== o.commandHash)
    throw new Error("关系Web输入绑定无效"); return raw as RelationWebAccepted; }
export function parseRelationWebRunning(raw: unknown, id: string, previous: string): RelationWebRunning { const o = evolutionExact(raw, "version,kind,requestId,previousHash,startedAt"); if (o.version !== 1 || o.kind !== "relation-web-running" || o.requestId !== id || o.previousHash !== previous || !stamp(o.startedAt))
    throw new Error("关系Web运行阶段无效"); return raw as RelationWebRunning; }
export function parseRelationWebResult(raw: unknown, a: RelationWebAccepted, previous: string): RelationWebResult {
    const o = evolutionExact(raw, "version,kind,requestId,previousHash,finishedAt,status,outcome");
    if (o.version !== 1 || o.kind !== "relation-web-result" || o.requestId !== a.requestId || o.previousHash !== previous || !stamp(o.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(o.status)))
        throw new Error("关系Web结果无效");
    if (o.outcome !== null) {
        const out = evolutionExact(o.outcome, "intentId,intentHash,reviewHash,operationId,proposalId,nativeState"), input = a.input;
        const id = "selection" in input ? input.expectedPreviewHash.slice(0, 32) : input.intentId;
        if (out.intentId !== id || !relationHash(out.intentHash) || out.reviewHash !== null && !relationHash(out.reviewHash) || out.operationId !== null && (typeof out.operationId !== "string" || !/^[a-f0-9]{32}$/.test(out.operationId)) || out.proposalId !== null && (typeof out.proposalId !== "string" || !/^[a-f0-9]{32}$/.test(out.proposalId)))
            throw new Error("关系Web原生结果无效");
        if (a.action === "relation-save" ? out.nativeState !== "saved" || out.operationId !== null || out.proposalId !== null || out.reviewHash !== null : a.action === "relation-review" ? out.nativeState !== "reviewed" || out.intentHash !== (input as EvolutionRelationReviewInput).expectedHash || out.operationId !== (input as EvolutionRelationReviewInput).operationId || out.proposalId !== null || !relationHash(out.reviewHash) : out.intentHash !== (input as EvolutionRelationConvertInput).expectedHash || out.operationId !== (input as EvolutionRelationConvertInput).operationId || out.proposalId === null || out.reviewHash !== (input as EvolutionRelationConvertInput).reviewHash || !["converted", "prepared", "target-written-receipt-missing", "outcome-unknown"].includes(String(out.nativeState)))
            throw new Error("关系Web动作输出不符");
    }
    if (o.status === "completed" && (o.outcome === null || !["saved", "reviewed", "converted"].includes((o.outcome as RelationWebOutcome).nativeState)) || o.status === "rejected" && o.outcome !== null)
        throw new Error("关系Web终态矛盾");
    return raw as RelationWebResult;
}
