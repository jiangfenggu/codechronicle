/** 人审命令与文件收据的严格解析。类型断言不提供授权，字段/版本/摘要/阶段都需运行时验证。 */
import { hash } from "./paths";
import { JobError, JOB_UUID } from "./job-store";
import type { WebMemoryReview, WebCommandAccepted, WebCommandRunning, WebCommandResult } from "./web-command-types";
import {parseMaintenanceAccepted,parseMaintenanceResult} from "./maintenance-command-validation";
const object = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw);
const digest = (raw: unknown) => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
const stamp = (raw: unknown) => typeof raw === "string" && Number.isFinite(Date.parse(raw));
const keys = (raw: Record<string, unknown>, required: string[], optional: string[] = []) => required.every(key => Object.hasOwn(raw, key)) && Object.keys(raw).every(key => required.includes(key) || optional.includes(key));
/**
 * 验证唯一的当前治理命令；revise 必须提供完整对象，accept/reject 不允许夹带新正文。
 * @param raw HTTP 解码后的 unknown。
 * @returns 独立复制的有界 DTO，后续异步不能被调用方改写。
 * @throws 字段、ID、理由、草稿或字节不符时在写入任何记录前拒绝。
 */
export function parseWebMemoryReview(raw: unknown): WebMemoryReview {
    if (!object(raw) || !keys(raw, ["requestId", "kind", "id", "revision", "recordHash", "decision", "note"], ["draft"]) || typeof raw.requestId !== "string" || !JOB_UUID.test(raw.requestId) ||
        !["knowledge", "experience"].includes(String(raw.kind)) || typeof raw.id !== "string" || !/^[a-f0-9]{24}$/.test(raw.id) || !Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1 || Number(raw.revision) > 10000 || !digest(raw.recordHash) ||
        !["accept", "reject", "revise"].includes(String(raw.decision)) || typeof raw.note !== "string" || !raw.note.trim() || raw.note.length > 4000 || /[\x00\x7f]/.test(raw.note) ||
        (raw.decision === "revise" ? !object(raw.draft) : Object.hasOwn(raw, "draft")))
        throw new JobError(400, "memory-review-input-invalid");
    if (Buffer.byteLength(JSON.stringify(raw)) > 128000)
        throw new JobError(413, "memory-review-input-budget");
    return structuredClone(raw) as unknown as WebMemoryReview;
}
/** 哈希用固定键序，保留 note/草稿原文；它不对不同 requestId 自动去重。 */
export function webCommandHash(input: WebMemoryReview): string {
    const order = (value: unknown): unknown => Array.isArray(value) ? value.map(order) : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, order(value[key])])) : value;
    return hash(JSON.stringify(["web-memory-review-v1", order(input)]));
}
/** 固定身份/目标必须与目录及原生项目一致；accepted 不证明执行已开始。 */
export function parseCommandAccepted(raw: unknown, projectId: string, requestId: string): WebCommandAccepted {
    if(object(raw)&&raw.version===2)return parseMaintenanceAccepted(raw,projectId,requestId);
    if (!object(raw) || !keys(raw, ["version", "kind", "projectId", "requestId", "commandType", "commandHash", "createdAt", "target"]) || raw.version !== 1 || raw.kind !== "web-command-accepted" || raw.projectId !== projectId || raw.requestId !== requestId || !JOB_UUID.test(requestId) || raw.commandType !== "memory-review" || !digest(raw.commandHash) || !stamp(raw.createdAt) || !object(raw.target))
        throw new JobError(409, "command-accepted-invalid");
    const t = raw.target;
    if (!keys(t, ["kind", "id", "revision", "recordHash"]) || !["knowledge", "experience"].includes(String(t.kind)) || typeof t.id !== "string" || !/^[a-f0-9]{24}$/.test(t.id) || !Number.isSafeInteger(t.revision) || Number(t.revision) < 1 || !digest(t.recordHash))
        throw new JobError(409, "command-target-invalid");
    return raw as unknown as WebCommandAccepted;
}
/** previousHash 绑定上一阶段原字节，禁止把不同命令的阶段记录拼接成成功。 */
export function parseCommandRunning(raw: unknown, id: string, previousHash: string): WebCommandRunning {
    if (!object(raw) || !keys(raw, ["version", "kind", "requestId", "previousHash", "startedAt"]) || raw.version !== 1 || raw.kind !== "web-command-running" || raw.requestId !== id || raw.previousHash !== previousHash || !digest(previousHash) || !stamp(raw.startedAt))
        throw new JobError(409, "command-running-invalid");
    return raw as unknown as WebCommandRunning;
}
/** completed 只能指向该目标的下一修订；原生正文匹配仍由只读查询/保护闭包核验。 */
export function parseCommandResult(raw: unknown, accepted: WebCommandAccepted, previousHash: string): WebCommandResult {
    if(accepted.version===2)return parseMaintenanceResult(raw,accepted,previousHash);
    if (!object(raw) || !keys(raw, ["version", "kind", "requestId", "previousHash", "finishedAt", "status", "output", "code"]) || raw.version !== 1 || raw.kind !== "web-command-result" || raw.requestId !== accepted.requestId || raw.previousHash !== previousHash || !stamp(raw.finishedAt) || !["completed", "rejected", "outcome-unknown"].includes(String(raw.status)))
        throw new JobError(409, "command-result-invalid");
    if (raw.status === "completed") {
        const o = raw.output;
        if (!object(o) || !keys(o, ["kind", "id", "revision", "recordHash", "projection"]) || o.kind !== accepted.target.kind || o.id !== accepted.target.id || o.revision !== accepted.target.revision + 1 || !digest(o.recordHash) || !["complete", "pending"].includes(String(o.projection)) || raw.code !== (o.projection === "complete" ? "review-completed" : "review-projection-pending"))
            throw new JobError(409, "command-output-invalid");
    }
    else if (raw.output !== null || raw.code !== (raw.status === "rejected" ? "review-not-committed" : "review-outcome-unknown"))
        throw new JobError(409, "command-result-state-invalid");
    return raw as unknown as WebCommandResult;
}
