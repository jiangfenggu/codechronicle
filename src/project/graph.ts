/**
 * 语言无关的图服务：编排固定提供器、保存逐文件能力并严格读取派生缓存。
 * Java 对照：应用服务与 Repository；版本变化只重建派生图，不改权威证据或账本。
 */
import { assertWritableStorage } from "./storage-compatibility";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, hash } from "./paths";
import { fileLanguageCapabilities, LANGUAGE_REGISTRY_VERSION } from "../languages/registry";
import { TYPESCRIPT_GRAPH_PROVIDER } from "./language-providers/typescript-graph";
import type { GraphConfig, ProjectConfig, ProjectIndex } from "./types";
import type { CodeGraph, GraphContribution, GraphEdge, GraphFileCapability, GraphNode, StaticGraphProvider } from "./graph-types";
export type { CodeGraph, GraphNode, GraphEdge, GraphFileCapability, StaticGraphProvider } from "./graph-types";
const providers: readonly StaticGraphProvider[] = Object.freeze([TYPESCRIPT_GRAPH_PROVIDER]);
export const GRAPH_VERSION = `graph-${LANGUAGE_REGISTRY_VERSION}-${providers.map(provider => `${provider.id}:${provider.version}`).join("+")}`;
/** 读取显式图预算；Java 对照：配置值对象，缺省保持已有容量，不访问仓库。 */
export const graphConfig = (cfg: ProjectConfig): GraphConfig => cfg.graph ?? {
  enabled: true, maxFiles: 2000, maxNodes: 20000, maxEdges: 50000, expansionDepth: 1, expansionLimit: 8,
};
const supported = (file: ProjectIndex["files"][number]): boolean => providers.some(provider => provider.supports(file));
const basis = (index: ProjectIndex, cfg: ProjectConfig): string => hash(JSON.stringify([
  GRAPH_VERSION, graphConfig(cfg), index.files.map(file => [file.id, file.hash]), cfg.services ?? [],
]));

/**
 * 验收提供器的实际输出，防止类型断言、越界范围或外部文件被编排成可用图。
 * @param value 内置提供器返回的数据；即使来自应用代码，也须满足统一来源契约。
 * @param files 本次明确交给提供器的文件，输出不能扩展它们的集合。
 * @param limits 分配给该提供器的剩余节点与边预算。
 * @returns 验收成功后无返回值，调用方可以合并这份贡献。
 * @throws 非法来源、重复节点、诊断缺失、计数或容量不一致时抛错，不返回半份图。
 */
function assertContribution(value: GraphContribution, files: ProjectIndex["files"], limits: GraphConfig): void {
  const indexed = new Map(files.map(file => [file.id, file]));
  const lines = new Map(files.map(file => [file.id, file.text.split(/\r?\n/)]));
  const positive = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) > 0;
  const count = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;
  if (!value || !Array.isArray(value.nodes) || value.nodes.length > limits.maxNodes || !Array.isArray(value.edges) ||
    value.edges.length > limits.maxEdges || !Array.isArray(value.fileDiagnostics) || !value.coverage ||
    value.coverage.supportedFiles !== files.length || value.coverage.analyzedFiles !== (limits.enabled ? files.length : 0) ||
    !Array.isArray(value.coverage.unsupportedFiles) || value.coverage.unsupportedFiles.length !== 0 ||
    ![value.coverage.unresolvedImports, value.coverage.unresolvedCalls, value.coverage.parseErrors].every(count) ||
    !Array.isArray(value.coverage.limitations) || value.coverage.limitations.some(note => typeof note !== "string")) {
    throw new Error("语言图提供器输出结构或容量无效");
  }
  const nodes = new Map(value.nodes.map(node => [node.id, node]));
  if (nodes.size !== value.nodes.length || value.nodes.some(node => !node || !indexed.has(node.file) ||
    !/^[a-f0-9]{24}$/.test(node.id) || !["file", "symbol"].includes(node.kind) || typeof node.name !== "string" ||
    node.hash !== indexed.get(node.file)!.hash || !positive(node.startLine) || !positive(node.endLine) ||
    node.endLine < node.startLine || node.endLine > lines.get(node.file)!.length) ||
    value.edges.some(edge => !edge || !nodes.has(edge.from) || !nodes.has(edge.to) || nodes.get(edge.from)!.file !== edge.file ||
      !["imports", "calls"].includes(edge.kind) || edge.resolution !== "static-binding" || !positive(edge.line) ||
      !positive(edge.column) || edge.line > lines.get(edge.file)!.length || edge.column > lines.get(edge.file)![edge.line - 1]!.length + 1)) {
    throw new Error("语言图提供器输出含非法节点、边或越界来源");
  }
  const diagnostics = new Set(value.fileDiagnostics.map(item => item.fileId));
  if ((limits.enabled && (diagnostics.size !== files.length || value.fileDiagnostics.length !== files.length)) ||
    value.fileDiagnostics.some(item => !indexed.has(item.fileId) || !count(item.parseErrors)) ||
    value.fileDiagnostics.reduce((total, item) => total + item.parseErrors, 0) !== value.coverage.parseErrors) {
    throw new Error("语言图提供器逐文件诊断不完整或与汇总不符");
  }
}

