/** 五种原生HTTP文本协议；普通调用与受控维护共用，解析器不执行远端工具。 */
import type { HttpAi } from "./client";
import { ModelError } from "./model-error";
/** Protocol adapters only produce bounded plain text; they never execute provider tools. */
export function protocolRequest(ai: HttpAi, prompt: string, key?: string): { route: string; headers: Record<string, string>; body: unknown } {
  const bearer: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};
  switch (ai.type) {
    case "responses": return { route: "/responses", headers: bearer,
      body: { model: ai.model, input: prompt, store: false, stream: false, ...(ai.maxTokens ? { max_output_tokens: ai.maxTokens } : {}) } };
    case "anthropic-messages": return { route: "/messages", headers: { "anthropic-version": "2023-06-01", ...(key ? { "x-api-key": key } : {}) },
      body: { model: ai.model, max_tokens: ai.maxTokens ?? 4096, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], stream: false } };
    case "gemini": return { route: `/models/${encodeURIComponent(ai.model)}:generateContent`, headers: key ? { "x-goog-api-key": key } : {},
      body: { contents: [{ role: "user", parts: [{ text: prompt }] }], ...(ai.maxTokens ? { generationConfig: { maxOutputTokens: ai.maxTokens } } : {}) } };
    case "ollama": return { route: "/api/chat", headers: bearer,
      body: { model: ai.model, messages: [{ role: "user", content: prompt }], stream: false, ...(ai.maxTokens ? { options: { num_predict: ai.maxTokens } } : {}) } };
    default: return { route: "/chat/completions", headers: bearer,
      body: { model: ai.model, messages: [{ role: "user", content: prompt }], stream: false, ...(ai.maxTokens ? { max_tokens: ai.maxTokens } : {}) } };
  }
}

export function responseText(ai: HttpAi, value: unknown): string {
  const d = value as Record<string, any> | null; // Runtime protocol validation below; never trust provider JSON.
  let text: unknown;
  if (ai.type === "chat-completions") {
    const c = Array.isArray(d?.choices) ? d.choices[0] : undefined;
    if (c?.finish_reason === "stop" && !c.message?.refusal && !c.message?.tool_calls?.length) text = c.message?.content;
  } else if (ai.type === "responses") {
    if (d?.status === "completed" && Array.isArray(d.output) && d.output.length && d.output.every((v: any) =>
      v?.type === "reasoning" || (v?.type === "message" && v.status === "completed" && v.role === "assistant" &&
        Array.isArray(v.content) && v.content.length && v.content.every((p: any) => p?.type === "output_text" && typeof p.text === "string")))) {
      text = d.output.filter((v: any) => v.type === "message").flatMap((v: any) => v.content.map((p: any) => p.text)).join("\n");
    }
  } else if (ai.type === "anthropic-messages") {
    if (["end_turn", "stop_sequence"].includes(d?.stop_reason) && Array.isArray(d?.content) && d.content.every((p: any) => p?.type === "text" && typeof p.text === "string")) {
      text = d!.content.map((p: any) => p.text).join("\n");
    }
  } else if (ai.type === "gemini") {
    const c = Array.isArray(d?.candidates) ? d.candidates[0] : undefined;
    const parts = c?.content?.parts;
    if (!d?.promptFeedback?.blockReason && c?.finishReason === "STOP" && Array.isArray(parts) &&
      parts.every((p: any) => typeof p?.text === "string" && !p.functionCall)) {
      text = parts.filter((p: any) => !p.thought).map((p: any) => p.text).join("\n");
    }
  } else if (d?.done === true && d.done_reason === "stop" && !d.message?.tool_calls?.length) text = d.message?.content;
  if (typeof text !== "string" || !text.trim()) throw new ModelError("模型 API 未返回完整文本（可能被截断、拒绝或返回工具调用）");
  return text;
}
