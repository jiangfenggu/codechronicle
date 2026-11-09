import { withHttpClient } from "../../ai/http";
import type { KnowledgeServiceConfig } from "./types";

export class KnowledgeServiceError extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

/** Only read-only, asset-scoped routes are accepted by this transport. */
const READ_ROUTES = new Set(["/tools/list", "/tools/call", "/wiki/search", "/wiki/page/read"]);
const READ_TOOLS = new Set(["get_info", "search", "explore"]);

export async function knowledgeRequest(config: KnowledgeServiceConfig, route: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  if (!config.enabled || !config.baseUrl || !config.namespace || !READ_ROUTES.has(route) ||
    route === "/tools/call" && !READ_TOOLS.has(body.tool_name as string)) throw new KnowledgeServiceError("forbidden", "外部知识服务只允许显式启用的只读请求");
  const asset = config.assets.find((entry) => entry.id === (body.knowledge_id ?? body.wiki_id));
  const capability = route === "/wiki/page/read" ? "read" : route === "/wiki/search" || body.tool_name === "search" ? "search" : body.tool_name === "explore" ? "relations" : undefined;
  if (!asset || route.startsWith("/wiki/") && asset.kind !== "wiki" || capability && !asset.capabilities.includes(capability)) {
    throw new KnowledgeServiceError("forbidden", "外部请求的资产或能力不在显式配置的白名单中");
  }
  const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  if (config.apiKeyEnv && !key?.trim()) throw new KnowledgeServiceError("credentials", "外部服务凭证环境变量未设置或为空");
  try {
    return await withHttpClient(config, async (send) => {
      const response = await send(config.baseUrl! + route, { method: "POST", redirect: "error", signal: AbortSignal.timeout(config.timeoutMs),
        headers: { "content-type": "application/json", "x-tdai-service-id": config.namespace!, ...(key ? { Authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body) });
      if (!response.ok) { await response.body?.cancel(); throw new KnowledgeServiceError("http", `外部知识服务返回HTTP ${response.status}`); }
      const reader = response.body?.getReader();
      if (!reader) throw new KnowledgeServiceError("protocol", "外部知识服务响应为空");
      const chunks: Uint8Array[] = []; let bytes = 0;
      try {
        for (;;) {
          const item = await reader.read(); if (item.done) break;
          bytes += item.value.byteLength;
          if (bytes > config.maxResponseBytes) { await reader.cancel(); throw new KnowledgeServiceError("response-limit", "外部知识服务响应超过字节预算"); }
          chunks.push(item.value);
        }
      } finally { reader.releaseLock(); }
      let envelope: unknown;
      try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { throw new KnowledgeServiceError("protocol", "外部知识服务响应不是有效UTF-8 JSON"); }
      if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) throw new KnowledgeServiceError("protocol", "外部知识服务响应格式无效");
      const value = envelope as Record<string, unknown>;
      if (value.code !== 0 || !value.data || typeof value.data !== "object" || Array.isArray(value.data)) throw new KnowledgeServiceError("protocol", "外部知识服务返回错误或不支持的响应");
      return value.data as Record<string, unknown>;
    });
  } catch (e) {
    if (e instanceof KnowledgeServiceError) throw e;
    throw new KnowledgeServiceError("transport", "外部知识服务连接失败、超时或请求已取消");
  }
}

/** Prevent service echoes of authentication data from entering prompts or source snapshots. */
export function sourceText(text: string, config: KnowledgeServiceConfig): string {
  let safe = text;
  for (const name of [config.apiKeyEnv, config.proxyEnv]) {
    const value = name ? process.env[name] : undefined;
    if (value) safe = safe.split(value).join("[REDACTED]");
  }
  return safe.replace(/\bBearer\s+[^\s"'<>]+/gi, "Bearer [REDACTED]")
    .replace(/(https?:\/\/)[^/\s@]+@/gi, "$1[REDACTED]@");
}
