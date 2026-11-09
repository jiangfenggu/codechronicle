/**
 * 语义图缓存的运行时校验器。缓存是派生文件，必须重新检查能力、来源和覆盖，不能信任 as 断言。
 * 分离为读取层后，编排器只负责执行和发布；学习时可以分别理解“控制流程”和“外部数据检查”。
 */
import { GRAPH_VERSION } from "./graph";
import { hash } from "./paths";
import { projectIdentity } from "./identity";
import { semanticSelection } from "./semantic-selection";
import { semanticContains, semanticRangeText } from "./semantic-source";
import { semanticEdgeId, semanticNodeId } from "./semantic-protocol";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { SemanticAnchor, SemanticGraph } from "./semantic-types";
import type { CodeGraph } from "./graph-types";

/** 在访问属性前确认对象键集合；类型收窄只保证当前检查通过，不授予来源真实性。 */
function keys(raw: unknown, fields: string): boolean {
  return !!raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).sort().join(",") === fields;
}

const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= 100000;

/**
 * 核验不可变图并返回带类型的对象；检查失败即拒绝整份缓存。
 * @param raw 磁盘反序列化的未知值。
 * @param index 当前索引，决定合法文件与内容。
 * @param cfg 当前配置，决定每种语言是否启用与选中了哪些文件。
 * @param expected 当前输入摘要，不接受缓存自报。
 * @param savedLegacy 可选的已验证 JS/TS 图，只读查询用它避免重新解析 TS；普通构建保留默认行为。
 * @returns 验证通过的语义图；不启动外部助手、不写任何文件。
 * @throws 字段、预算、来源、范围或完成状态不符时抛错，由查询层报告 invalid。
 */
