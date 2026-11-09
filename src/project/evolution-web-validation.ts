/** Web 输入与日志各自严格校验，客户端不能提交 actor 或伪造原生成功状态。 */
import { JOB_UUID, JobError } from "./job-store";
import { evolutionExact } from "./evolution-validation";
import { parseEvolutionReviewInput, parseEvolutionConvertInput, evolutionGovernanceHash, governanceId } from "./evolution-governance-validation";
import { evolutionDirectory } from "./evolution-store";
import type { EvolutionWebAction, EvolutionWebInput, EvolutionWebAccepted, EvolutionWebRunning, EvolutionWebResult, EvolutionWebOutcome } from "./evolution-web-types";
const sha = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const stamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export function parseEvolutionWebInput(action: EvolutionWebAction, raw: unknown): EvolutionWebInput {
    try {
        const o = evolutionExact(raw, action === "evolution-review" ? "requestId,analysisId,suggestionId,expectedHash,decision,note,operationId" : "requestId,analysisId,suggestionId,expectedHash,reviewHash,operationId,planHash");
        if (typeof o.requestId !== "string" || !JOB_UUID.test(o.requestId))
            throw new Error();
        const { requestId, planHash, ...native } = o;
        if (action === "evolution-review")
            parseEvolutionReviewInput(native);
        else {
            parseEvolutionConvertInput(native);
            if (!sha(planHash))
                throw new Error();
        }
        return raw as EvolutionWebInput;
    }
    catch {
        throw new JobError(400, "evolution-command-input-invalid");
    }
}
export function evolutionWebHash(action: EvolutionWebAction, input: EvolutionWebInput): string { return evolutionGovernanceHash([action, input]); }
/** 不保存理由全文，仍能用原生审核的 requestId/决定/理由重算意图绑定。 */
export function evolutionReviewIntent(input: {
    analysisId: string;
    suggestionId: string;
    expectedHash: string;
    decision: string;
    note: string;
    operationId: string;
}): string { return evolutionGovernanceHash(input); }
export function parseEvolutionWebAccepted(raw: unknown, projectId: string, id: string): EvolutionWebAccepted {
    const o = evolutionExact(raw, "version,kind,projectId,requestId,action,commandHash,createdAt,target"), t = evolutionExact(o.target, "analysisId,suggestionId,suggestionHash,operationId,decision,reviewIntentHash,reviewHash,planHash");
    if (o.version !== 1 || o.kind !== "evolution-web-accepted" || o.projectId !== projectId || o.requestId !== id || !JOB_UUID.test(id) || !sha(o.commandHash) || !stamp(o.createdAt) || !["evolution-review", "evolution-convert"].includes(String(o.action)) || typeof t.analysisId !== "string" || !governanceId(t.suggestionId) || !sha(t.suggestionHash) || !governanceId(t.operationId))
        throw new Error("演进Web受理无效");
    evolutionDirectory(t.analysisId);
    if (o.action === "evolution-review" ? !["accept", "reject"].includes(String(t.decision)) || !sha(t.reviewIntentHash) || t.reviewHash !== null || t.planHash !== null : t.decision !== null || t.reviewIntentHash !== null || !sha(t.reviewHash) || !sha(t.planHash))
        throw new Error("演进Web目标字段无效");
    return raw as EvolutionWebAccepted;
}
export function parseEvolutionWebRunning(raw: unknown, id: string, previous: string): EvolutionWebRunning { const o = evolutionExact(raw, "version,kind,requestId,previousHash,startedAt"); if (o.version !== 1 || o.kind !== "evolution-web-running" || o.requestId !== id || o.previousHash !== previous || !stamp(o.startedAt))
    throw new Error("演进Web运行记录无效"); return raw as EvolutionWebRunning; }
export function parseEvolutionWebOutcome(raw: unknown, a: EvolutionWebAccepted): EvolutionWebOutcome {
    const o = evolutionExact(raw, "type,reviewHash,operationId,proposalId,preparedHash,nativeState");
    if (o.type !== a.action || o.operationId !== a.target.operationId || !sha(o.reviewHash))
        throw new Error("演进Web原生结果绑定无效");
    if (a.action === "evolution-review" ? o.proposalId !== null || o.preparedHash !== null || o.nativeState !== "reviewed" : !governanceId(o.proposalId) || !sha(o.preparedHash) || o.reviewHash !== a.target.reviewHash || !["converted", "target-written-receipt-missing", "prepared", "outcome-unknown"].includes(String(o.nativeState)))
        throw new Error("演进Web原生结果字段无效");
    return raw as EvolutionWebOutcome;
}
export function parseEvolutionWebResult(raw: unknown, a: EvolutionWebAccepted, previous: string): EvolutionWebResult {
    const o = evolutionExact(raw, "version,kind,requestId,previousHash,finishedAt,status,outcome");
    if (o.version !== 1 || o.kind !== "evolution-web-result" || o.requestId !== a.requestId || o.previousHash !== previous || !stamp(o.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(o.status)))
        throw new Error("演进Web结果无效");
    if (o.outcome !== null)
        parseEvolutionWebOutcome(o.outcome, a);
    if (o.status === "completed" && (o.outcome === null || !["converted", "reviewed"].includes((o.outcome as EvolutionWebOutcome).nativeState)) || o.status === "rejected" && o.outcome !== null)
        throw new Error("演进Web终态自相矛盾");
    return raw as EvolutionWebResult;
}
