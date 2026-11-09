/** 原生HTTP控制协议验收，所有供应商响应均由本机合成服务提供，不调用真实外部模型。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import { createModel, type HttpAi } from "../ai/client";
import { modelAttempt, parseModelUsage, type ModelReceipt, type ModelExecutionControl } from "../ai/model-execution";
const protocols: HttpAi["type"][] = ["chat-completions", "responses", "anthropic-messages", "gemini", "ollama"];
function response(type: HttpAi["type"], text = "合成😀文本") {
    if (type === "chat-completions") return { choices: [{ finish_reason: "stop", message: { content: text } }], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, prompt_tokens_details: { cached_tokens: 1 } } };
    if (type === "responses") return { status: "completed", output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "output_text", text }] }], usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7, input_tokens_details: { cached_tokens: 1 } } };
    if (type === "anthropic-messages") return { stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 3, output_tokens: 4, cache_read_input_tokens: 1 } };
    if (type === "gemini") return { candidates: [{ finishReason: "STOP", content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7, cachedContentTokenCount: 1 } };
    return { done: true, done_reason: "stop", message: { content: text }, prompt_eval_count: 3, eval_count: 4 };
}
async function service(action: (url: string, requests: string[], set: (handler: (req: http.IncomingMessage, res: http.ServerResponse) => void) => void) => Promise<void>) {
    const requests: string[] = []; let handler = (_req: http.IncomingMessage, res: http.ServerResponse) => res.end(JSON.stringify(response("chat-completions")));
    const server = http.createServer((req, res) => { const chunks: Buffer[] = []; req.on("data", c => chunks.push(Buffer.from(c))); req.on("end", () => { requests.push(Buffer.concat(chunks).toString()); handler(req, res); }); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try { await action(`http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`, requests, next => { handler = next as typeof handler; }); }
    finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
const config = (baseUrl: string, type: HttpAi["type"] = "chat-completions"): HttpAi => ({ type, baseUrl, model: "synthetic", maxTokens: 20, maxRetries: 0, timeoutMs: 3000 });
for (const type of protocols) test(`生成HTTP ${type}实际多字节/转义正文、先attempt后请求、真实usage`, () => service(async (url, requests, set) => {
    const ai = config(url, type), prompt = "中文😀\n\"escaped\"\\literal", receipts: ModelReceipt[] = []; let attempted = false;
    set((_req, res) => { assert.equal(attempted, true); res.end(JSON.stringify(response(type))); });
    const actual = await createModel(ai, undefined, { maxResponseBytes: 10000, maxOutputTextBytes: 10000,
        beforeRequest: async attempt => { assert.equal(requests.length, 0); assert.deepEqual(attempt, modelAttempt(ai, prompt)); assert.equal(attempt.bodyBytes, Buffer.byteLength(attempt.body)); attempted = true; }, onReceipt: receipt => { receipts.push(receipt); } })(prompt);
    assert.equal(actual, "合成😀文本"); assert.equal(requests.length, 1); assert.equal(requests[0], modelAttempt(ai, prompt).body);
    assert.equal(receipts[0]!.usage.inputTokens, 3); assert.equal(receipts[0]!.usage.outputTokens, 4); assert.equal(receipts[0]!.status, "completed");
    assert.equal(receipts[0]!.usage.totalTokens, ["anthropic-messages", "ollama"].includes(type) ? null : 7);
}));
test("生成控制拒绝回调/缺凭证时零请求，receipt写失败不能返回成功", () => service(async (url, requests) => {
    const control: ModelExecutionControl = { maxResponseBytes: 10000, maxOutputTextBytes: 10000, beforeRequest: async () => { throw new Error("synthetic journal failure"); }, onReceipt: () => { throw new Error("should not call"); } };
    await assert.rejects(() => createModel(config(url), undefined, control)("prompt")); assert.equal(requests.length, 0);
    await assert.rejects(() => createModel({ ...config(url), apiKeyEnv: "SYNTHETIC_ABSENT_GENERATION_KEY" }, undefined, control)("prompt")); assert.equal(requests.length, 0);
    await assert.rejects(() => createModel(config(url), undefined, { ...control, beforeRequest: async () => {}, onReceipt: () => { throw new Error("receipt unavailable"); } })("prompt"), /receipt/); assert.equal(requests.length, 1);
}));
for (const status of [401, 403, 429, 500, 502, 503]) test(`生成HTTP ${status}只请求一次、错误正文不进入回执`, () => service(async (url, requests, set) => {
    set((_req, res) => { res.statusCode = status; res.end("SYNTHETIC_PRIVATE_SERVICE_BODY"); }); const receipts: ModelReceipt[] = [];
    await assert.rejects(() => createModel(config(url), undefined, { maxResponseBytes: 1000, maxOutputTextBytes: 1000, beforeRequest: async () => {}, onReceipt: r => { receipts.push(r); } })("prompt"));
    assert.equal(requests.length, 1); assert.equal(receipts[0]!.httpStatus, status); assert.equal(JSON.stringify(receipts).includes("PRIVATE"), false);
}));
test("生成非法JSON/工具/截断/拒绝、响应预算、文本预算、超时断连与取消", () => service(async (url, requests, set) => {
    const cases: { respond: (req: http.IncomingMessage, res: http.ServerResponse) => void; error: string; responseLimit?: number; outputLimit?: number; cancel?: boolean }[] = [
        { respond: (_q, r) => { r.end("invalid-json"); }, error: "protocol" },
        { respond: (_q, r) => { r.end(Buffer.from([0xc3, 0x28])); }, error: "protocol" },
        { respond: (_q, r) => { r.end(JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "partial" } }] })); }, error: "protocol" },
        { respond: (_q, r) => { r.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "x", tool_calls: [{}] } }] })); }, error: "protocol" },
        { respond: (_q, r) => { r.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "x", function_call: { name: "bad" } } }] })); }, error: "protocol" },
        { respond: (_q, r) => { r.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "x", refusal: "blocked" } }] })); }, error: "protocol" },
        { respond: (_q, r) => { r.end(JSON.stringify(response("chat-completions"))); }, responseLimit: 1, error: "response-budget" },
        { respond: (_q, r) => { r.end(JSON.stringify(response("chat-completions"))); }, outputLimit: 1, error: "output-budget" },
        { respond: q => { q.socket.destroy(); }, error: "network" }, { respond: () => {}, error: "timeout" }, { respond: () => {}, error: "cancelled", cancel: true },
    ];
    for (const c of cases) {
        const receipts: ModelReceipt[] = [], controller = new AbortController(); let timer: NodeJS.Timeout | undefined;
        set((q, r) => { c.respond(q, r); if (c.cancel) timer = setTimeout(() => controller.abort(), 20); });
        await assert.rejects(() => createModel({ ...config(url), timeoutMs: 100 }, undefined, { signal: controller.signal, maxResponseBytes: c.responseLimit ?? 10000, maxOutputTextBytes: c.outputLimit ?? 10000, beforeRequest: async () => {}, onReceipt: r => { receipts.push(r); } })("prompt"));
        if (timer) clearTimeout(timer); assert.equal(receipts[0]!.error, c.error);
    }
    assert.equal(requests.length, cases.length);
}));
test("生成usage缺失/非法保持未知，普通重试契约仍可用，控制模式拒绝重试配置", () => service(async (url, requests, set) => {
    for (const type of protocols) assert.equal(parseModelUsage(type, {}).state, "missing");
    assert.equal(parseModelUsage("chat-completions", { usage: { prompt_tokens: -1, total_tokens: 7 } }).state, "invalid");
    assert.equal(parseModelUsage("responses", { usage: { input_tokens: 4, total_tokens: 2 } }).state, "invalid");
    const cached = parseModelUsage("anthropic-messages", { usage: { input_tokens: 3, output_tokens: 2, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 } });
    assert.equal(cached.cacheCreationInputTokens, 50); assert.equal(cached.totalTokens, null); assert.equal(cached.inputTokens, 3);
    set((_q, r) => { if (requests.length === 1) { r.statusCode = 503; r.end("synthetic"); } else r.end(JSON.stringify(response("chat-completions"))); });
    assert.equal(await createModel({ ...config(url), maxRetries: 1, retryDelayMs: 100 })("prompt"), "合成😀文本"); assert.equal(requests.length, 2);
    await assert.rejects(() => createModel({ ...config(url), maxRetries: 1 }, undefined, { maxResponseBytes: 1000, maxOutputTextBytes: 1000, beforeRequest: async () => {}, onReceipt: () => {} })("prompt")); assert.equal(requests.length, 2);
}));
