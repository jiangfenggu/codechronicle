/**
 * 统一源码位置转换，供 Java、Python 和缓存校验共用。
 * Java/JS offset 采用 UTF-16，Python AST 采用 UTF-8 字节列；只有显式转换后才能比较同一锚点。
 */
import type { SourceFile } from "./types";
import type { SemanticAnchor, SemanticRange } from "./semantic-types";

/** WeakMap 不阻止索引被垃圾回收；每份正文只扫描一次换行，避免每条边重新扫描整个文件。 */
const maps = new WeakMap<SourceFile, { text: string; starts: number[]; lengths: number[] }>();

function lineMap(source: SourceFile) {
  const prior = maps.get(source);
  if (prior?.text === source.text) return prior;
  const starts = [0], lengths: number[] = [];
  for (const match of source.text.matchAll(/\r\n|\r|\n/g)) {
    lengths.push(match.index - starts.at(-1)!);
    starts.push(match.index + match[0].length);
  }
  lengths.push(source.text.length - starts.at(-1)!);
  const value = { text: source.text, starts, lengths };
  maps.set(source, value);
  return value;
}

/** 字符边界校验；不能把 Unicode 代理对或 CRLF 拆成两半。 */
function validOffset(text: string, offset: number): boolean {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) return false;
  if (offset === 0 || offset === text.length) return true;
  return !(text[offset - 1] === "\r" && text[offset] === "\n") &&
    !(/[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset]!));
}

/**
 * 将 UTF-16 offset 转为一基行列，结束坐标不包含终点。
 * @param source 原始已索引文本。
 * @param start 包含起点。
 * @param end 不包含终点。
 * @returns 附带原文件摘要的锚点，查询复杂度为 O(log 行数)。
 * @throws 越界、倒序或截断 Unicode/CRLF 时拒绝。
 */
export function semanticOffsetAnchor(source: SourceFile, start: number, end: number): SemanticAnchor {
  if (!validOffset(source.text, start) || !validOffset(source.text, end) || end < start) throw new Error("语义位置越界或拆开了 UTF-16 字符/换行");
  const { starts, lengths } = lineMap(source);
  const position = (offset: number) => {
    let low = 0, high = starts.length - 1;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (starts[middle]! <= offset) low = middle; else high = middle - 1;
    }
    const column = offset - starts[low]! + 1;
    if (column > lengths[low]! + 1) throw new Error("语义位置落在换行内部");
    return { line: low + 1, column };
  };
  const left = position(start), right = position(end);
  return { fileId: source.id, contentHash: source.hash, startLine: left.line, startColumn: left.column,
    endLine: right.line, endColumn: right.column };
}

/**
 * 核对序列化坐标并定位回原文。与 offset→anchor 共用边界规则，缓存不能自报合法行号。
 * @param source 当前原文。
 * @param range 未信任的行列值；调用方还须检查对象字段和文件摘要。
 * @returns 完整原文片段；异常交给缓存读取器转为 invalid。
 */
export function semanticRangeText(source: SourceFile, range: SemanticRange): string {
  const { starts, lengths } = lineMap(source);
  const offset = (line: number, column: number): number => {
    if (!Number.isSafeInteger(line) || !Number.isSafeInteger(column) || line < 1 || line > starts.length ||
      column < 1 || column > lengths[line - 1]! + 1) throw new Error("语义行列越界");
    return starts[line - 1]! + column - 1;
  };
  const start = offset(range.startLine, range.startColumn), end = offset(range.endLine, range.endColumn);
  semanticOffsetAnchor(source, start, end);
  return source.text.slice(start, end);
}

/** 判断内层锚点是否落在所属声明中；同文件与摘要是必要前提。 */
export function semanticContains(parent: SemanticAnchor, child: SemanticAnchor): boolean {
  const before = (line: number, column: number, otherLine: number, otherColumn: number) => line < otherLine || line === otherLine && column <= otherColumn;
  return parent.fileId === child.fileId && parent.contentHash === child.contentHash &&
    before(parent.startLine, parent.startColumn, child.startLine, child.startColumn) &&
    before(child.endLine, child.endColumn, parent.endLine, parent.endColumn);
}
