/** 固定Java事实的共用校验边界：消息与HTTP使用同一来源和表达式规范。 */
import { semanticOffsetAnchor, semanticContains } from "./semantic-source";
import type { SourceFile } from "./types";
import type { JavaContractSource, JavaContractExpression } from "./contract-java-types";
export const javaFactObject = (raw: unknown, names: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== names.sort().join(","))
    throw new Error("Java 契约事实字段不完整或未知");
  return raw as Record<string, unknown>;
};
export const javaFactText = (raw: unknown, limit = 4000): string => { if (typeof raw !== "string" || raw.length > limit || raw.includes("\0"))
  throw new Error("Java 契约文本字段无效"); return raw; };
export const javaFactList = (raw: unknown, max: number): unknown[] => { if (!Array.isArray(raw) || raw.length > max)
  throw new Error("Java 契约列表超预算"); return raw; };
export const javaFactStrings = (raw: unknown, max = 1000) => javaFactList(raw, max).map(item => javaFactText(item));

/**
 * 构造一个有界校验上下文；类似Java中持有共享计数器的Validator实例。
 * interface只约束编译期，JSON中的类型、范围和递归子项仍逐项核对。
 * accountNode用于整批上层计量，旧调用省略时保持原节点预算；失败不返还额度。
 */
export function javaFactValidator(files: SourceFile[], repository: string, maxNodes: number, maxDepth: number, accountNode?: () => void) {
  const byId = new Map(files.map(file => [file.id, file]));
  let nodes = 0;
  const source = (row: Record<string, unknown>): JavaContractSource => {
    accountNode?.();
    if (++nodes > maxNodes)
      throw new Error("Java 契约事实节点超预算");
    const file = byId.get(javaFactText(row.fileId));
    if (!file || file.repo !== repository || !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end) || Number(row.end) <= Number(row.start))
      throw new Error("Java 契约来源越界");
    return { ...semanticOffsetAnchor(file, Number(row.start), Number(row.end)), start: Number(row.start), end: Number(row.end) };
  };
  const expr = (raw: unknown, parent: JavaContractSource, depth = 0): JavaContractExpression => {
    if (depth > maxDepth)
      throw new Error("Java 契约表达式过深");
    const row = javaFactObject(raw, ["fileId", "start", "end", "kind", "value", "children"]), anchor = source(row);
    if (!semanticContains(parent, anchor) || !["string", "boolean", "number", "name", "concat", "group", "array", "unknown"].includes(String(row.kind)))
      throw new Error("Java 契约表达式无效");
    const kind = row.kind as JavaContractExpression["kind"], children = javaFactList(row.children, maxNodes).map(child => expr(child, anchor, depth + 1));
    if (kind === "boolean" ? typeof row.value !== "boolean" : ["string", "number", "name"].includes(kind) ? typeof row.value !== "string" : row.value !== null)
      throw new Error("Java 契约表达式值无效");
    if (kind === "concat" ? children.length !== 2 : kind === "group" ? children.length !== 1 : kind !== "array" && children.length !== 0)
      throw new Error("Java 契约表达式子项无效");
    if (typeof row.value === "string")
      javaFactText(row.value, 32000);
    return { source: anchor, kind, value: row.value as string | boolean | null, children };
  };

  return { source, expression: expr };
}