/**
 * 严格复核缓存中的逐文件能力；不能凭保存的自报 language/provider 授予语义能力。
 * @param graph 完成基础结构检查的派生缓存。
 * @param index 当前索引，决定真实文件身份与正文范围。
 * @param cfg 当前开关与预算，决定本次可分析集合。
 * @returns 版本、来源、状态和诊断计数一致时为 true；不修改缓存。
 * @remarks Java 对照：读取 Repository 后再次校验 DTO，不信任序列化对象的类型断言。
 */
function validCapabilities(graph: CodeGraph, index: ProjectIndex, cfg: ProjectConfig): boolean {
  if (JSON.stringify(graph.providers) !== JSON.stringify(providers.map(({ id, version }) => ({ id, version }))) ||
    !Array.isArray(graph.fileCapabilities) || graph.fileCapabilities.length !== index.files.length) return false;
  const settings = graphConfig(cfg), eligible = index.files.filter(supported);
  const selected = settings.enabled ? eligible.slice(0, settings.maxFiles) : [];
  const selectedIds = new Set(selected.map(file => file.id));
  if (graph.coverage.supportedFiles !== eligible.length || graph.coverage.analyzedFiles !== selected.length ||
    JSON.stringify(graph.coverage.unsupportedFiles) !== JSON.stringify(index.files.filter(file => file.kind === "code" && !supported(file)).map(file => file.id))) return false;
  const partial = graph.coverage.limitations.some(note => /node limit|edge limit/.test(note));
  let errors = 0;
  for (let i = 0; i < index.files.length; i++) {
    const file = index.files[i]!, value = graph.fileCapabilities[i], capability = fileLanguageCapabilities(file.path);
    const provider = providers.find(item => item.supports(file));
    if (!value || Object.keys(value).some(key => !["fileId", "contentHash", "language", "providerId", "providerVersion", "capability", "status", "parseErrors", "sourceRange"].includes(key)) ||
      value.fileId !== file.id || value.contentHash !== file.hash || JSON.stringify(value.language) !== JSON.stringify(capability.language) ||
      value.providerId !== (provider?.id ?? null) || value.providerVersion !== (provider?.version ?? null) ||
      value.capability !== "static-graph" || !Number.isSafeInteger(value.parseErrors) || value.parseErrors < 0 ||
      value.sourceRange?.startLine !== 1 || value.sourceRange.endLine !== file.text.split(/\r?\n/).length) return false;
    const expected = !provider ? "semantic-unsupported"
      : !settings.enabled ? "disabled"
      : !selectedIds.has(file.id) ? "budget-excluded"
      : value.parseErrors ? "parse-error"
      : file.truncated || partial ? "partial" : "analyzed";
    if (value.status !== expected || (!selectedIds.has(file.id) && value.parseErrors !== 0)) return false;
    errors += value.parseErrors;
  }
  return errors === graph.coverage.parseErrors;
}

/**
 * 从已传入索引编排固定语言提供器，所有预算在调用提供器前限制。
 * @param index 已读取源码及历史；不按未经校验的 language 标签分配提供器。
 * @param cfg 图预算与开关；关闭时保留能力说明，不运行解析。
 * @returns 统一图及每份源码的身份、提供器版本、状态和有来源范围。
 * @throws 非法提供器输出不作为可用图；具体缓存读写由 projectGraph 负责。
 */
