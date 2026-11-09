/**
 * Node 与固定语言助手共用的长度帧协议；正文可以包含换行和多字节字符。
 * 此处只编码/解码数据，不能执行数据中的命令，也不将反序列化当成来源认证。
 */
import { hash } from "./paths";
import type { SemanticAnchor, SemanticEdge, SemanticNode } from "./semantic-types";

export const JAVA_SEMANTIC_PROVIDER = "java-jdk-semantic";
export const JAVA_SEMANTIC_VERSION = "java-jdk-semantic-v1";
export const PYTHON_SEMANTIC_PROVIDER = "python-ast-semantic";
export const PYTHON_SEMANTIC_VERSION = "python-ast-semantic-v1";

/**
 * 用 UTF-8 字节数编码一帧；JS string.length 是 UTF-16 单位，不能用于网络／进程字节预算。
 * @param value 可 JSON 序列化的 DTO。
 * @param limit 包含 9 字节头部的总上限。
 * @returns 一次输入帧，适用于现有 exec.run 的 stdin 字符串接口。
 * @throws 实际字节超过预算时在启动助手前失败。
 */
export function encodeSemanticFrame(value: unknown, limit: number): string {
  const text = JSON.stringify(value);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes + 9 > limit) throw new Error("语义助手输入超过字节预算");
  return bytes.toString(16).padStart(8, "0") + "\n" + text;
}

/**
 * 解码唯一完整帧；拒绝 BOM、多帧、截断、尾随输出与无效 UTF-8。
 * @param text 子进程 stdout，或测试提供的原始 Buffer。
 * @param limit 本轮允许的输出总字节。
 * @returns unknown，后续必须验证协议字段和来源，而不是直接 as 成业务类型。
 */
export function decodeSemanticFrame(text: string | Buffer, limit: number): unknown {
  const bytes = Buffer.isBuffer(text) ? text : Buffer.from(text, "utf8");
  if (bytes.length > limit || bytes.length < 10 || !/^[a-f0-9]{8}\n$/.test(bytes.subarray(0, 9).toString("ascii"))) {
    throw new Error("语义助手响应帧头或容量无效");
  }
  const length = Number.parseInt(bytes.subarray(0, 8).toString("ascii"), 16);
  if (length !== bytes.length - 9) throw new Error("语义助手响应截断或包含额外输出");
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(9))) as unknown; }
  catch { throw new Error("语义助手响应不是有效 UTF-8 JSON"); }
}

/** 声明 ID 绑定位置和签名；不承诺跨重命名永久稳定。 */
export function semanticNodeId(projectId: string, node: Omit<SemanticNode, "id">): string {
  return hash(JSON.stringify([projectId, node.language, node.kind, node.name, node.qualifiedName, node.signature, node.scopeId, node.source]));
}

/** 边 ID 包含精确调用点，保留同一行多个调用。 */
export function semanticEdgeId(edge: Omit<SemanticEdge, "id">): string {
  return hash(JSON.stringify([edge.kind, edge.from, edge.to, edge.origin, edge.targetAnchor, edge.resolution, edge.provider, edge.ruleId, edge.assumptions]));
}

/** Java 和 JS/TS 均使用 UTF-16 offset；此处仅构造统一来源，实际范围仍须由读取器验证。 */
export function semanticAnchor(fileId: string, contentHash: string, startLine: number, endLine: number,
  startColumn = 1, endColumn = 1): SemanticAnchor {
  return { fileId, contentHash, startLine, startColumn, endLine, endColumn };
}
