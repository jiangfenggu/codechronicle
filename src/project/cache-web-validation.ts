/** 管理区 schema 必须没有任意文本引用：只有 IDs、哈希、固定枚举和规范时间可以被扫描排除。 */
import { hash } from "./paths";
import { JOB_UUID, JobError } from "./job-store";
import type { CacheWebAction, CacheWebInput, CacheWebAccepted, CacheWebRunning, CacheWebResult } from "./cache-web-types";
const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).sort().join(",") === keys.sort().join(",");
const hex = (v: unknown, n = 64) => typeof v === "string" && new RegExp(`^[a-f0-9]{${n}}$`).test(v);
const stamp = (v: unknown) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v) && Number.isFinite(Date.parse(v));
/** 固定动作决定严格字段集合；Web 理由只给原生批准链，永不进入基线排除的管理文件。 */
export function parseCacheWebInput(action: CacheWebAction, raw: unknown): CacheWebInput {
    const fields = { "cache-plan": ["requestId"], "cache-review": ["requestId", "id", "planHash", "decision", "note"], "cache-apply": ["requestId", "id", "planHash", "approvalHash", "operationId"], "cache-restore": ["requestId", "operationId", "bindingHash"] }[action];
    if (!obj(raw) || !fields || !exact(raw, fields) || typeof raw.requestId !== "string" || !JOB_UUID.test(raw.requestId) ||
        action !== "cache-plan" && (!hex(raw.id ?? raw.operationId, 32) || (action === "cache-restore" ? !hex(raw.bindingHash) : !hex(raw.planHash))) ||
        action === "cache-apply" && (!hex(raw.approvalHash) || raw.id !== raw.operationId) ||
        action === "cache-review" && (!["accept", "reject"].includes(String(raw.decision)) || typeof raw.note !== "string" || !raw.note.trim() || raw.note.length > 2000 || /[\x00\x7f]/.test(raw.note)))
        throw new JobError(400, "cache-command-input-invalid");
    return structuredClone(raw) as unknown as CacheWebInput;
}
export function cacheWebHash(action: CacheWebAction, input: CacheWebInput): string { return hash(JSON.stringify(["native-cache-web-v1", action, Object.fromEntries(Object.entries(input).sort(([a], [b]) => a < b ? -1 : 1))])); }
/** 完整约束每个可排除字段，不能接受额外 payload/路径或任意时间文本隐藏引用。 */
export function parseCacheWebAccepted(raw: unknown, projectId: string, id: string): CacheWebAccepted {
    if (!obj(raw) || !exact(raw, ["version", "kind", "projectId", "requestId", "action", "requestHash", "createdAt", "target"]) || raw.version !== 1 || raw.kind !== "cache-web-accepted" || raw.projectId !== projectId || raw.requestId !== id || !JOB_UUID.test(id) || !["cache-plan", "cache-review", "cache-apply", "cache-restore"].includes(String(raw.action)) || !hex(raw.requestHash) || !stamp(raw.createdAt) || !obj(raw.target))
        throw new JobError(409, "cache-command-accepted-invalid");
    const t = raw.target;
    if (!exact(t, ["id", "planHash", "approvalHash", "bindingHash", "decision"]) || t.id !== null && !hex(t.id, 32) || [t.planHash, t.approvalHash, t.bindingHash].some(h => h !== null && !hex(h)) || t.decision !== null && !["accept", "reject"].includes(String(t.decision)))
        throw new JobError(409, "cache-command-target-invalid");
    const required = { "cache-plan": [null, null, null, null, null], "cache-review": [t.id, t.planHash, null, null, t.decision], "cache-apply": [t.id, t.planHash, t.approvalHash, null, null], "cache-restore": [t.id, null, null, t.bindingHash, null] }[raw.action as CacheWebAction];
    if (JSON.stringify([t.id, t.planHash, t.approvalHash, t.bindingHash, t.decision]) !== JSON.stringify(required) || raw.action !== "cache-plan" && t.id === null || ["cache-review", "cache-apply"].includes(String(raw.action)) && t.planHash === null || raw.action === "cache-apply" && t.approvalHash === null || raw.action === "cache-restore" && t.bindingHash === null || raw.action === "cache-review" && t.decision === null)
        throw new JobError(409, "cache-command-target-mismatch");
    return raw as unknown as CacheWebAccepted;
}
export function parseCacheWebRunning(raw: unknown, id: string, previousHash: string): CacheWebRunning {
    if (!obj(raw) || !exact(raw, ["version", "kind", "requestId", "previousHash", "startedAt"]) || raw.version !== 1 || raw.kind !== "cache-web-running" || raw.requestId !== id || raw.previousHash !== previousHash || !hex(previousHash) || !stamp(raw.startedAt))
        throw new JobError(409, "cache-command-running-invalid");
    return raw as unknown as CacheWebRunning;
}
export function parseCacheWebResult(raw: unknown, a: CacheWebAccepted, previousHash: string): CacheWebResult {
    if (!obj(raw) || !exact(raw, ["version", "kind", "requestId", "previousHash", "finishedAt", "status", "result"]) || raw.version !== 1 || raw.kind !== "cache-web-result" || raw.requestId !== a.requestId || raw.previousHash !== previousHash || !stamp(raw.finishedAt) || !["recorded", "outcome-unknown"].includes(String(raw.status)))
        throw new JobError(409, "cache-command-result-invalid");
    if (raw.status === "outcome-unknown") {
        if (raw.result !== null)
            throw new JobError(409, "cache-command-outcome-invalid");
    }
    else {
        const r = raw.result;
        if (!obj(r) || !exact(r, ["id", "planHash", "approvalHash", "bindingHash", "phase", "status"]) || !hex(r.id, 32) || !hex(r.planHash) || r.approvalHash !== null && !hex(r.approvalHash) || r.bindingHash !== null && !hex(r.bindingHash) || ![null, "quarantine", "restore"].includes(r.phase as null) || ![null, "complete", "partial", "conflict"].includes(r.status as null) || a.target.id !== null && a.target.id !== r.id || a.target.planHash !== null && a.target.planHash !== r.planHash || a.target.approvalHash !== null && a.target.approvalHash !== r.approvalHash || a.target.bindingHash !== null && a.target.bindingHash !== r.bindingHash)
            throw new JobError(409, "cache-command-result-binding");
        if (["cache-plan", "cache-review"].includes(a.action) ? r.bindingHash !== null || r.phase !== null || r.status !== null || (a.action === "cache-plan" ? r.approvalHash !== null : !hex(r.approvalHash)) : !hex(r.bindingHash) || !hex(r.approvalHash) || r.phase !== (a.action === "cache-apply" ? "quarantine" : "restore") || r.status === null)
            throw new JobError(409, "cache-command-result-phase");
    }
    return raw as unknown as CacheWebResult;
}