export function buildCodeGraph(index: ProjectIndex, cfg: ProjectConfig): CodeGraph {
  const settings = graphConfig(cfg), eligible = index.files.filter(supported);
  const selected = settings.enabled ? eligible.slice(0, settings.maxFiles) : [];
  const graph: CodeGraph = {
    version: 1, parser: GRAPH_VERSION, basis: basis(index, cfg), nodes: [], edges: [],
    providers: providers.map(({ id, version }) => ({ id, version })), fileCapabilities: [],
    coverage: {
      supportedFiles: eligible.length, analyzedFiles: selected.length,
      unsupportedFiles: index.files.filter(file => file.kind === "code" && !supported(file)).map(file => file.id),
      unresolvedImports: 0, unresolvedCalls: 0, parseErrors: 0, limitations: [],
    },
  };
  const diagnostics = new Map<string, number>();
  for (const provider of providers) {
    const files = selected.filter(file => provider.supports(file));
    const limits = { ...settings, maxFiles: files.length, maxNodes: Math.max(0, settings.maxNodes - graph.nodes.length),
      maxEdges: Math.max(0, settings.maxEdges - graph.edges.length) };
    const contribution = provider.analyze({ ...index, files }, limits);
    assertContribution(contribution, files, limits);
    graph.nodes.push(...contribution.nodes);
    graph.edges.push(...contribution.edges);
    graph.coverage.unresolvedImports += contribution.coverage.unresolvedImports;
    graph.coverage.unresolvedCalls += contribution.coverage.unresolvedCalls;
    graph.coverage.parseErrors += contribution.coverage.parseErrors;
    graph.coverage.limitations.push(...contribution.coverage.limitations);
    for (const item of contribution.fileDiagnostics) diagnostics.set(item.fileId, item.parseErrors);
  }
  if (!settings.enabled) graph.coverage.limitations.push("Graph disabled by operator");
  if (eligible.length > selected.length && settings.enabled) graph.coverage.limitations.push("Graph file limit reached");
  graph.coverage.limitations = [...new Set(graph.coverage.limitations)];
  const selectedIds = new Set(selected.map(file => file.id));
  const partial = graph.coverage.limitations.some(note => /node limit|edge limit/.test(note));
  graph.fileCapabilities = index.files.map(file => {
    const capability = fileLanguageCapabilities(file.path), provider = providers.find(item => item.supports(file));
    const parseErrors = diagnostics.get(file.id) ?? 0;
    const status: GraphFileCapability["status"] = !provider ? "semantic-unsupported"
      : !settings.enabled ? "disabled"
      : !selectedIds.has(file.id) ? "budget-excluded"
      : parseErrors ? "parse-error"
      : file.truncated || partial ? "partial" : "analyzed";
    return {
      fileId: file.id, contentHash: file.hash, language: capability.language,
      providerId: provider?.id ?? null, providerVersion: provider?.version ?? null,
      capability: "static-graph", status, parseErrors,
      sourceRange: { startLine: 1, endLine: file.text.split(/\r?\n/).length },
    };
  });
  return graph;
}

/**
 * 严格只读验证已加载的旧图，不启动 TS 解析，不修补缓存。
 * @param raw 磁盘 JSON，需要满足完整节点、来源、覆盖和预算不变量。
 * @param index 当前已验证索引。
 * @param cfg 固定图预算与配置。
 * @returns 经验证的 v1 图；缓存错误由调用方决定拒绝还是显式重建。
 */
