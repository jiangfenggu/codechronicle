/**
 * 异步语义图应用服务：固定提供器、全局预算、完整来源、缓存当前性和有界检索。
 *
 * 学习顺序：配置决定“允许什么”，provider 执行“读取与解析”，validator 检查“结果可信吗”，
 * 本服务最后决定“是否发布”。这也是 Agent 工具编排中权限与模型/工具输出分离的关键。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { graphConfig, GRAPH_VERSION, type CodeGraph, type GraphHint } from "./graph";
import { atomicWrite, hash, safeJoin, relativePath } from "./paths";
import { projectIdentity } from "./identity";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { parseSemanticConfig } from "./semantic-config";
import { semanticEdgeId, semanticNodeId } from "./semantic-protocol";
import { semanticOffsetAnchor } from "./semantic-source";
import { SemanticToolError } from "./semantic-process";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { semanticSelection } from "./semantic-selection";
import { parseStoredSemanticGraph } from "./semantic-storage-validation";
import { taskSignal } from "../cancellation";
import { recordSemanticArtifact } from "./artifact-manifest";
import { assertWritableStorage } from "./storage-compatibility";
import type { AnalysisControl, SemanticGraph, SemanticNode, SemanticToolIdentity } from "./semantic-types";
import type { ProjectConfig, ProjectIndex } from "./types";

/** 文件输入校验先于任何进程；不能让伪造 index.hash 混入解析或缓存。 */
export function semanticInputFingerprint(index: ProjectIndex, cfg: ProjectConfig): string {
  const ids = new Set<string>();
  for (const file of index.files) {
    relativePath(file.id); relativePath(file.path);
    if (file.id !== `${file.repo}/${file.path}` || ids.has(file.id) || hash(file.text) !== file.hash ||
      Buffer.byteLength(file.text) !== file.bytes || !index.repositories.some(repo => repo.id === file.repo)) throw new Error("语义索引来源或摘要无效");
    ids.add(file.id);
  }
  return hash(JSON.stringify(["semantic-graph-v2.3", projectIdentity(cfg), GRAPH_VERSION, graphConfig(cfg), cfg.semanticAnalysis,
    index.files.map(file => [file.id, file.hash, file.mode ?? null, file.truncated]), index.repositories.map(repo => [repo.id, repo.head])]));
}

/** 将旧 JS/TS 图适配成 v2，保留旧提供器的能力边界，不假装获得新的类型分析。 */
function legacyContribution(index: ProjectIndex, cfg: ProjectConfig, graph: CodeGraph) {
  const projectId = projectIdentity(cfg), files = new Map(index.files.map(file => [file.id, file]));
  const oldToNew = new Map<string, SemanticNode>();
  for (const node of graph.nodes) {
    const file = files.get(node.file)!;
    const lines = file.text.split(/\r\n|\r|\n/), starts = [0];
    for (const match of file.text.matchAll(/\r\n|\r|\n/g)) starts.push(match.index + match[0].length);
    const start = starts[node.startLine - 1] ?? 0;
    const end = Math.min(file.text.length, (starts[node.endLine - 1] ?? 0) + (lines[node.endLine - 1]?.replace(/\r$/, "").length ?? 0));
    const body: Omit<SemanticNode, "id"> = { language: "js-ts", kind: node.kind === "file" ? "file" : "function", name: node.name,
      qualifiedName: `${node.file}#${node.name}`, signature: `${node.file}:${node.startLine}:${node.endLine}:${node.id}`,
      scopeId: null, source: semanticOffsetAnchor(file, start, end) };
    oldToNew.set(node.id, { id: semanticNodeId(projectId, body), ...body });
  }
  const edges = graph.edges.map(edge => {
    const from = oldToNew.get(edge.from)!, to = oldToNew.get(edge.to)!;
    const origin = { ...from.source, startLine: edge.line, startColumn: edge.column, endLine: edge.line, endColumn: edge.column };
    const body = { kind: edge.kind, from: from.id, to: to.id, origin, targetAnchor: { ...to.source }, resolution: edge.resolution,
      provider: "js-ts-static-graph", ruleId: "legacy-static-binding-v1", assumptions: ["legacy-point-location"] };
    return { id: semanticEdgeId(body), ...body };
  });
  return { nodes: [...oldToNew.values()], edges };
}

