/**
 * 同源有界 HTTP 客户端。cookie 由浏览器管理；token/CSRF 不写 localStorage、URL、日志或下载。
 * Java 对照：这是网关适配层，ApiError 携带稳定状态码，不显示服务端任意异常正文。
 */
import type { Envelope } from "./types";
export class ApiError extends Error {
    constructor(readonly status: number, readonly code: string) { super(message(status, code)); }
}
function message(status: number, code: string): string {
    if (code.startsWith("storage-") && status === 409) return "维护计划、审核或执行记录不完整或已变化。请先核对原生维护记录，再重新加载。";
    if(code==="web-generation-disabled")return "本机尚未开放维护生成的网络执行权限。可以保存计划并核对内容。";
    if(code==="generation-job-format-registration-busy")return "当前有任务正在使用原生材料，请待其结束后再首次受理维护生成任务。";
    if(code==="generation-job-input-invalid"||code==="generation-job-binding-conflict")return "任务输入或原生计划关联不匹配，请核对完整计划与原任务。";
    if(code==="candidate-action-disabled")return "当前服务未开放这项候选检查或导入权限。";
    if(code==="candidate-command-input-invalid")return "候选命令字段不完整或含不支持的内容。";
    if(code==="candidate-command-conflict")return "同一候选命令ID已绑定其他输入，请先查询原命令。";
    if(code==="candidate-review-not-current"||code==="candidate-import-preview-changed")return "所见候选、检查或导入状态已变化，请刷新完整材料后核对。";
    if(code==="term-action-disabled")return "当前服务未开放术语人审，请核对allowReview与memoryEvolution配置。";
    if(code==="term-command-conflict")return "同一术语命令ID已绑定其他内容，请先查询旧命令。";
    if(code==="term-command-input-invalid")return "术语输入不完整或含不支持字段，请核对完整候选与修订。";
    if(code==="evolution-action-disabled")return "当前服务未开启演进治理或原生维护，请核对本机配置。";
    if(code==="evolution-plan-changed"||code==="evolution-suggestion-changed")return "所见建议或计划已变化，请重新核对完整来源与计划。";
    if(code==="evolution-use-original-operation")return "该建议已有转换，请保留原生操作 ID 进行查询或显式恢复。";
    if(code==="evolution-review-not-current")return "建议已决定、资料过期或来源被裁剪；请先查询原生记录。";
    if(code==="web-review-disabled")return "当前服务未开放人工审核，需本机 allowReview 配置。";
    if(code==="command-request-conflict")return "该命令 ID 已绑定另一份审核内容，请查询原命令。";
    if(code==="memory-review-input-invalid")return "审核字段或草稿不完整，请核对输入。";
    if(code==="web-tasks-disabled")return "此服务未开放页面任务，请核对本机 allowTasks 配置。";
    if(code==="job-action-disabled")return "该任务不在当前服务器动作白名单中。";
    if(code==="submission-request-conflict")return "此请求 ID 已绑定其他任务内容。请核对原受理记录。";
    if(code==="web-job-input-invalid")return "任务字段不完整或不受支持，请核对问题、范围和声明。";
    if (code === "web-login-invalid")
        return "令牌不正确，请核对本机服务使用的令牌。";
    if (status === 401)
        return "会话已失效，请重新登录。";
    if (status === 409)
        return "资料已变化或尚未准备好。请核对原生索引，再重新加载第一页。";
    if (status === 429)
        return "当前请求或会话已达到上限，请稍后再试。";
    if (status === 413)
        return "当前结果超过读取或显示预算，请缩小范围或页大小。";
    if (status === 403)
        return "请求来源或会话校验不符，请使用服务配置中的本机地址。";
    if (status === 503)
        return "服务暂时不可用，请检查本机服务后重试。";
    if (code === "network")
        return "连接失败。已显示的结果保留为旧快照，请检查本机服务。";
    return "无法读取此项资料，请检查选择的范围和标识。";
}
/**
 * 限制响应流实际字节，取消时中止 fetch；路径由应用常量构造，绝不接受目标 URL。
 * @param route 固定资源和经过 URLSearchParams 编码的筛选条件。
 * @param options 会话命令、内存 CSRF 及取消信号；GET 不发送正文。
 * @returns 未获得额外资格的 JSON 数据；调用方仍检查所需 DTO 字段。
 * @throws 状态错误、网络中断、字节超限或 JSON 无效时拒绝，不自动重试。
 */
export async function request<T>(route: string, options: {
    method?: "POST" | "DELETE";
    body?: unknown;
    csrf?: string;
    signal?: AbortSignal;
    notifyUnauthorized?: boolean;
} = {}): Promise<T> {
    let response: Response;
    try {
        response = await fetch(`/ui-api/v1/${route}`, { method: options.method ?? "GET", credentials: "same-origin", cache: "no-store", redirect: "error", signal: options.signal,
            headers: { ...(options.body === undefined ? {} : { "Content-Type": "application/json" }), ...(options.csrf ? { "X-CSRF-Token": options.csrf } : {}) }, body: options.body === undefined ? undefined : JSON.stringify(options.body) });
    }
    catch (error) {
        if (options.signal?.aborted)
            throw error;
        throw new ApiError(0, "network");
    }
    const reader = response.body?.getReader();
    if (!reader)
        throw new ApiError(502, "body-missing");
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
        for (;;) {
            const chunk = await reader.read();
            if (chunk.done)
                break;
            length += chunk.value.length;
            if (length > 2000000)
                throw new ApiError(413, "body-budget");
            chunks.push(chunk.value);
        }
    }
    finally {
        await reader.cancel().catch(() => { });
        reader.releaseLock();
    }
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    let raw: unknown;
    try {
        raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    }
    catch {
        throw new ApiError(502, "json-invalid");
    }
    if (!response.ok) {
        if (response.status === 401 && options.notifyUnauthorized !== false && !options.signal?.aborted)
            window.dispatchEvent(new Event("gitpull-session-expired"));
        throw new ApiError(response.status, typeof record(raw).error === "string" ? String(record(raw).error) : "request-failed");
    }
    return raw as T;
}
/** UI 层只允许普通对象/数组访问；可信状态由服务器检查，浏览器不授予新资格。 */
export function record(value: unknown): Record<string, unknown> { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
export function rows(value: unknown): Record<string, unknown>[] { return Array.isArray(value) ? value.map(record) : []; }
export function text(value: unknown, fallback = "—"): string { return typeof value === "string" || typeof value === "number" ? String(value) : fallback; }
export function url(route: string, params: Record<string, string>): string { const query = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== "")); return route + (query.size ? `?${query}` : ""); }
export async function query(route: string, params: Record<string, string>, signal: AbortSignal): Promise<Envelope> {
    const value = await request<Envelope>(url(route, params), { signal });
    if (value?.version !== 1 || typeof value.snapshotId !== "string" || !value.coverage || !value.data || !["current", "stale", "not-built"].includes(value.freshness))
        throw new ApiError(502, "envelope-invalid");
    return value;
}
