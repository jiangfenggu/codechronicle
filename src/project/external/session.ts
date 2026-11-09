import * as fs from "node:fs";
import * as path from "node:path";
import { BaselineError } from "../baseline";
import { atomicWrite, hash, safeJoin } from "../paths";
import type { ProjectConfig, ProjectIndex } from "../types";
import { createKnowledgeProvider } from "./providers";
import { KnowledgeServiceError } from "./http";
import type { ExternalCodeHint, ExternalCoverage, ExternalMaterial, ExternalPage, ExternalUsedPage, KnowledgeAssetConfig,
  KnowledgeDocument, KnowledgeProvider, KnowledgeProviderFactory, KnowledgeSearch, KnowledgeServiceConfig, KnowledgeStatus, KnowledgeTask } from "./types";

interface Snapshot {
  config: KnowledgeServiceConfig;
  asset: KnowledgeAssetConfig;
  provider: KnowledgeProvider;
  query: string;
  status: KnowledgeStatus;
  search?: KnowledgeSearch;
  relations?: string;
  documents: KnowledgeDocument[];
}
export class ExternalSnapshotError extends BaselineError {}
export class ExternalCapabilityError extends Error {}
const activeConfig = (cfg: ProjectConfig) => hash(JSON.stringify({ version: 1, services: (cfg.knowledgeServices ?? []).filter((s) => s.enabled) }));
const digest = (value: unknown) => hash(JSON.stringify(value));
const escaped = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Task-local snapshot. No clients exist until a configured asset is actually queried. */
export class ExternalKnowledgeSession {
  readonly config: string;
  private readonly snapshots: Snapshot[] = [];
  private readonly coverage: ExternalCoverage[] = [];
  private readonly clients = new Map<string, KnowledgeProvider>();
  private readonly cache = new Map<string, ExternalMaterial>();
  private readonly usedPages = new Map<string, ExternalUsedPage & { text: string }>();
  private readonly usedHints = new Map<string, ExternalCodeHint>();
  private verifiedAt?: string;

  constructor(private readonly index: ProjectIndex, private readonly cfg: ProjectConfig, private readonly task: KnowledgeTask,
    private readonly factory: KnowledgeProviderFactory = createKnowledgeProvider) { this.config = activeConfig(cfg); }

  private assertConfiguration(): void {
    if (activeConfig(this.cfg) !== this.config) throw new ExternalSnapshotError("外部知识服务配置在任务期间变化，请重新运行");
  }