/**
 * 构建内存语义图，不读写图缓存；已有调用方负责原生基线的前后复核。
 * @param index 当前索引，仅传已索引文本给助手。
 * @param cfg 操作者配置，默认不启动 Java。
 * @param control 取消控制。
 * @returns 完整或明确 partial 的图；未知语言保留逐文件记录。
 * @throws 取消、非法来源、strict 下缺口或输出校验错误时失败。
 */
export async function buildSemanticGraph(index: ProjectIndex, cfg: ProjectConfig, control: AnalysisControl = {}): Promise<SemanticGraph> {
  control = { ...control, signal: control.signal ?? taskSignal() };
  control.signal?.throwIfAborted();
  const inputHash = semanticInputFingerprint(index, cfg), { settings, config, legacy: old, entries } = semanticSelection(index, cfg);
  const legacy = legacyContribution(index, cfg, old);
  const graph: SemanticGraph = { version: 2, kind: "semantic-graph", projectId: projectIdentity(cfg), inputHash, basisHash: "",
    status: "complete", providers: old.providers.map(provider => ({ providerId: provider.id, providerVersion: provider.version,
      runtimeVersion: process.version, helperHash: hash(GRAPH_VERSION) })), nodes: legacy.nodes, edges: legacy.edges, unresolved: [],
    files: old.fileCapabilities.map(file => ({ fileId: file.fileId, contentHash: file.contentHash, providerId: file.providerId,
      selected: ["analyzed", "parse-error", "partial"].includes(file.status), status: file.status, syntaxErrors: file.parseErrors,
      bindingErrors: 0, omissions: [] })), limitations: [...old.coverage.limitations] };
  for (const entry of entries) {
    control.signal?.throwIfAborted();
    const eligibleIds = new Set(entry.eligible.map(file => file.id));
    const selectedIds = new Set(entry.files.map(file => file.id));
    for (const file of graph.files) {
      if (!eligibleIds.has(file.fileId)) continue;
      file.providerId = entry.provider.id; file.selected = selectedIds.has(file.fileId);
      file.status = !entry.enabled ? "disabled" : file.selected ? "partial" : "budget-excluded";
      file.omissions = file.selected ? [] : [file.status];
    }
    if (!entry.files.length || !config) continue;
    try {
      const contribution = await entry.provider.analyze({ projectId: graph.projectId, files: entry.files, config, metadataFiles: entry.language === "go" ? index.files.filter(file => path.posix.basename(file.path) === "go.mod" && entry.files.some(selected => selected.repo === file.repo)) : undefined,
        limits: { maxNodes: Math.max(0, settings.maxNodes - graph.nodes.length), maxEdges: Math.max(0, settings.maxEdges - graph.edges.length) } }, control);
      graph.nodes.push(...contribution.nodes); graph.edges.push(...contribution.edges); graph.unresolved.push(...contribution.unresolved);
      graph.providers.push(contribution.tool); graph.limitations.push(...contribution.limitations);
      const coverage = new Map(contribution.files.map(file => [file.fileId, file]));
      graph.files = graph.files.map(file => coverage.get(file.fileId) ?? file);
    } catch (error) {
      if (control.signal?.aborted || error instanceof SemanticToolError && error.category === "cancelled") throw error;
      const reason = error instanceof SemanticToolError && error.category !== "cancelled" ? error.category : "failed";
      graph.files = graph.files.map(file => selectedIds.has(file.fileId) ? { ...file, status: reason, omissions: [reason] } : file);
      graph.limitations.push(`${entry.language}:${reason}`);
    }
  }
  const incomplete = graph.files.some(file => !["analyzed", "platform-excluded", "semantic-unsupported", "disabled"].includes(file.status));
  graph.status = incomplete ? "partial" : "complete";
  // basisHash 同时绑定实际 JDK 身份。未启动成功时不会伪造一个 runtimeVersion。
  graph.basisHash = hash(JSON.stringify([inputHash, graph.providers]));
  if (semanticInputFingerprint(index, cfg) !== inputHash) throw new Error("语义输入在分析期间变化");
  control.signal?.throwIfAborted();
  // 同一解析器既保护缓存读取，也检查本轮待发布对象，不能等下次读缓存才发现结构错误。
  parseStoredSemanticGraph(graph, index, cfg, inputHash);
  return graph;
}

