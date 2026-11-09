import { parseHttpNetwork } from "../../ai/http";
import { relativePath } from "../paths";
import { KNOWLEDGE_CAPABILITIES, KNOWLEDGE_TASKS, type KnowledgeAssetConfig, type KnowledgeCapability,
  type KnowledgeRequirement, type KnowledgeServiceConfig, type KnowledgeTask } from "./types";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("外部知识服务配置必须为对象");
  return value as Record<string, unknown>;
}
function fields(value: Record<string, unknown>, allowed: string[]): void {
  if (Object.keys(value).some((key) => !allowed.includes(key))) throw new Error("外部知识服务含不支持的配置字段；密钥和认证头不能写入配置");
}
function identifier(value: unknown): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new Error("外部服务、路由域和资产ID必须为受限的标识符");
  return value;
}
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error("外部服务数值配置超出允许范围");
  return value;
}
function score(value: unknown, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > max) throw new Error("外部检索策略数值超出允许范围");
  return value;
}

function asset(raw: unknown): KnowledgeAssetConfig {
  const o = object(raw); fields(o, ["id", "kind", "repositories", "pathPrefix", "capabilities", "tasks"]);
  if (!["wiki", "code"].includes(o.kind as string) || !Array.isArray(o.repositories) || !o.repositories.length || o.repositories.length > 32 ||
    o.repositories.some((v) => typeof v !== "string" || v.includes("/") || relativePath(v) !== v) ||
    new Set(o.repositories).size !== o.repositories.length || o.kind === "code" && o.repositories.length !== 1) throw new Error("外部资产需要类型和仓库白名单；代码资产只能映射一个仓库");
  const capabilities = o.capabilities ?? (o.kind === "wiki" ? ["search", "read"] : ["search", "relations"]);
  if (!Array.isArray(capabilities) || !capabilities.length || new Set(capabilities).size !== capabilities.length ||
    capabilities.some((v) => !KNOWLEDGE_CAPABILITIES.includes(v) || o.kind === "wiki" && v === "relations" || o.kind === "code" && v === "read") ||
    capabilities.includes("read") && !capabilities.includes("search")) throw new Error("外部资产能力白名单无效；Wiki读取需要检索能力，代码内容只从原生仓库读取");
  const tasks: Partial<Record<KnowledgeTask, KnowledgeRequirement>> = {};
  const values = o.tasks === undefined ? { ask: "optional", explain: "optional", audit: "optional", develop: "optional" } : object(o.tasks);
  for (const [task, policy] of Object.entries(values)) {
    if (!KNOWLEDGE_TASKS.includes(task as KnowledgeTask) || !["optional", "required", "disabled"].includes(policy as string)) throw new Error("外部服务任务策略必须为optional、required或disabled");
    tasks[task as KnowledgeTask] = policy as KnowledgeRequirement;
  }
  const pathPrefix = o.pathPrefix === undefined ? undefined : relativePath(typeof o.pathPrefix === "string" ? o.pathPrefix : "");
  if (pathPrefix !== undefined && o.kind !== "code") throw new Error("pathPrefix只用于代码资产的相对路径映射");
  return { id: identifier(o.id), kind: o.kind as "wiki" | "code", repositories: o.repositories as string[],
    capabilities: capabilities as KnowledgeCapability[], tasks, ...(pathPrefix === undefined ? {} : { pathPrefix }) };
}

/** Pure parsing: disabled entries never resolve credentials, construct clients or probe assets. */
export function parseKnowledgeServices(raw: unknown): KnowledgeServiceConfig[] {
  if (!Array.isArray(raw) || raw.length > 8) throw new Error("knowledgeServices必须为最多8个外部知识服务的数组");
  const seen = new Set<string>();
  return raw.map((value) => {
    const o = object(value);
    fields(o, ["id", "type", "enabled", "baseUrl", "namespace", "apiKeyEnv", "assets", "timeoutMs", "maxResults", "maxContextChars", "maxQueryChars", "maxResponseBytes", "wikiSearch", "proxyEnv", "noProxyEnv"]);
    const id = identifier(o.id);
    if (seen.has(id)) throw new Error("外部知识服务ID重复"); seen.add(id);
    if (o.type !== "tencentdb-agent-memory" || o.enabled !== undefined && typeof o.enabled !== "boolean") throw new Error("外部知识服务类型或enabled字段无效");
    let baseUrl: string | undefined;
    if (o.baseUrl !== undefined) {
      let url: URL;
      try { url = new URL(typeof o.baseUrl === "string" ? o.baseUrl : ""); } catch { throw new Error("外部服务baseUrl不是有效URL"); }
      if (url.username || url.password || url.search || url.hash) throw new Error("外部服务地址不能携带认证信息、查询参数或片段");
      if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
        throw new Error("远程知识服务需要HTTPS；仅回环地址允许HTTP");
      }
      baseUrl = url.href.replace(/\/$/, "");
    }
    if (o.apiKeyEnv !== undefined && (typeof o.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.apiKeyEnv))) throw new Error("外部服务apiKeyEnv必须是环境变量名");
    const namespace = o.namespace === undefined ? undefined : identifier(o.namespace);
    const entries = o.assets ?? [];
    if (!Array.isArray(entries) || entries.length > 8) throw new Error("每个知识服务最多配置8个资产");
    const assets = entries.map(asset);
    if (new Set(assets.map((a) => a.id)).size !== assets.length) throw new Error("外部资产ID重复");
    if (o.enabled === true && (!baseUrl || !namespace || !assets.length)) throw new Error("启用外部知识服务需要baseUrl、namespace和资产白名单");
    const wiki = o.wikiSearch === undefined ? {} : object(o.wikiSearch); fields(wiki, ["hop", "decay", "minScore"]);
    return { id, type: "tencentdb-agent-memory", enabled: o.enabled === true, assets,
      ...(baseUrl === undefined ? {} : { baseUrl }), ...(namespace === undefined ? {} : { namespace }),
      ...(o.apiKeyEnv === undefined ? {} : { apiKeyEnv: o.apiKeyEnv as string }), ...parseHttpNetwork(o),
      timeoutMs: integer(o.timeoutMs, 5000, 100, 60000), maxResults: integer(o.maxResults, 5, 1, 20),
      maxContextChars: integer(o.maxContextChars, 4000, 100, 50000), maxQueryChars: integer(o.maxQueryChars, 2000, 100, 4000),
      maxResponseBytes: integer(o.maxResponseBytes, 1000000, 1024, 4000000),
      wikiSearch: { hop: integer(wiki.hop, 0, 0, 5), decay: score(wiki.decay, 0.5, 1), minScore: score(wiki.minScore, 0, 1000000) } };
  });
}
