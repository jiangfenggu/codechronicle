/** 整理 Web 命令 v2 的固定边界。原生 parser 决定 D 授权格式，Web 只加 requestId 与阶段绑定。 */
import { hash } from "./paths";
import { JOB_UUID, JobError } from "./job-store";
import { parseMaintenanceApplyInput } from "./memory-apply";
import type { MaintenanceCommandAccepted, MaintenanceCommandResult, WebMaintenanceReview, WebMaintenanceApply } from "./maintenance-command-types";
const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);
const keys = (x: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(key => Object.hasOwn(x, key)) && Object.keys(x).every(key => required.includes(key) || optional.includes(key));
const hex = (x: unknown, n = 64) => typeof x === "string" && new RegExp(`^[a-f0-9]{${n}}$`).test(x);
const rev = (x: unknown) => Number.isSafeInteger(x) && Number(x) >= 1 && Number(x) <= 100;
const kind = (x: unknown) => x === "knowledge" || x === "experience";
const date = (x: unknown) => typeof x === "string" && Number.isFinite(Date.parse(x));
/** 固定字段与128KB预算；revise 须完整草稿，其他决定不得暗带新正文或保留 ID。 */
export function parseWebMaintenanceReview(raw: unknown): WebMaintenanceReview {
    if (!object(raw) || !keys(raw, ["requestId", "id", "revision", "planHash", "decision", "note"], ["draft", "survivorId"]) || typeof raw.requestId !== "string" || !JOB_UUID.test(raw.requestId) || !hex(raw.id, 32) || !rev(raw.revision) || !hex(raw.planHash) || !["accept", "reject", "revise"].includes(String(raw.decision)) || typeof raw.note !== "string" || !raw.note.trim() || raw.note.length > 4000 || /[\x00\x7f]/.test(raw.note) ||
        (raw.decision === "revise" ? !object(raw.draft) || raw.survivorId !== undefined && !hex(raw.survivorId, 24) : Object.hasOwn(raw, "draft") || Object.hasOwn(raw, "survivorId")))
        throw new JobError(400, "maintenance-review-input-invalid");
    if (Buffer.byteLength(JSON.stringify(raw)) > 128000)
        throw new JobError(413, "maintenance-input-budget");
    return structuredClone(raw) as unknown as WebMaintenanceReview;
}
/** Web requestId 只属于命令日志；剥离后使用原生 D parser，不放宽 operationId/批准绑定。 */
export function parseWebMaintenanceApply(raw: unknown): WebMaintenanceApply {
    if (!object(raw) || typeof raw.requestId !== "string" || !JOB_UUID.test(raw.requestId))
        throw new JobError(400, "maintenance-apply-input-invalid");
    const { requestId, ...rest } = raw;
    try {
        return { requestId, ...parseMaintenanceApplyInput(rest) };
    }
    catch {
        throw new JobError(400, "maintenance-apply-input-invalid");
    }
}
/** 独立命令类型参与 hash，避免同一 UUID 被拿去切换 review/apply；不改变原生 operationId。 */
export function maintenanceCommandHash(type: MaintenanceCommandAccepted["commandType"], raw: unknown): string {
    const order = (v: unknown): unknown => Array.isArray(v) ? v.map(order) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(key => [key, order(v[key])])) : v;
    return hash(JSON.stringify(["web-maintenance-command-v2", type, order(raw)]));
}
/** 版本2的记录保留完整计划/批准/操作绑定；版本1人审记录仍由原解析器处理。 */
export function parseMaintenanceAccepted(raw: unknown, projectId: string, id: string): MaintenanceCommandAccepted {
    if (!object(raw) || !keys(raw, ["version", "kind", "projectId", "requestId", "commandType", "commandHash", "createdAt", "target"]) || raw.version !== 2 || raw.kind !== "web-command-accepted" || raw.projectId !== projectId || raw.requestId !== id || !JOB_UUID.test(id) || !["maintenance-review", "maintenance-apply"].includes(String(raw.commandType)) || !hex(raw.commandHash) || !date(raw.createdAt) || !object(raw.target))
        throw new JobError(409, "maintenance-command-invalid");
    const t = raw.target, review = raw.commandType === "maintenance-review";
    if (!keys(t, ["kind", "id", "revision", "planHash", ...(review ? ["decision"] : ["approvalHash", "operationId"])]) || !kind(t.kind) || !hex(t.id, 32) || !rev(t.revision) || !hex(t.planHash) ||
        (review ? !["accept", "reject", "revise"].includes(String(t.decision)) : !hex(t.approvalHash) || !hex(t.operationId, 32)))
        throw new JobError(409, "maintenance-target-invalid");
    return raw as unknown as MaintenanceCommandAccepted;
}
/** completed 的目标与 accepted 必须逐字段一致；原生事实核对另在读取层执行。 */
export function parseMaintenanceResult(raw: unknown, a: MaintenanceCommandAccepted, previousHash: string): MaintenanceCommandResult {
    if (!object(raw) || !keys(raw, ["version", "kind", "requestId", "previousHash", "finishedAt", "status", "outcome", "code"]) || raw.version !== 2 || raw.kind !== "web-command-result" || raw.requestId !== a.requestId || raw.previousHash !== previousHash || !date(raw.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(raw.status)))
        throw new JobError(409, "maintenance-result-invalid");
    if (raw.status !== "completed") {
        if (raw.outcome !== null || raw.code !== (raw.status === "rejected" ? "maintenance-not-committed" : "maintenance-outcome-unknown"))
            throw new JobError(409, "maintenance-result-state");
    }
    else {
        const o = raw.outcome, t = a.target;
        if (!object(o) || raw.code !== "maintenance-completed" || o.type !== a.commandType || o.kind !== t.kind || o.id !== t.id || !hex(o.recordHash) || !hex(o.planHash))
            throw new JobError(409, "maintenance-output-invalid");
        if (a.commandType === "maintenance-review" && "decision" in t) {
            if (!keys(o, ["type", "kind", "id", "revision", "planHash", "decision", "approvalHash", "recordHash"]) || o.decision !== t.decision || o.revision !== t.revision + (t.decision === "revise" ? 1 : 0) ||
                (t.decision === "revise" ? o.approvalHash !== null : !hex(o.approvalHash) || o.planHash !== t.planHash))
                throw new JobError(409, "maintenance-review-output-invalid");
        }
        else if ("operationId" in t) {
            if (!keys(o, ["type", "kind", "id", "revision", "planHash", "approvalHash", "operationId", "operationHash", "recordHash", "outputRevisions", "projection"]) || o.revision !== t.revision || o.planHash !== t.planHash || o.approvalHash !== t.approvalHash || o.operationId !== t.operationId || !hex(o.operationHash) || !["complete", "pending", "unknown"].includes(String(o.projection)) || !Array.isArray(o.outputRevisions) || !o.outputRevisions.length || o.outputRevisions.length > 20 || o.outputRevisions.some(ref => typeof ref !== "string" || !new RegExp(`^${t.kind === "knowledge" ? "K" : "X"}:[a-f0-9]{24}:[1-9][0-9]{0,8}$`).test(ref)))
                throw new JobError(409, "maintenance-apply-output-invalid");
        }
        else
            throw new JobError(409, "maintenance-output-kind");
    }
    return raw as unknown as MaintenanceCommandResult;
}