/** 只读缓存检查返回未知或缺失状态；损坏缓存不能作为真实语义事实使用。 */
export function inspectSemanticGraph(index: ProjectIndex, cfg: ProjectConfig): { status: "current" | "not-built" | "stale" | "invalid"; graph: SemanticGraph | null } {
  const inputHash = semanticInputFingerprint(index, cfg), root = path.join(cfg.output, "graph/semantic");
  try {
    const pointer = JSON.parse(readCacheFile(root, "last-attempt.json", 10000).bytes.toString("utf8")) as { inputHash: string; relative: string; sha256: string };
    if (!pointer || Object.keys(pointer).sort().join(",") !== "inputHash,relative,sha256" || !/^[a-f0-9]{64}$/.test(pointer.sha256)) throw new Error("pointer");
    if (pointer.inputHash !== inputHash) return { status: "stale", graph: null };
    if (!/^[a-f0-9]{64}\/[a-f0-9-]{36}\/graph.json$/.test(pointer.relative)) throw new Error("pointer");
    const file = readCacheFile(root, pointer.relative, 128000000);
    if (file.hash !== pointer.sha256) throw new Error("digest");
    const graph = parseStoredSemanticGraph(JSON.parse(file.bytes.toString("utf8")), index, cfg, inputHash);
    const config = parseSemanticConfig(cfg.semanticAnalysis);
    for (const entry of SEMANTIC_PROVIDERS) {
      const tool = graph.providers.find(tool => tool.providerId === entry.provider.id);
      if (tool && (!config || entry.helperHash(config) !== tool.helperHash)) return { status: "stale", graph: null };
    }
    return { status: "current", graph };
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "not-built" : "invalid", graph: null };
  }
}

/**
 * 显式解析并发布不可变图。失败／partial 尝试保留；不从不完整结果自动继续执行助手。
 * retryIncomplete 只对瞬时缺口（工具不可用、超时、失败）或工具身份变化重新分析；
 * 输入与工具都未变的确定性缺口直接复用已发布的图，重试得到相同字节时也不再新增副本。
 * @param verify 发布前回调，调用方复核真实源码基线，不只比较内存索引。
 */
