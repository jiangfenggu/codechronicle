/**
 * 对进程返回的 Java 数据做独立来源校验，并转换为统一语义 DTO。
 * 工具即使可信，也可能因 bug 给出越界位置、重复声明或缺失覆盖；as 断言不能拦住这些问题。
 */
import { hash } from "./paths";
import { semanticEdgeId, semanticNodeId } from "./semantic-protocol";
import { semanticContains, semanticOffsetAnchor } from "./semantic-source";
export { semanticOffsetAnchor } from "./semantic-source";
import type { SemanticContribution, SemanticEdge, SemanticEdgeKind, SemanticInput,
  SemanticNode, SemanticNodeKind, SemanticResolution, SemanticToolIdentity } from "./semantic-types";

/** unknown 的对象边界；白名单字段使协议演进必须显式升级。 */
function object(raw: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("语义数据需要对象");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).length !== fields.length || fields.some(key => !Object.hasOwn(value, key))) throw new Error("语义数据字段不完整或未知");
  return value;
}

function text(raw: unknown, limit = 4000): string {
  if (typeof raw !== "string" || raw.length > limit || /[\x00]/.test(raw)) throw new Error("语义文本字段无效");
  return raw;
}

function integer(raw: unknown, max: number): number {
  if (!Number.isSafeInteger(raw) || (raw as number) < 0 || (raw as number) > max) throw new Error("语义数值越界");
  return raw as number;
}

function list(raw: unknown, max: number): unknown[] {
  if (!Array.isArray(raw) || raw.length > max) throw new Error("语义列表超出容量");
  return raw;
}

/**
 * 校验助手返回的所有声明、双边关系及每文件诊断。
 * @param raw 进程 JSON 的 result，尚未取得业务类型。
 * @param input 本轮真实文件与预算，工具不能自报更宽范围。
 * @param tool 已核验握手得到的工具身份。
 * @returns 与原始输入绑定的贡献；构造 ID 及内容摘要都在本进程完成。
 * @throws 任一结构、范围、引用或覆盖错误使整份工具贡献失效。
 */
export function validateJavaContribution(raw: unknown, input: SemanticInput, tool: SemanticToolIdentity): SemanticContribution {
  return validateSemanticContribution(raw, input, tool, "java");
}