  async collect(query: string, repositories: Set<string>, budget: number): Promise<ExternalMaterial> {
    this.assertConfiguration();
    const cacheKey = digest([query, [...repositories].sort(), budget]);
    const cached = this.cache.get(cacheKey); if (cached) return cached;
    const material: ExternalMaterial = { pages: [], hints: [], coverage: [], budget: 0 };
    const indexed = new Set(this.index.repositories.map((r) => r.id));
    for (const config of this.cfg.knowledgeServices ?? []) {
      if (!config.enabled) continue;
      const assets = config.assets.filter((asset) => {
        const requirement = asset.tasks[this.task] ?? "disabled";
        return requirement !== "disabled" && (requirement === "required" || asset.repositories.some((repo) => !indexed.has(repo) || repositories.has(repo)));
      });
      if (!assets.length) continue;
      material.budget = Math.min(budget, material.budget + config.maxContextChars);
      for (const asset of assets) {
        const requirement = asset.tasks[this.task] ?? "disabled";
        const entry: ExternalCoverage = { service: config.id, asset: asset.id, requirement, capabilities: asset.capabilities,
          completed: [], status: "unavailable", results: 0, gaps: [], queryTruncated: query.length > config.maxQueryChars };
        this.coverage.push(entry); material.coverage.push(entry);
        if (entry.queryTruncated) entry.gaps.push("外部查询按配置的字符预算截断");
        try {
          if (asset.repositories.some((repo) => !indexed.has(repo))) throw new KnowledgeServiceError("mapping", "资产映射包含未索引仓库");
          let provider = this.clients.get(config.id);
          if (!provider) { provider = this.factory(config); this.clients.set(config.id, provider); }
          const status = await provider.status(asset);
          entry.version = status.version; entry.commit = status.commit;
          if (!status.ready) { entry.status = "not-ready"; throw new KnowledgeServiceError("ready", "外部资产未就绪，空结果不能作为已检查依据"); }
          if (asset.kind === "code" && status.commit) {
            const repo = this.index.repositories.find((r) => r.id === asset.repositories[0])!;
            if (repo.head && !repo.head.startsWith(status.commit)) throw new KnowledgeServiceError("mapping", "外部代码版本与本地完整HEAD不匹配");
          }
          const unsupported = asset.capabilities.filter((capability) => !status.capabilities.includes(capability));
          if (unsupported.length) {
            entry.status = "unsupported"; entry.gaps.push("外部资产不支持配置的部分只读能力");
            if (requirement === "required") throw new KnowledgeServiceError("capability", "必需的外部能力未被服务支持");
          }
          const snapshot: Snapshot = { config, asset, provider, status, query: query.slice(0, config.maxQueryChars), documents: [] };
          const pages: ExternalPage[] = [], hints: ExternalCodeHint[] = [];
          if (asset.capabilities.includes("search") && status.capabilities.includes("search")) {
            snapshot.search = await provider.search(asset, snapshot.query); entry.completed.push("search");
            if (asset.kind === "code") hints.push(...this.mapHints(snapshot, snapshot.search.text ?? "", "search"));
            else {
              const locations = [...new Set(snapshot.search.hits.map((hit) => hit.location))].slice(0, config.maxResults);
              entry.results = locations.length;
              if (asset.capabilities.includes("read") && status.capabilities.includes("read")) {
                // Read incrementally, stop fetching once this asset's material budget is consumed.
                let fetchedChars = 0;
                for (const location of locations) {
                  if (fetchedChars >= Math.min(config.maxContextChars, budget)) { entry.gaps.push("剩余Wiki命中未读取：外部内容预算已用尽"); break; }
                  const documents = await provider.read(asset, [location]);
                  if (documents.length !== 1 || documents[0]!.location !== location || !documents[0]!.text.trim()) throw new KnowledgeServiceError("mapping", "外部页面缺失、为空或来源不匹配");
                  const document = documents[0]!; snapshot.documents.push(document); fetchedChars += document.text.length;
                  const contentHash = hash(document.text);
                  pages.push({ reference: `S:${hash(JSON.stringify([config.id, config.namespace, asset.id, location, status.version, contentHash])).slice(0, 32)}`,
                    provider: config.type, service: config.id, namespaceHash: hash(config.namespace ?? ""), asset: asset.id,
                    kind: "wiki-page", location, retrievedAt: new Date().toISOString(), version: status.version, contentHash, text: document.text });
                }
                if (pages.length) entry.completed.push("read");
                else { entry.status = "empty"; entry.gaps.push("Wiki检索没有可读取的页面，无法完成外部内容覆盖"); }
              } else if (locations.length) entry.gaps.push("Wiki检索命中仅作为未读线索，未加入可引用材料");
              if (!locations.length) { entry.status = "empty"; entry.gaps.push("Wiki检索为空；不能据此推断没有影响或资料完整"); }
            }
          }
          if (asset.capabilities.includes("relations") && status.capabilities.includes("relations")) {
            snapshot.relations = await provider.relations(asset, snapshot.query);
            hints.push(...this.mapHints(snapshot, snapshot.relations, "relations")); entry.completed.push("relations");
          }
          if (asset.kind === "code") {
            entry.results = new Set(hints.map((hint) => hint.file)).size;
            if (!entry.results) { entry.status = "mapping-rejected"; entry.gaps.push("代码图没有映射到白名单当前源码；关系查询不能作为已读证据"); }
          }
          const after = await provider.status(asset);
          if (!after.ready || digest(after) !== digest(status)) throw new ExternalSnapshotError("外部资产在读取期间变化，请重新运行");
          if (unsupported.length === 0 && entry.status === "unavailable") entry.status = "available";
          if (requirement === "required" && (asset.capabilities.some((capability) => !entry.completed.includes(capability)) ||
            asset.kind === "code" && !hints.length)) throw new KnowledgeServiceError("coverage", "必需外部能力缺少可核验材料");
          this.snapshots.push(snapshot); material.pages.push(...pages); material.hints.push(...hints);
        } catch (e) {
          if (e instanceof ExternalSnapshotError) { entry.gaps.push(e.message); throw e; }
          const error = e instanceof KnowledgeServiceError ? e : new KnowledgeServiceError("failure", "外部只读查询失败");
          if (error.code === "mapping") entry.status = "mapping-rejected";
          entry.gaps.push(error.message);
          if (requirement === "required") throw new ExternalCapabilityError(`必需外部知识能力不可用：${config.id}/${asset.id}；${error.message}`);
        }
      }
    }
    this.cache.set(cacheKey, material); return material;
  }

  private mapHints(snapshot: Snapshot, text: string, operation: "search" | "relations"): ExternalCodeHint[] {
    const { config, asset, status } = snapshot;
    const normalized = text.replace(/\\/g, "/"); const hints: ExternalCodeHint[] = [];
    for (const file of this.index.files) {
      if (file.repo !== asset.repositories[0]) continue;
      const location = asset.pathPrefix ? `${asset.pathPrefix}/${file.path}` : file.path;
      // Require a complete relative location token; suffix matches and traversal never widen scope.
      const token = new RegExp(`(?:^|[\\s\x60\"'([{=])${escaped(location)}(?=$|[\\s\x60\"')\\]}:,])`, "m");
      if (!token.test(normalized)) continue;
      try {
        const repo = this.index.repositories.find((r) => r.id === file.repo)!;
        const target = safeJoin(repo.root, file.path);
        if (fs.statSync(target).size > this.cfg.maxFileBytes || hash(fs.readFileSync(target)) !== file.hash ||
          file.mode !== undefined && (fs.statSync(target).mode & 0o777) !== file.mode) throw new Error("stale");
      } catch { throw new ExternalSnapshotError("外部代码线索对应的本地源码已变化或无法读取，请重新索引"); }
      hints.push({ service: config.id, asset: asset.id, file: file.id, hash: file.hash, operation, version: status.version, remoteCommit: status.commit });
      if (hints.length >= config.maxResults) break;
    }
    return hints;
  }

