/**
 * 原生HTTP客户端的内部单请求执行控制。普通createModel不传control时继续走既有重试行为。
 * Java对照：固定协议适配器 + Interceptor；在网络副作用之前持久attempt，回调不暴露认证头。
 */
import { createHash } from "node:crypto";
import { withHttpClient } from "./http";
import { protocolRequest, responseText } from "./model-protocol";
import { ModelError } from "./model-error";
import { taskSignal } from "../cancellation";
import type { HttpAi } from "./client";
export interface ModelUsage {
    state: "provided" | "missing" | "invalid";
    inputTokens: number | null;
    outputTokens: number | null;
    totalTokens: number | null;
    cachedInputTokens: number | null;
    cacheCreationInputTokens: number | null;
}
export interface ModelAttempt {
    protocol: HttpAi["type"]; model: string; route: string; body: string;
    bodyHash: string; bodyBytes: number; inputBytes: number; promptHash: string;
}
export interface ModelReceipt {
    status: "completed" | "failed";
    httpStatus: number | null;
    error: "auth" | "http" | "protocol" | "response-budget" | "output-budget" | "cancelled" | "timeout" | "network" | null;
    responseBytes: number;
    responseHash: string | null;
    outputBytes: number;
    outputHash: string | null;
    usage: ModelUsage;
}
export interface ModelExecutionControl {
    signal?: AbortSignal;
    maxResponseBytes: number;
    maxOutputTextBytes: number;
    /** 必须等待durable attempt完成才允许发送；抛错时HTTP调用数为0。 */
    beforeRequest: (attempt: Readonly<ModelAttempt>) => Promise<void>;
    onReceipt: (receipt: Readonly<ModelReceipt>) => void | Promise<void>;
}
export const modelHash = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
/** 不读取环境变量；返回真实序列化正文，供plan和发送前预算共用。 */
export function modelAttempt(ai: HttpAi, prompt: string): ModelAttempt {
    const protocol = protocolRequest(ai, prompt), body = JSON.stringify(protocol.body);
    return { protocol: ai.type, model: ai.model, route: protocol.route, body, bodyHash: modelHash(body), bodyBytes: Buffer.byteLength(body), inputBytes: Buffer.byteLength(prompt), promptHash: modelHash(prompt) };
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const unknownModelUsage = (state: "missing" | "invalid" = "missing"): ModelUsage => ({ state, inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null, cacheCreationInputTokens: null });
/** 只记录供应商实际合法数值；缺字段保持null，不从字节估算、不把缓存token额外重复计费。 */
export function parseModelUsage(type: HttpAi["type"], raw: unknown): ModelUsage {
    if (!object(raw)) return unknownModelUsage();
    const value = type === "gemini" ? raw.usageMetadata : type === "ollama" ? raw : raw.usage;
    if (value === undefined) return unknownModelUsage();
    if (!object(value)) return unknownModelUsage("invalid");
    const tuple = type === "chat-completions" ? [value.prompt_tokens, value.completion_tokens, value.total_tokens, object(value.prompt_tokens_details) ? value.prompt_tokens_details.cached_tokens : undefined]
        : type === "responses" ? [value.input_tokens, value.output_tokens, value.total_tokens, object(value.input_tokens_details) ? value.input_tokens_details.cached_tokens : undefined]
        : type === "anthropic-messages" ? [value.input_tokens, value.output_tokens, undefined, value.cache_read_input_tokens]
        : type === "gemini" ? [value.promptTokenCount, value.candidatesTokenCount, value.totalTokenCount, value.cachedContentTokenCount]
        : [value.prompt_eval_count, value.eval_count, undefined, undefined];
    tuple.push(type === "anthropic-messages" ? value.cache_creation_input_tokens : undefined);
    if (tuple.every(v => v === undefined)) return unknownModelUsage();
    if (tuple.some(v => v !== undefined && (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0))) return unknownModelUsage("invalid");
    const [inputTokens, outputTokens, totalTokens, cachedInputTokens, cacheCreationInputTokens] = tuple.map(v => v === undefined ? null : v as number);
    if (totalTokens !== null && inputTokens !== null && totalTokens! < inputTokens! || totalTokens !== null && outputTokens !== null && totalTokens! < outputTokens!) return unknownModelUsage("invalid");
    if (totalTokens != null && inputTokens != null && outputTokens != null && totalTokens < inputTokens + outputTokens || type !== "anthropic-messages" && cachedInputTokens != null && inputTokens != null && cachedInputTokens > inputTokens) return unknownModelUsage("invalid");
    return { state: "provided", inputTokens: inputTokens!, outputTokens: outputTokens!, totalTokens: totalTokens!, cachedInputTokens: cachedInputTokens!, cacheCreationInputTokens: cacheCreationInputTokens! };
}
/** 单次发送，无provider切换或重试。receipt失败也必须传播，不能把缺日志解释成成功。 */
export async function requestControlledText(ai: HttpAi, prompt: string, control: ModelExecutionControl): Promise<string> {
    if (ai.maxRetries) throw new ModelError("受控生成禁止自动重试");
    for (const limit of [control.maxResponseBytes, control.maxOutputTextBytes]) if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4000000) throw new ModelError("受控模型响应预算无效");
    const signals = [taskSignal(), control.signal].filter((s): s is AbortSignal => !!s), signal = signals.length ? AbortSignal.any(signals) : undefined;
    signal?.throwIfAborted();
    const key = ai.apiKeyEnv ? process.env[ai.apiKeyEnv] : undefined;
    if (ai.apiKeyEnv && !key?.trim()) throw new ModelError("模型密钥环境变量未设置或为空");
    return withHttpClient(ai, async send => {
        const attempt = modelAttempt(ai, prompt);
        await control.beforeRequest(Object.freeze(attempt));
        const controller = new AbortController(), cancel = () => controller.abort();
        signal?.addEventListener("abort", cancel, { once: true }); if (signal?.aborted) cancel();
        const timer = setTimeout(cancel, ai.timeoutMs);
        const receipt: ModelReceipt = { status: "failed", httpStatus: null, error: "network", responseBytes: 0, responseHash: null, outputBytes: 0, outputHash: null, usage: unknownModelUsage() };
        let output: string | undefined;
        try {
            const protocol = protocolRequest(ai, prompt, key);
            const response = await send(ai.baseUrl + protocol.route, { method: "POST", redirect: "error", signal: controller.signal, headers: { "Content-Type": "application/json", ...protocol.headers }, body: attempt.body });
            receipt.httpStatus = response.status;
            if (!response.ok) { receipt.error = [401, 403].includes(response.status) ? "auth" : "http"; await response.body?.cancel(); throw new ModelError("受控模型HTTP失败"); }
            if (!response.body) { receipt.error = "protocol"; throw new ModelError("受控模型响应为空"); }
            const reader = response.body.getReader(), chunks: Uint8Array[] = [];
            try {
                for (;;) {
                    const item = await reader.read(); if (item.done) break;
                    receipt.responseBytes += item.value.length;
                    if (receipt.responseBytes > control.maxResponseBytes) { receipt.error = "response-budget"; await reader.cancel(); throw new ModelError("受控响应超限"); }
                    chunks.push(item.value);
                }
            } finally { reader.releaseLock(); }
            const bytes = Buffer.concat(chunks); receipt.responseHash = modelHash(bytes); receipt.error = "protocol";
            const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
            // 老式function_call和Gemini可执行片段也属于工具输出；仅受控维护收紧，普通客户端契约保持。
            if (object(raw) && ai.type === "chat-completions" && Array.isArray(raw.choices) && raw.choices.some(c => object(c) && object(c.message) && c.message.function_call)) throw new ModelError("受控生成拒绝工具调用");
            if (object(raw) && ai.type === "gemini" && Array.isArray(raw.candidates) && raw.candidates.some(c => object(c) && object(c.content) && Array.isArray(c.content.parts) && c.content.parts.some(p => object(p) && (p.executableCode || p.codeExecutionResult)))) throw new ModelError("受控生成拒绝执行片段");
            receipt.usage = parseModelUsage(ai.type, raw); output = responseText(ai, raw);
            receipt.outputBytes = Buffer.byteLength(output); receipt.outputHash = modelHash(output);
            if (receipt.outputBytes > control.maxOutputTextBytes) { receipt.error = "output-budget"; throw new ModelError("受控文本超限"); }
            if (controller.signal.aborted) throw new ModelError("受控请求已中断");
            receipt.status = "completed"; receipt.error = null;
        } catch {
            if (signal?.aborted) receipt.error = "cancelled";
            else if (controller.signal.aborted) receipt.error = "timeout";
        } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
        await control.onReceipt(Object.freeze(receipt));
        if (receipt.status !== "completed" || output === undefined) throw new ModelError(`受控模型请求失败:${receipt.error}`);
        return output;
    });
}