export async function resolveSemanticGraph(index: ProjectIndex, cfg: ProjectConfig, verify: () => Promise<void>, control: AnalysisControl & { retryIncomplete?: boolean } = {}): Promise<SemanticGraph> {
  assertWritableStorage(cfg.output, cfg.projectId);
  control = { ...control, signal: control.signal ?? taskSignal() };
  control.signal?.throwIfAborted();
  const config = parseSemanticConfig(cfg.semanticAnalysis);
  const entries = semanticSelection(index, cfg).entries.filter(entry => entry.enabled && entry.files.length);
  if (!config?.enabled) return buildSemanticGraph(index, cfg, control);
  const cached = inspectSemanticGraph(index, cfg);
  if (cached.graph?.status === "partial" && !control.retryIncomplete) {
    if (config.strict) throw new Error("严格语义分析存在未完成文件，请显式 graph 或 index 重试");
    await verify(); control.signal?.throwIfAborted(); return cached.graph;
  }
  // 缓存使用前显式握手，模型/工具同名版本改变不会沿用旧结果；只读 inspect 不走此分支。
  const currentTools: SemanticToolIdentity[] = [];
  for (const entry of entries) {
    try { currentTools.push((await entry.probe(config, { action: "probe" }, control.signal)).tool); }
    catch (error) { if (control.signal?.aborted || error instanceof SemanticToolError && error.category === "cancelled") throw error; }
  }
  const toolsCurrent = !!cached.graph && currentTools.length === entries.length &&
    currentTools.every(tool => cached.graph!.providers.some(provider => JSON.stringify(provider) === JSON.stringify(tool)));
  if (cached.graph?.status === "complete" && toolsCurrent) {
    await verify(); control.signal?.throwIfAborted(); return cached.graph;
  }
  // 输入摘要与实际工具身份都未变时，绑定/语法/预算类缺口重跑只会得到相同字节。
  // 显式重试只保留给工具不可用、超时和失败这类瞬时缺口，避免每次 index 重跑全部助手并再存一份相同的图。
  if (cached.graph?.status === "partial" && toolsCurrent && !cached.graph.files.some(file => TRANSIENT_FILE_STATUS.has(file.status))) {
    if (config.strict) throw new Error("严格语义分析未完整完成；失败图已保留，请检查提供器、依赖及预算");
    await verify(); control.signal?.throwIfAborted(); return cached.graph;
  }
  const graph = await buildSemanticGraph(index, cfg, control);
  await verify();
  control.signal?.throwIfAborted();
  if (semanticInputFingerprint(index, cfg) !== graph.inputHash) throw new Error("语义输入在发布前变化");
  const root = path.join(cfg.output, "graph/semantic"), relative = `${graph.basisHash}/${randomUUID()}/graph.json`;
  assertCacheRoot(root);
  const text = JSON.stringify(graph, null, 2) + "\n";
  // 重试后仍与已发布的最近尝试逐字节相同：沿用原不可变文件和指针，不再创建第二份。
  if (cached.status === "current" && publishedAttemptMatches(root, graph, hash(text))) {
    if (config.strict && graph.status !== "complete") throw new Error("严格语义分析未完整完成；失败图已保留，请检查提供器、依赖及预算");
    return graph;
  }
  assertWritableStorage(cfg.output, cfg.projectId);
  writeSemanticRecord(root, relative, text);
  // 只登记本次独占创建的图；旧缓存命中不自动补所有权，避免把陌生文件认领为可维护材料。
  recordSemanticArtifact(cfg, `graph/semantic/${relative}`, graph);
  // 只发布完整图为 latest；last-attempt 始终指向最近尝试，保留失败覆盖但不冒充完整缓存。
  const pointer = JSON.stringify({ inputHash: graph.inputHash, relative, sha256: hash(text) });
  if (graph.status === "complete") writeSemanticRecord(root, "latest.json", pointer);
  writeSemanticRecord(root, "last-attempt.json", pointer);
  if (config.strict && graph.status !== "complete") throw new Error("严格语义分析未完整完成；失败图已保留，请检查提供器、依赖及预算");
  return graph;
}

/** 这些逐文件状态来自运行环境而非输入；同一输入与工具身份下重试仍可能得到不同结果。 */
const TRANSIENT_FILE_STATUS: ReadonlySet<string> = new Set(["tool-unavailable", "timeout", "failed"]);

/**
 * 判断刚构建的图是否就是 last-attempt 已指向的那份字节。
 * @param root 语义图缓存根目录。
 * @param graph 本轮内存图，提供输入摘要与 basisHash 目录。
 * @param digest 本轮序列化文本的 SHA-256。
 * @returns 仅当指针的输入、目录和摘要全部一致时为 true；指针缺失或损坏一律视为不一致并照常发布。
 * @remarks 调用方已通过 inspectSemanticGraph 确认指针所指文件的实际字节与摘要相符。
 */