  usePage(page: ExternalPage, excerpt: string, startChar = 0): ExternalUsedPage {
    const { text: _full, ...metadata } = page;
    const source = { ...metadata, excerptHash: hash(excerpt), excerptChars: excerpt.length, startChar, endChar: startChar + excerpt.length, truncated: excerpt !== page.text };
    this.usedPages.set(`${page.reference}:${startChar}:${source.excerptHash}`, { ...source, text: excerpt }); return source;
  }

  useHints(hints: ExternalCodeHint[]): void { for (const hint of hints) this.usedHints.set(digest(hint), hint); }

  requireContext(material: ExternalMaterial, sources: ExternalUsedPage[], files: Set<string>): void {
    for (const entry of material.coverage) {
      const hasSource = sources.some((source) => source.service === entry.service && source.asset === entry.asset);
      const codeHints = material.hints.filter((hint) => hint.service === entry.service && hint.asset === entry.asset);
      if (entry.completed.includes("read") && !hasSource || codeHints.length && !codeHints.some((hint) => files.has(hint.file))) {
        entry.status = "budget-exceeded"; entry.gaps.push("外部材料未进入实际上下文或对应的本地源码未读取");
        if (entry.requirement === "required") throw new ExternalCapabilityError("上下文预算不足以完成必需的外部知识覆盖，请缩小范围或增加预算");
      }
    }
  }

  /** Re-read content and query results, not just service liveness or a commit prefix. */
  async verify(): Promise<void> {
    this.assertConfiguration();
    for (const snapshot of this.snapshots) {
      const used = [...this.usedPages.values()].some((page) => page.service === snapshot.config.id && page.asset === snapshot.asset.id) ||
        [...this.usedHints.values()].some((hint) => hint.service === snapshot.config.id && hint.asset === snapshot.asset.id);
      if (!used && (snapshot.asset.tasks[this.task] ?? "disabled") !== "required") continue;
      try {
        const before = await snapshot.provider.status(snapshot.asset);
        if (!before.ready || digest(before) !== digest(snapshot.status)) throw new Error("status");
        if (snapshot.search && digest(await snapshot.provider.search(snapshot.asset, snapshot.query)) !== digest(snapshot.search)) throw new Error("search");
        if (snapshot.relations !== undefined && await snapshot.provider.relations(snapshot.asset, snapshot.query) !== snapshot.relations) throw new Error("relations");
        for (const document of snapshot.documents) {
          const documents = await snapshot.provider.read(snapshot.asset, [document.location]);
          if (documents.length !== 1 || digest(documents[0]) !== digest(document)) throw new Error("content");
        }
        const after = await snapshot.provider.status(snapshot.asset);
        if (!after.ready || digest(after) !== digest(snapshot.status)) throw new Error("status");
      } catch { throw new ExternalSnapshotError("任务使用的外部材料已变化或无法复核，拒绝发布旧结果，请重新运行"); }
    }
    this.verifiedAt = new Date().toISOString();
  }

  summary() {
    return { config: this.config, fingerprint: digest([this.coverage, [...this.usedPages.values()].map(({ text: _text, ...source }) => source), [...this.usedHints.values()]]),
      assets: this.coverage.length, usedSources: this.usedPages.size, usedCodeHints: this.usedHints.size,
      coverage: this.coverage, ...(this.verifiedAt ? { verifiedAt: this.verifiedAt } : {}), snapshot: "external.json" };
  }

  coverageNotes(): string[] {
    return [...new Set(this.coverage.flatMap((entry) => entry.gaps.map((gap) => `外部 ${entry.service}/${entry.asset}：${gap}`)))];
  }

  save(directory: string): void {
    atomicWrite(path.join(directory, "external.json"), JSON.stringify({ version: 1, task: this.task, ...this.summary(),
      sources: [...this.usedPages.values()], hints: [...this.usedHints.values()],
      queries: this.snapshots.map((snapshot) => ({ service: snapshot.config.id, asset: snapshot.asset.id, queryHash: hash(snapshot.query), status: snapshot.status,
        ...(snapshot.search ? { searchHash: digest(snapshot.search) } : {}),
        ...(snapshot.relations !== undefined ? { relationsHash: hash(snapshot.relations) } : {}) })) }, null, 2));
  }
}

export function createExternalSession(index: ProjectIndex, cfg: ProjectConfig, task: KnowledgeTask): ExternalKnowledgeSession | undefined {
  if (!(cfg.knowledgeServices ?? []).some((service) => service.enabled && service.assets.some((asset) => ![undefined, "disabled"].includes(asset.tasks[task])))) return undefined;
  return new ExternalKnowledgeSession(index, cfg, task);
}
