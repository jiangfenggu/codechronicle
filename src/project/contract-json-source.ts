/**
 * 严格 JSON 位置解析。JSON.parse 会覆盖重复键，通用 TS JSON AST 接受注释/尾逗号，
 * 因此使用固定有界递归下降解析器，保留解码键和精确 UTF-16 范围；不执行对象构造或 reviver。
 */
import type { ContractJsonNode } from "./contract-types";
export const jsonPointerPart = (key: string): string => key.replaceAll("~", "~0").replaceAll("/", "~1");
/**
 * 解析一个严格 JSON 文档并索引全部 JSON Pointer。允许 __proto__ 作为普通 Map 键。
 * @param text 原始已索引 UTF-8 解码文本；不去 BOM、不归一化换行，避免来源位置偏移。
 * @param maxNodes 节点预算；每个标量/数组/对象均计数。
 * @param maxDepth 最大嵌套深度，避免递归栈和别名展开耗尽资源。
 * @throws 重复解码键、无效数值/转义、注释/尾逗号、预算或尾随资料时拒绝整份文件。
 */
export function parseContractJson(text: string, maxNodes: number, maxDepth: number, onNode?: () => void) {
  if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 128)
    throw new Error("json-budget");
  let position = 0, count = 0;
  const byPointer = new Map<string, ContractJsonNode>();
  const whitespace = () => {
    while (/[ \t\r\n]/.test(text[position] ?? "x"))
      position++;
  };
  const string = () => {
    const start = position;
    if (text[position++] !== '"')
      throw new Error("json-string");
    let closed = false;
    while (position < text.length) {
      const ch = text[position++]!;
      if (ch === '"') {
        closed = true;
        break;
      }
      if (ch.charCodeAt(0) < 32)
        throw new Error("json-control");
      if (ch === '\\') {
        const escaped = text[position++];
        if (escaped === 'u') {
          if (!/^[a-fA-F0-9]{4}$/.test(text.slice(position, position + 4)))
            throw new Error("json-unicode");
          position += 4;
        }
        else if (!escaped || !'"\\/bfnrt'.includes(escaped))
          throw new Error("json-escape");
      }
    }
    if (!closed)
      throw new Error("json-unclosed-string");
    const value = JSON.parse(text.slice(start, position)) as string;
    // 拒绝孤立代理项，避免一个键在不同语言运行时被不同方式解码。
    if (/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value))
      throw new Error("json-surrogate");
    return value;
  };
  const parse = (pointer: string, depth: number): ContractJsonNode => {
    whitespace();
    onNode?.();
    if (++count > maxNodes || depth > maxDepth)
      throw new Error("json-budget");
    const start = position, ch = text[position];
    let node: ContractJsonNode;
    if (ch === "{") {
      position++;
      const properties = new Map<string, {
        keyStart: number;
        keyEnd: number;
        value: ContractJsonNode;
      }>();
      whitespace();
      if (text[position] !== "}")
        for (;;) {
          whitespace();
          const keyStart = position, key = string(), keyEnd = position;
          if (properties.has(key))
            throw new Error("json-duplicate-key");
          whitespace();
          if (text[position++] !== ":")
            throw new Error("json-colon");
          properties.set(key, { keyStart, keyEnd, value: parse(`${pointer}/${jsonPointerPart(key)}`, depth + 1) });
          whitespace();
          if (text[position] === "}")
            break;
          if (text[position++] !== ",")
            throw new Error("json-object-separator");
        }
      if (text[position++] !== "}")
        throw new Error("json-object-end");
      node = { kind: "object", start, end: position, pointer, properties };
    }
    else if (ch === "[") {
      position++;
      const items: ContractJsonNode[] = [];
      whitespace();
      if (text[position] !== "]")
        for (;;) {
          items.push(parse(`${pointer}/${items.length}`, depth + 1));
          whitespace();
          if (text[position] === "]")
            break;
          if (text[position++] !== ",")
            throw new Error("json-array-separator");
        }
      if (text[position++] !== "]")
        throw new Error("json-array-end");
      node = { kind: "array", start, end: position, pointer, items };
    }
    else if (ch === '"')
      node = { kind: "string", start, end: 0, pointer, scalar: string() };
    else if (text.startsWith("true", position) || text.startsWith("false", position)) {
      const value = text.startsWith("true", position);
      position += value ? 4 : 5;
      node = { kind: "boolean", start, end: position, pointer, scalar: value };
    }
    else if (text.startsWith("null", position)) {
      position += 4;
      node = { kind: "null", start, end: position, pointer, scalar: null };
    }
    else {
      const match = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
      match.lastIndex = position;
      const token = match.exec(text);
      if (!token)
        throw new Error("json-token");
      position += token[0].length;
      const value = Number(token[0]);
      if (!Number.isFinite(value))
        throw new Error("json-number");
      if (Number.isInteger(value) && !Number.isSafeInteger(value))
        throw new Error("json-integer-precision-unsupported");
      node = { kind: "number", start, end: position, pointer, scalar: value };
    }
    node.end = position;
    byPointer.set(pointer, node);
    return node;
  };
  const root = parse("", 0);
  whitespace();
  if (position !== text.length)
    throw new Error("json-trailing-data");
  return { root, byPointer, count };
}
/** 属性不存在返回 undefined，与 JSON null 明确区分。 */
export function jsonProperty(node: ContractJsonNode | undefined, key: string): ContractJsonNode | undefined { return node?.kind === "object" ? node.properties!.get(key)?.value : undefined; }
