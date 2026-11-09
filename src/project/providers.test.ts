import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { createModel, parseAiConfig, type HttpAi } from "../ai/client";

const responses: Record<HttpAi["type"], unknown> = {
  "chat-completions": { choices: [{ finish_reason: "stop", message: { content: "ok" } }] },
  responses: { status: "completed", output: [{ type: "reasoning" }, { type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "ok" }] }] },
  "anthropic-messages": { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }] },
  gemini: { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "private-thought", thought: true }, { text: "ok" }] } }] },
  ollama: { done: true, done_reason: "stop", message: { role: "assistant", content: "ok" } },
};

async function protocolTest(type: HttpAi["type"], response: unknown, check: (url: string, headers: http.IncomingHttpHeaders, body: any) => void, reject = false) {
  let checked = false;
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; }); req.on("end", () => {
      try { check(req.url!, req.headers, JSON.parse(raw)); checked = true; res.end(JSON.stringify(response)); }
      catch { res.writeHead(500); res.end(); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = "CC_PROVIDER_TEST_KEY"; const before = process.env[env]; process.env[env] = "synthetic-key";
  try {
    const model = createModel({ type, model: "sample", baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKeyEnv: env, timeoutMs: 2000, maxTokens: 123 });
    if (reject) await assert.rejects(model("prompt"), /完整文本/);
    else assert.equal(await model("prompt"), "ok");
    assert.equal(checked, true);
  } finally {
    if (before === undefined) delete process.env[env]; else process.env[env] = before;
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("五种模型协议发送各自请求和认证，统一返回完整纯文本", async () => {
  for (const type of Object.keys(responses) as HttpAi["type"][]) {
    await protocolTest(type, responses[type], (url, headers, body) => {
      assert.equal(url.includes("synthetic-key"), false);
      assert.equal(body.tools, undefined);
      if (type === "gemini") {
        assert.equal(url, "/models/sample:generateContent"); assert.equal(headers["x-goog-api-key"], "synthetic-key");
        assert.equal(body.generationConfig.maxOutputTokens, 123); assert.equal(body.contents[0].parts[0].text, "prompt");
      } else {
        assert.equal(body.model, "sample"); assert.equal(body.stream, false);
        if (type === "responses") { assert.equal(url, "/responses"); assert.equal(body.store, false); assert.equal(body.input, "prompt"); assert.equal(body.max_output_tokens, 123); }
        else if (type === "anthropic-messages") {
          assert.equal(url, "/messages"); assert.equal(headers["x-api-key"], "synthetic-key"); assert.equal(headers["anthropic-version"], "2023-06-01"); assert.equal(headers.authorization, undefined);
          assert.equal(body.max_tokens, 123); assert.equal(body.messages[0].content[0].text, "prompt");
        } else if (type === "ollama") { assert.equal(url, "/api/chat"); assert.equal(body.options.num_predict, 123); }
        else { assert.equal(url, "/chat/completions"); assert.equal(body.max_tokens, 123); }
        if (type !== "anthropic-messages") assert.equal(headers.authorization, "Bearer synthetic-key");
      }
    });
  }
});

test("每个协议拒绝截断、工具调用、拒绝和空内容", async () => {
  const invalid: [HttpAi["type"], unknown][] = [
    ["responses", { status: "incomplete", output: [] }],
    ["responses", { status: "completed", output: [{ type: "function_call", arguments: "private" }] }],
    ["responses", { status: "completed", output: [{ type: "message", status: "completed", role: "assistant", content: [{ type: "refusal", refusal: "no" }] }] }],
    ["anthropic-messages", { stop_reason: "max_tokens", content: [{ type: "text", text: "partial" }] }],
    ["anthropic-messages", { stop_reason: "end_turn", content: [{ type: "tool_use" }] }],
    ["gemini", { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "partial" }] } }] }],
    ["gemini", { candidates: [{ finishReason: "STOP", content: { parts: [{ functionCall: {} }] } }] }],
    ["gemini", { promptFeedback: { blockReason: "SAFETY" }, candidates: [] }],
    ["ollama", { done: false, message: { content: "partial" } }],
    ["ollama", { done: true, done_reason: "length", message: { content: "partial" } }],
    ["chat-completions", { choices: [{ finish_reason: "stop", message: { content: "ok", tool_calls: [{}] } }] }],
  ];
  for (const [type, response] of invalid) await protocolTest(type, response, () => {}, true);
});

test("协议配置拒绝被静默忽略的参数", () => {
  assert.throws(() => parseAiConfig({ type: "responses", baseUrl: "https://example.invalid/v1", model: "x", temperature: 0.5 }), /不支持/);
});