function publishedAttemptMatches(root: string, graph: SemanticGraph, digest: string): boolean {
  try {
    const pointer = JSON.parse(readCacheFile(root, "last-attempt.json", 10000).bytes.toString("utf8")) as { inputHash?: unknown; relative?: unknown; sha256?: unknown };
    return pointer.inputHash === graph.inputHash && pointer.sha256 === digest &&
      typeof pointer.relative === "string" && pointer.relative.startsWith(`${graph.basisHash}/`);
  } catch { return false; }
}

/** 新图使用自己的固定发布路径，不能放宽 E3 原有 writeCacheFile 的白名单。 */
function writeSemanticRecord(root: string, relative: string, text: string): void {
  assertCacheRoot(root);
  if (!/^(?:latest\.json|last-attempt\.json|[a-f0-9]{64}\/[a-f0-9-]{36}\/graph\.json)$/.test(relative) || Buffer.byteLength(text) > 128000000) {
    throw new Error("语义图发布路径或容量无效");
  }
  const target = safeJoin(root, relative);
  if (relative.includes("/")) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const fd = fs.openSync(target, "wx");
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } else {
    if (fs.existsSync(target) && (!fs.lstatSync(target).isFile() || fs.lstatSync(target).nlink !== 1)) throw new Error("语义图指针类型无效");
    atomicWrite(target, text);
  }
}

/** 默认只沿唯一静态 calls/imports 补读，虚调用、声明边和未知线索留给显式图浏览。 */
export function semanticNeighbors(graph: SemanticGraph, seeds: string[], depth: number, limit: number): { hints: GraphHint[]; truncated: boolean } {
  const nodes = new Map(graph.nodes.map(node => [node.id, node]));
  const visited = new Set(seeds), hints: GraphHint[] = [];
  let frontier = new Set(seeds);
  for (let distance = 1; distance <= depth && frontier.size; distance++) {
    const next = new Set<string>();
    for (const edge of graph.edges.filter(edge => edge.resolution === "static-binding" && ["calls", "imports"].includes(edge.kind))) {
      const from = nodes.get(edge.from)!, to = nodes.get(edge.to)!;
      for (const [origin, target, direction] of [[from, to, "callee"], [to, from, "caller"]] as const) {
        if (!frontier.has(origin.source.fileId) || visited.has(target.source.fileId)) continue;
        if (hints.length >= limit) return { hints, truncated: true };
        hints.push({ file: target.source.fileId, startLine: target.source.startLine, endLine: Math.min(target.source.endLine, target.source.startLine + 79),
          via: origin.source.fileId, kind: edge.kind as "calls" | "imports", direction, distance });
        visited.add(target.source.fileId); next.add(target.source.fileId);
      }
    }
    frontier = next;
  }
  return { hints, truncated: false };
}

/** 可视化只做有界投影；源图截断与显示截断分别记录，不靠 Mermaid 标签授予证据资格。 */
export function renderSemanticGraph(graph: SemanticGraph, scope?: string) {
  const scoped = graph.nodes.filter(node => !scope || node.source.fileId === scope || node.source.fileId.startsWith(scope + "/"));
  const nodes = scoped.slice(0, 80), ids = new Set(nodes.map(node => node.id));
  const matching = graph.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to)), edges = matching.slice(0, 200);
  const label = (value: string) => value.replace(/[^\p{L}\p{N} _./:@()-]/gu, "_").slice(0, 150);
  return { nodes, edges, truncated: nodes.length < scoped.length || edges.length < matching.length,
    mermaid: ["flowchart LR", ...nodes.map(node => `  n${node.id}["${label(node.source.fileId)}:${node.source.startLine} ${label(node.name)}"]`),
      ...edges.map(edge => `  n${edge.from} -->|${edge.kind}:${edge.resolution}| n${edge.to}`), ""].join("\n") };
}