/** 固定助手共用位置与覆盖校验，语言只来自应用登记，不由工具自行选择。 */
export function validateSemanticContribution(raw: unknown, input: SemanticInput, tool: SemanticToolIdentity, language: "java" | "python" | "go"): SemanticContribution {
  const value = object(raw, ["nodes", "edges", "unresolved", "files", "limitations"]);
  const files = new Map(input.files.map(file => [file.id, file]));
  if (files.size !== input.files.length) throw new Error("语义输入包含重复文件");
  const source = (row: Record<string, unknown>) => {
    const file = files.get(text(row.fileId));
    if (!file) throw new Error("语义来源不在本轮输入内");
    return { file, anchor: semanticOffsetAnchor(file, integer(row.start, file.text.length), integer(row.end, file.text.length)) };
  };
  const nodes: SemanticNode[] = [], keys = new Map<string, SemanticNode>();
  for (const rawNode of list(value.nodes, input.limits.maxNodes)) {
    const row = object(rawNode, ["key", "kind", "name", "qualifiedName", "signature", "parent", "fileId", "start", "end"]);
    const key = text(row.key), kind = text(row.kind);
    if (key !== `n${nodes.length}` || !["file", "module", "type", "function", "method", "constructor", "field"].includes(kind)) throw new Error("语义声明标识或类型无效");
    const { file, anchor } = source(row);
    const parent = row.parent === null ? undefined : keys.get(text(row.parent));
    if (row.parent !== null && !parent || parent && !semanticContains(parent.source, anchor) || kind !== "file" && !parent ||
      kind === "file" && (parent || row.start !== 0 || row.end !== file.text.length)) throw new Error("语义声明父作用域无效");
    const body: Omit<SemanticNode, "id"> = { language, kind: kind as SemanticNodeKind, name: text(row.name),
      qualifiedName: text(row.qualifiedName), signature: text(row.signature), scopeId: parent?.id ?? null, source: anchor };
    const node = { id: semanticNodeId(input.projectId, body), ...body };
    keys.set(key, node); nodes.push(node);
  }
  if (new Set(nodes.map(node => node.id)).size !== nodes.length) throw new Error("语义声明身份重复");
  const edges: SemanticEdge[] = [];
  for (const rawEdge of list(value.edges, input.limits.maxEdges)) {
    const row = object(rawEdge, ["kind", "from", "to", "fileId", "start", "end", "resolution"]);
    const from = keys.get(text(row.from)), to = keys.get(text(row.to)), kind = text(row.kind), resolution = text(row.resolution);
    if (!from || !to || !["imports", "declares", "references", "calls", "extends", "implements"].includes(kind) ||
      !["syntax-reference", "static-binding", "possible-dispatch"].includes(resolution)) throw new Error("语义边目标或类型无效");
    const { anchor, file } = source(row);
    if (from.source.fileId !== file.id || files.get(to.source.fileId)!.repo !== file.repo) throw new Error("语义边跨越未授权作用域");
    if (!semanticContains(from.source, anchor) || (kind === "declares") !== (resolution === "syntax-reference") ||
      kind === "declares" && to.scopeId !== from.id || resolution === "possible-dispatch" && !["calls", "references"].includes(kind)) {
      throw new Error("语义边的作用域或解析等级不符");
    }
    const body: Omit<SemanticEdge, "id"> = { kind: kind as SemanticEdgeKind, from: from.id, to: to.id, origin: anchor,
      targetAnchor: { ...to.source }, resolution: resolution as SemanticResolution, provider: tool.providerId,
      ruleId: `${language}-${kind === "declares" ? "syntax-owner" : "symbol-binding"}-v1`,
      assumptions: resolution === "possible-dispatch" ? ["runtime-dispatch-not-proven"] : [] };
    edges.push({ id: semanticEdgeId(body), ...body });
  }
  if (new Set(edges.map(edge => edge.id)).size !== edges.length) throw new Error("语义边重复");
  const unresolved = list(value.unresolved, Math.max(100, input.limits.maxEdges)).map(rawItem => {
    const row = object(rawItem, ["fileId", "start", "end", "reason"]), { file, anchor } = source(row);
    const reason = text(row.reason);
    if (!["binding-diagnostic", "unresolved-symbol", "external-target", "node-budget", "dynamic-call", "ambiguous-module", "reassigned-binding", "decorated-binding"].includes(reason)) throw new Error("未知语义缺口类别");
    return { origin: anchor, expressionHash: hash(file.text.slice(row.start as number, row.end as number)), reason, candidateIds: [] };
  });
  const allowedLimits = ["node-budget", "edge-budget", "unresolved-budget", "ambiguous-module", ...(language === "go" ? ["platform-excluded", "source-truncated", "cgo-unsupported", "binding-diagnostic"] : [])];
  const limitations = list(value.limitations, 16).map(item => text(item));
  if (limitations.some(item => !allowedLimits.includes(item))) throw new Error("未知语义限制");
  const coverage = list(value.files, input.files.length).map(rawFile => {
    const row = object(rawFile, ["fileId", "syntaxErrors", "bindingErrors", "omissions"]), id = text(row.fileId);
    const file = files.get(id);
    if (!file) throw new Error("语义覆盖范围越界");
    const syntaxErrors = integer(row.syntaxErrors, 100000), bindingErrors = integer(row.bindingErrors, 100000);
    const omissions = list(row.omissions, 16).map(item => text(item));
    if (omissions.some(item => !allowedLimits.includes(item))) throw new Error("语义覆盖原因未知");
    const platformExcluded = language === "go" && omissions.includes("platform-excluded");
    if (platformExcluded && (syntaxErrors || bindingErrors || omissions.length !== 1 || nodes.some(n => n.source.fileId === id) || edges.some(e => e.origin.fileId === id || e.targetAnchor.fileId === id))) throw new Error("Go平台排除文件不能产生语义事实");
    return { fileId: id, contentHash: file.hash, providerId: tool.providerId, selected: true,
      status: platformExcluded ? "platform-excluded" as const : syntaxErrors ? "parse-error" as const : bindingErrors || limitations.length || omissions.length || file.truncated ? "partial" as const : "analyzed" as const,
      syntaxErrors, bindingErrors, omissions: [...new Set([...omissions, ...limitations, ...(bindingErrors ? ["binding-diagnostic"] : [])])] };
  });
  if (coverage.length !== files.size || new Set(coverage.map(file => file.fileId)).size !== files.size) throw new Error("语义覆盖缺失或重复");
  return { nodes, edges, unresolved, files: coverage, tool, limitations };
}