export function parseStoredCodeGraph(raw: unknown,index:ProjectIndex,cfg:ProjectConfig):CodeGraph {
    const value=raw as CodeGraph;
    const indexed = new Map(index.files.map((f) => [f.id, f]));
    const lines = new Map(index.files.map(file => [file.id, file.text.split(/\r?\n/)]));
    const positive = (v: unknown) => Number.isSafeInteger(v) && (v as number) > 0;
    const count = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
    const settings = graphConfig(cfg);
    const selectedIds = new Set(settings.enabled ? index.files.filter(supported).slice(0, settings.maxFiles).map(file => file.id) : []);
    if (value.version === 1 && value.parser === GRAPH_VERSION && value.basis === basis(index, cfg) &&
      Array.isArray(value.nodes) && value.nodes.length <= settings.maxNodes && value.nodes.every((n) => n && selectedIds.has(n.file) && indexed.get(n.file)?.hash === n.hash &&
        /^[a-f0-9]{24}$/.test(n.id) && ["file", "symbol"].includes(n.kind) && typeof n.name === "string" &&
        positive(n.startLine) && positive(n.endLine) && n.endLine >= n.startLine && n.endLine <= lines.get(n.file)!.length) &&
      Array.isArray(value.edges) && value.edges.length <= settings.maxEdges && value.coverage &&
      [value.coverage.supportedFiles, value.coverage.analyzedFiles, value.coverage.unresolvedImports, value.coverage.unresolvedCalls, value.coverage.parseErrors].every(count) &&
      Array.isArray(value.coverage.unsupportedFiles) && value.coverage.unsupportedFiles.every((f) => typeof f === "string" && indexed.has(f)) &&
      Array.isArray(value.coverage.limitations) && value.coverage.limitations.every((v) => typeof v === "string") && validCapabilities(value, index, cfg)) {
      const ids = new Set(value.nodes.map((n) => n.id));
      const nodes = new Map(value.nodes.map((n) => [n.id, n]));
      if (ids.size === value.nodes.length && value.edges.every((e) => e && ids.has(e.from) && ids.has(e.to) &&
        nodes.get(e.from)!.file === e.file && ["imports", "calls"].includes(e.kind) && e.resolution === "static-binding" &&
        positive(e.line) && positive(e.column) && e.line <= lines.get(e.file)!.length && e.column <= lines.get(e.file)![e.line - 1]!.length + 1)) return value;
    }
    throw new Error("旧代码图缓存无效或已过期");
}

/** 显式构建入口保持原行为：缓存无效时重建并保存；Web GET 只调用上方校验器。 */
export function projectGraph(index: ProjectIndex, cfg: ProjectConfig): CodeGraph {
  assertWritableStorage(cfg.output,cfg.projectId);
  const file=path.join(cfg.output,"graph","code-graph.json");
  try{return parseStoredCodeGraph(JSON.parse(fs.readFileSync(file,"utf8")),index,cfg);}catch{/* 显式构建入口仍可重建缓存。 */}
  const graph=buildCodeGraph(index,cfg);atomicWrite(file,JSON.stringify(graph));return graph;
}

export interface GraphHint { file: string; startLine: number; endLine: number; via: string; kind: "imports" | "calls"; direction: "caller" | "callee"; distance: number }
export function graphNeighbors(graph: CodeGraph, seeds: string[], depth: number, limit: number): { hints: GraphHint[]; truncated: boolean } {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  let frontier = new Set(seeds); const visited = new Set(seeds); const hints: GraphHint[] = [];
  for (let distance = 1; distance <= depth && frontier.size; distance++) {
    const next = new Set<string>();
    for (const edge of [...graph.edges].sort((a, b) => Number(b.kind === "calls") - Number(a.kind === "calls"))) {
      const from = nodes.get(edge.from)!; const to = nodes.get(edge.to)!;
      for (const [source, target, direction] of [[from, to, "callee"], [to, from, "caller"]] as const) {
        if (!frontier.has(source.file) || visited.has(target.file)) continue;
        if (hints.length >= limit) return { hints, truncated: true };
        const startLine = direction === "caller" ? Math.max(target.startLine, edge.line - 10) : target.startLine;
        hints.push({ file: target.file, startLine, endLine: Math.min(target.endLine, startLine + 79),
          via: source.file, kind: edge.kind, direction, distance });
        visited.add(target.file); next.add(target.file);
      }
    }
    frontier = next;
  }
  return { hints, truncated: false };
}

export function renderGraph(graph: CodeGraph, scope?: string): { mermaid: string; nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean } {
  const scoped = graph.nodes.filter((n) => !scope || n.file === scope || n.file.startsWith(scope + "/"));
  const selected = scoped.slice(0, 80);
  const ids = new Set(selected.map((n) => n.id));
  const eligibleEdges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const edges = eligibleEdges.slice(0, 200);
  const label = (value: string) => value.replace(/[^\p{L}\p{N} _./:@()-]/gu, "_").slice(0, 150);
  const mermaid = ["flowchart LR", ...selected.map((n) => `  n${n.id}["${label(n.file)}:${n.startLine} ${label(n.name)}"]`),
    ...edges.map((e) => `  n${e.from} -->|${e.kind}| n${e.to}`), ""].join("\n");
  return { mermaid, nodes: selected, edges, truncated: selected.length < scoped.length || edges.length < eligibleEdges.length };
}