export function parseStoredSemanticGraph(raw: unknown, index: ProjectIndex, cfg: ProjectConfig, expected: string, savedLegacy?: CodeGraph): SemanticGraph {
  if (!keys(raw, "basisHash,edges,files,inputHash,kind,limitations,nodes,projectId,providers,status,unresolved,version")) throw new Error("graph-shape");
  const graph = raw as SemanticGraph;
  const { settings, legacy, entries } = semanticSelection(index, cfg, savedLegacy);
  if (graph.version !== 2 || graph.kind !== "semantic-graph" || graph.projectId !== projectIdentity(cfg) || graph.inputHash !== expected ||
    !["complete", "partial"].includes(graph.status) || !Array.isArray(graph.nodes) || graph.nodes.length > settings.maxNodes ||
    !Array.isArray(graph.edges) || graph.edges.length > settings.maxEdges || !Array.isArray(graph.files) || graph.files.length !== index.files.length ||
    !Array.isArray(graph.providers) || graph.providers.length > entries.length + legacy.providers.length ||
    !Array.isArray(graph.unresolved) || graph.unresolved.length > Math.max(100, settings.maxEdges) * entries.length ||
    !Array.isArray(graph.limitations) || graph.limitations.length > 100 || graph.limitations.some(value => typeof value !== "string" || value.length > 1000) ||
    graph.basisHash !== hash(JSON.stringify([graph.inputHash, graph.providers]))) throw new Error("graph-capacity");
  const sources = new Map(index.files.map(file => [file.id, file]));
  const oldCoverage = new Map(legacy.fileCapabilities.map(file => [file.fileId, file]));
  const providerIds = new Set<string>();
  for (const tool of graph.providers) {
    if (!keys(tool, "helperHash,providerId,providerVersion,runtimeVersion") || providerIds.has(tool.providerId) ||
      typeof tool.runtimeVersion !== "string" || tool.runtimeVersion.length > 100 || !/^[a-f0-9]{64}$/.test(tool.helperHash)) throw new Error("graph-provider");
    const entry = entries.find(entry => entry.provider.id === tool.providerId);
    if (entry) {
      if (!entry.files.length || tool.providerVersion !== entry.provider.version) throw new Error("unselected-provider");
    } else if (!legacy.providers.some(provider => provider.id === tool.providerId && provider.version === tool.providerVersion) ||
      tool.helperHash !== hash(GRAPH_VERSION) || tool.runtimeVersion !== process.version) throw new Error("unknown-provider");
    providerIds.add(tool.providerId);
  }
  if (legacy.providers.some(provider => !providerIds.has(provider.id))) throw new Error("missing-provider");

  const selectedIds = new Set<string>();
  const coverageIds = new Set<string>();
  for (const file of graph.files) {
    if (!keys(file, "bindingErrors,contentHash,fileId,omissions,providerId,selected,status,syntaxErrors") || coverageIds.has(file.fileId) ||
      sources.get(file.fileId)?.hash !== file.contentHash || typeof file.selected !== "boolean" || !count(file.syntaxErrors) || !count(file.bindingErrors) ||
      !Array.isArray(file.omissions) || file.omissions.length > 100 || file.omissions.some(value => typeof value !== "string" || value.length > 1000)) throw new Error("file-coverage");
    coverageIds.add(file.fileId);
    const entry = entries.find(entry => entry.eligible.some(source => source.id === file.fileId));
    if (entry) {
      const selected = entry.files.some(source => source.id === file.fileId);
      if (file.providerId !== entry.provider.id || file.selected !== selected) throw new Error("provider-selection");
      if (!selected) {
        if (file.status !== (entry.enabled ? "budget-excluded" : "disabled") || file.syntaxErrors || file.bindingErrors) throw new Error("unselected-coverage");
      } else if (!providerIds.has(entry.provider.id)) {
        if (!["tool-unavailable", "timeout", "failed"].includes(file.status) || file.syntaxErrors || file.bindingErrors) throw new Error("failed-provider-coverage");
      } else {
        const partial = file.bindingErrors > 0 || file.omissions.length > 0 || sources.get(file.fileId)!.truncated;
        const platformExcluded = entry.language === "go" && file.omissions.includes("platform-excluded");
        if (platformExcluded && (file.syntaxErrors || file.bindingErrors || file.omissions.some(o => !["platform-excluded","node-budget","edge-budget","unresolved-budget"].includes(o)) || graph.nodes.some(n => n.source.fileId === file.fileId) || graph.edges.some(e => e.origin.fileId === file.fileId || e.targetAnchor.fileId === file.fileId))) throw new Error("platform-excluded-facts");
        if (file.status !== (platformExcluded ? "platform-excluded" : file.syntaxErrors ? "parse-error" : partial ? "partial" : "analyzed")) throw new Error("diagnostic-coverage");
      }
    } else {
      const old = oldCoverage.get(file.fileId)!;
      if (file.providerId !== old.providerId || file.status !== old.status || file.syntaxErrors !== old.parseErrors || file.bindingErrors !== 0 ||
        file.selected !== ["analyzed", "parse-error", "partial"].includes(old.status) || file.omissions.length) throw new Error("legacy-coverage");
    }
    if (file.selected) selectedIds.add(file.fileId);
  }

  const validateAnchor = (anchor: SemanticAnchor): void => {
    if (!keys(anchor, "contentHash,endColumn,endLine,fileId,startColumn,startLine")) throw new Error("anchor-fields");
    const source = sources.get(anchor.fileId);
    if (!source || source.hash !== anchor.contentHash || !selectedIds.has(anchor.fileId)) throw new Error("anchor-file");
    semanticRangeText(source, anchor);
  };
  const nodes = new Map(graph.nodes.map(node => [node?.id, node]));
  if (nodes.size !== graph.nodes.length) throw new Error("duplicate-node");
  for (const node of graph.nodes) {
    if (!keys(node, "id,kind,language,name,qualifiedName,scopeId,signature,source") ||
      !["file", "module", "type", "function", "method", "constructor", "field"].includes(node.kind) ||
      [node.name, node.qualifiedName, node.signature].some(value => typeof value !== "string" || value.length > 4000)) throw new Error("node-shape");
    validateAnchor(node.source);
    const source = sources.get(node.source.fileId)!;
    const entry = entries.find(entry => entry.provider.supports(source));
    if (node.language !== (entry?.language ?? "js-ts") || entry && !providerIds.has(entry.provider.id)) throw new Error("node-language");
    const { id, ...body } = node;
    if (semanticNodeId(graph.projectId, body) !== id) throw new Error("node-id");
    if (node.scopeId !== null && (!nodes.has(node.scopeId) || node.scopeId === id || !semanticContains(nodes.get(node.scopeId)!.source, node.source))) throw new Error("node-scope");
    if (entry && node.kind !== "file" && node.scopeId === null) throw new Error("node-owner");
    const visited = new Set([id]);
    let parent = node.scopeId;
    while (parent !== null) {
      if (visited.has(parent) || !nodes.has(parent) || visited.size > graph.nodes.length) throw new Error("scope-cycle");
      visited.add(parent); parent = nodes.get(parent)!.scopeId;
    }
  }
  const edgeIds = new Set<string>();
  for (const edge of graph.edges) {
    if (!keys(edge, "assumptions,from,id,kind,origin,provider,resolution,ruleId,targetAnchor,to") || edgeIds.has(edge.id) ||
      !nodes.has(edge.from) || !nodes.has(edge.to) || !providerIds.has(edge.provider) ||
      !Array.isArray(edge.assumptions) || edge.assumptions.length > 10 || edge.assumptions.some(value => typeof value !== "string" || value.length > 1000) ||
      typeof edge.ruleId !== "string" || edge.ruleId.length > 100) throw new Error("edge-shape");
    const from = nodes.get(edge.from)!, to = nodes.get(edge.to)!;
    validateAnchor(edge.origin); validateAnchor(edge.targetAnchor);
    if (from.language !== to.language || from.source.fileId !== edge.origin.fileId || JSON.stringify(edge.targetAnchor) !== JSON.stringify(to.source) ||
      !["imports", "declares", "references", "calls", "extends", "implements"].includes(edge.kind) ||
      !["syntax-reference", "static-binding", "possible-dispatch"].includes(edge.resolution)) throw new Error("edge-source");
    const entry = entries.find(entry => entry.provider.id === edge.provider);
    if (entry && (from.language !== entry.language || sources.get(from.source.fileId)!.repo !== sources.get(to.source.fileId)!.repo ||
      !semanticContains(from.source, edge.origin) || (edge.kind === "declares") !== (edge.resolution === "syntax-reference") ||
      edge.kind === "declares" && to.scopeId !== from.id)) throw new Error("edge-binding");
    if (!entry && (from.language !== "js-ts" || !["calls", "imports"].includes(edge.kind) || edge.ruleId !== "legacy-static-binding-v1")) throw new Error("legacy-edge");
    const { id, ...body } = edge;
    if (semanticEdgeId(body) !== id) throw new Error("edge-id");
    edgeIds.add(id);
  }
  for (const item of graph.unresolved) {
    if (!keys(item, "candidateIds,expressionHash,origin,reason") || typeof item.reason !== "string" || item.reason.length > 100 ||
      !Array.isArray(item.candidateIds) || item.candidateIds.some(id => !nodes.has(id))) throw new Error("unresolved-shape");
    validateAnchor(item.origin);
    if (hash(semanticRangeText(sources.get(item.origin.fileId)!, item.origin)) !== item.expressionHash) throw new Error("unresolved-source");
  }
  const incomplete = graph.files.some(file => !["analyzed", "platform-excluded", "semantic-unsupported", "disabled"].includes(file.status));
  if (graph.status !== (incomplete ? "partial" : "complete")) throw new Error("graph-completion");
  return graph;
}
