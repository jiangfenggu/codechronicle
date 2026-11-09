import { relativePath } from "../paths";
import { knowledgeRequest, KnowledgeServiceError, sourceText } from "./http";
import type { KnowledgeAssetConfig, KnowledgeCapability, KnowledgeDocument, KnowledgeProvider, KnowledgeSearch, KnowledgeServiceConfig, KnowledgeStatus } from "./types";

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
function scalar(value: unknown): string | undefined {
  if (typeof value === "string" && value.length <= 200 && !/[\x00-\x1f]/.test(value)) return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return undefined;
}
function pageLocation(raw: unknown, config: KnowledgeServiceConfig): string {
  // Tencent on Windows can return native separators for nested Wiki pages.
  // Canonicalize separators before applying the same traversal/absolute-path checks.
  try {
    if (typeof raw !== "string" || raw.length > 500 || sourceText(raw, config) !== raw) throw new Error("unsafe");
    return relativePath(raw.replace(/\\/g, "/"));
  }
  catch { throw new KnowledgeServiceError("mapping", "外部页面返回了不安全的相对来源路径"); }
}

/** Vendor fields remain inside this HTTP mapping; native IDs and storage are independent. */
export class TencentKnowledgeProvider implements KnowledgeProvider {
  constructor(private readonly config: KnowledgeServiceConfig) {}

  private call(asset: KnowledgeAssetConfig, tool: string, params: Record<string, unknown> = {}) {
    return knowledgeRequest(this.config, "/tools/call", { knowledge_id: asset.id, tool_name: tool, params });
  }

  async status(asset: KnowledgeAssetConfig): Promise<KnowledgeStatus> {
    const list = await knowledgeRequest(this.config, "/tools/list", { knowledge_id: asset.id });
    if (list.knowledge_id !== asset.id || list.type !== (asset.kind === "wiki" ? "wiki" : "code-graph") || !Array.isArray(list.tools) || list.tools.length > 40) {
      throw new KnowledgeServiceError("mapping", "外部服务资产类型或来源ID不匹配");
    }
    const names = new Set(list.tools.filter(object).map((tool) => tool.name));
    const capabilities: KnowledgeCapability[] = [];
    if (names.has("search")) capabilities.push("search");
    if (asset.kind === "wiki" && names.has("read_page")) capabilities.push("read");
    if (asset.kind === "code" && names.has("explore")) capabilities.push("relations");
    const info = await this.call(asset, "get_info");
    if (info[asset.kind === "wiki" ? "wiki_id" : "code_graph_id"] !== asset.id) throw new KnowledgeServiceError("mapping", "外部来源元数据与允许的资产不符");
    const rawVersion = scalar(info.version);
    const version = rawVersion === undefined ? undefined : sourceText(rawVersion, this.config);
    const commit = typeof info.commit_hash === "string" && /^[a-f0-9]{12,64}$/.test(info.commit_hash) ? info.commit_hash : undefined;
    return { ready: list.status === "ready" && info.status === "ready", capabilities,
      ...(version === undefined ? {} : { version }), ...(commit === undefined ? {} : { commit }) };
  }

  async search(asset: KnowledgeAssetConfig, query: string): Promise<KnowledgeSearch> {
    if (asset.kind === "code") return { hits: [], text: this.text(await this.call(asset, "search", { query, limit: this.config.maxResults })) };
    const data = await knowledgeRequest(this.config, "/wiki/search", { wiki_id: asset.id, query, limit: this.config.maxResults, ...this.config.wikiSearch });
    if (!Array.isArray(data.results) || data.results.length > 1000) throw new KnowledgeServiceError("protocol", "外部Wiki检索结果格式无效");
    const hits = data.results.slice(0, this.config.maxResults).map((hit) => {
      if (!object(hit) || typeof hit.title !== "string" || typeof hit.snippet !== "string") throw new KnowledgeServiceError("protocol", "外部Wiki检索条目格式无效");
      return { location: pageLocation(hit.path, this.config), title: sourceText(hit.title, this.config).slice(0, 200), snippet: sourceText(hit.snippet, this.config).slice(0, 1000),
        ...(typeof hit.score === "number" && Number.isFinite(hit.score) ? { score: hit.score } : {}) };
    });
    return { hits };
  }

  async read(asset: KnowledgeAssetConfig, locations: string[]): Promise<KnowledgeDocument[]> {
    if (asset.kind !== "wiki" || !locations.length || locations.length > this.config.maxResults) throw new KnowledgeServiceError("forbidden", "外部只读内容接口仅允许受限Wiki页面");
    const data = await knowledgeRequest(this.config, "/wiki/page/read", { wiki_id: asset.id, refs: locations.map((location) => pageLocation(location, this.config)) });
    if (!Array.isArray(data.items) || data.items.length !== locations.length) throw new KnowledgeServiceError("protocol", "外部Wiki读取缺少请求的页面");
    const seen = new Set<string>();
    return data.items.map((item) => {
      if (!object(item) || typeof item.content !== "string" || item.error) throw new KnowledgeServiceError("protocol", "外部Wiki页面读取失败或缺少内容");
      const location = pageLocation(item.ref, this.config);
      if (!locations.includes(location) || seen.has(location)) throw new KnowledgeServiceError("mapping", "外部服务返回了未请求或重复的页面来源");
      seen.add(location); return { location, text: sourceText(item.content, this.config) };
    });
  }

  async relations(asset: KnowledgeAssetConfig, query: string): Promise<string> {
    if (asset.kind !== "code") throw new KnowledgeServiceError("forbidden", "外部关系接口仅用于代码资产");
    return this.text(await this.call(asset, "explore", { query, maxFiles: this.config.maxResults }));
  }

  private text(data: Record<string, unknown>): string {
    if (data.isError !== false || typeof data.text !== "string") throw new KnowledgeServiceError("protocol", "外部代码图查询失败或响应格式无效");
    return sourceText(data.text, this.config);
  }
}
