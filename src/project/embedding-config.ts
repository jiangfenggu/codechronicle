import { parseAiConfig } from "../ai/client";
import type { RagConfig } from "./types";

/** Embeddings currently speak only OpenAI-compatible /embeddings. Generation
 * options and unsupported protocols must not be silently discarded. */
export function parseEmbeddingConfig(raw: unknown): NonNullable<RagConfig["embedding"]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("embedding必须为对象");
  const o = raw as Record<string, unknown>;
  const allowed = ["type", "baseUrl", "model", "apiKeyEnv", "timeoutMs", "proxyEnv", "noProxyEnv"];
  if (Object.keys(o).some((k) => !allowed.includes(k))) throw new Error("embedding包含不支持的字段；不支持生成参数或重试参数");
  if (o.type !== undefined && o.type !== "openai-compatible") throw new Error("embedding.type目前只支持openai-compatible协议");
  const parsed = parseAiConfig({ ...o, type: "chat-completions" });
  if (parsed.type !== "chat-completions") throw new Error("无效embedding配置");
  return { type: "openai-compatible", baseUrl: parsed.baseUrl, model: parsed.model, timeoutMs: parsed.timeoutMs,
    ...(parsed.apiKeyEnv ? { apiKeyEnv: parsed.apiKeyEnv } : {}),
    ...(parsed.proxyEnv ? { proxyEnv: parsed.proxyEnv } : {}), ...(parsed.noProxyEnv ? { noProxyEnv: parsed.noProxyEnv } : {}) };
}
