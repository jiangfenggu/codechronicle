/**
 * 门禁 5：Java 声明级结构校验（AST 近似）。
 *
 * ★ 定位（来自评审结论）：
 *   先做「结构校验」，不做「AST 自动合并」。
 *   行集合门禁（门禁 2）能发现丢行，但发现不了：
 *     · 方法整体被删（只要行还零散出现在别处）
 *     · 大括号重排后缩进变化导致的行级误判
 *   声明级校验按「类型 / 方法 / 字段」比对，正好补这一层。
 *
 * ★ 为什么是近似而不是真 AST：
 *   本工具运行在 Windows + Node 且不引入第三方依赖，
 *   因此实现一个跳过字符串、注释并按括号深度扫描的轻量声明提取器。
 *   它宁可漏报也不误报，且所有结论都能在门禁详情里回溯。
 */

export type JavaDeclarationKind = "type" | "method" | "field";

export interface JavaDeclarations {
  /** 声明键（kind:signature） → 出现次数 */
  counts: Map<string, number>;
  /** 解析是否可信（括号不平衡时降级为不可信） */
  trustworthy: boolean;
  detail: string;
}

const KEYWORDS = new Set([
  "if", "for", "while", "switch", "catch", "return", "new", "else", "do", "try",
  "synchronized", "super", "this", "assert", "throw", "case", "break", "continue",
  "default", "instanceof", "yield", "record", "class", "interface", "enum",
]);

/** 去掉注释与字符串/字符字面量，避免把其中的括号与标识符当代码 */
export function stripJavaNoise(text: string): { code: string; balanced: boolean } {
  let out = "";
  let i = 0;
  let depth = 0;
  let inLine = false;
  let inBlock = false;
  let inStr = false;
  let inChar = false;
  while (i < text.length) {
    const c = text[i] as string;
    const n = text[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += "\n";
      }
      i++;
      continue;
    }
    if (inBlock) {
      if (c === "*" && n === "/") {
        inBlock = false;
        i += 2;
        continue;
      }
      if (c === "\n") out += "\n";
      i++;
      continue;
    }
    if (inStr || inChar) {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if ((inStr && c === '"') || (inChar && c === "'")) {
        inStr = false;
        inChar = false;
      } else if (c === "\n") {
        // 未闭合字符串：按源码换行处理，避免吞掉整份文件
        inStr = false;
        inChar = false;
        out += "\n";
      }
      i++;
      continue;
    }
    if (c === "/" && n === "/") {
      inLine = true;
      i += 2;
      continue;
    }
    if (c === "/" && n === "*") {
      inBlock = true;
      i += 2;
      continue;
    }
    if (c === '"') {
      inStr = true;
      i++;
      continue;
    }
    if (c === "'") {
      inChar = true;
      i++;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    out += c;
    i++;
  }
  return { code: out, balanced: depth === 0 };
}

function matchingParen(code: string, open: number): number {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const ch = code[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * 提取 Java 声明。
 *
 * 声明键设计成「只看结构，不看排版」：
 *   type:类名        method:方法名/参数个数        field:字段名
 * 这样缩进、换行、注解变化不会造成假差异，而增删声明一定会被发现。
 */
export function javaDeclarations(text: string): JavaDeclarations {
  const { code, balanced } = stripJavaNoise(text);
  const counts = new Map<string, number>();
  const add = (key: string): void => {
    counts.set(key, (counts.get(key) ?? 0) + 1);
  };

  // ---- 类型声明
  for (const m of code.matchAll(/\b(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/g)) {
    add(`type:${m[1]}`);
  }

  // ---- 方法声明：标识符 + ( ... ) 后紧跟 { 或 ;
  for (let i = 0; i < code.length; i++) {
    if (code[i] !== "(") continue;
    let j = i - 1;
    while (j >= 0 && /\s/.test(code[j] as string)) j--;
    let end = j;
    while (j >= 0 && /[\w$]/.test(code[j] as string)) j--;
    const name = code.slice(j + 1, end + 1);
    if (name === "" || KEYWORDS.has(name)) continue;
    // 构造调用（new Xxx( ) 或 变量.方法( ) 或 方法( ) 作为普通调用）需要判上下文：
    // 取前一非空字符，若为 '.'（成员调用）或 '=' 等表达式上下文则跳过。
    let k = j;
    while (k >= 0 && /\s/.test(code[k] as string)) k--;
    const prev = code[k];
    if (prev === "." || prev === "=" || prev === "," || prev === "&&" || prev === "||" || prev === "(" || prev === "return") continue;
    const close = matchingParen(code, i);
    if (close === -1) continue;
    let after = close + 1;
    while (after < code.length && /\s/.test(code[after] as string)) after++;
    // 跳过 throws 子句
    if (code.startsWith("throws", after)) {
      while (after < code.length && code[after] !== "{" && code[after] !== ";") after++;
    }
    const nextChar = code[after];
    if (nextChar !== "{" && nextChar !== ";") continue;
    const params = code.slice(i + 1, close).trim();
    const arity = params === "" ? 0 : params.split(",").length;
    add(`method:${name}/${arity}`);
  }

  // ---- 字段声明：类体内的 `类型 名称;` 或 `类型 名称 = ...;`
  for (const stmt of code.split(/[;{}]/)) {
    const s = stmt.trim();
    if (s === "" || s.includes("(")) continue;
    const m = /^(?:(?:public|protected|private|static|final|transient|volatile|readonly)\s+)*([A-Za-z_][\w.<>,?\[\]]*)\s+([A-Za-z_]\w*)\s*(?:=.*)?$/.exec(s);
    if (!m) continue;
    if (KEYWORDS.has(m[1] as string)) continue;
    add(`field:${m[2]}`);
  }

  return {
    counts,
    trustworthy: balanced,
    detail: balanced ? "括号平衡，声明提取可信" : "括号不平衡，声明提取降级（仅作参考）",
  };
}

export interface AstGateResult {
  pass: boolean;
  missing: string[];
  /** 结果中出现次数超过双方任何一侧的声明（如重复字段/重复方法） */
  duplicated: string[];
  detail: string;
}

function missingByCount(required: Map<string, number>, actual: Map<string, number>): string[] {
  const have = new Map(actual);
  const missing: string[] = [];
  for (const [key, n] of required) {
    const got = have.get(key) ?? 0;
    if (got >= n) have.set(key, got - n);
    else missing.push(key);
  }
  return missing;
}

/**
 * 找出「结果比双方任何一侧都多」的声明。
 *
 * ★ 这一步是实测发现的真实缺陷补丁：
 *   当隔离合并的合并基线（快照提交的父）落后于某一侧时，
 *   “双方把同一行改成不同值”会被判成「双方纯新增」，
 *   并集合并会把同一个字段写两遍：
 *       private String state = "2";
 *       private String state = "3";
 *   这在 Java 中是编译错误，而原先五道门禁全部放过。
 *   合并绝不应该凭空多出一个声明，因此只要出现该情况就直接否决。
 */
export function duplicateDeclarations(
  base: string,
  remote: string,
  local: string,
  merged: string,
): string[] {
  const b = javaDeclarations(base).counts;
  const r = javaDeclarations(remote).counts;
  const l = javaDeclarations(local).counts;
  const m = javaDeclarations(merged).counts;
  const out: string[] = [];
  for (const [key, n] of m) {
    const allowed = Math.max(b.get(key) ?? 0, r.get(key) ?? 0, l.get(key) ?? 0);
    if (n > allowed) out.push(`${key}×${n}(最多允许 ${allowed})`);
  }
  return out;
}

/**
 * 声明级门禁。
 *
 * 要求（与门禁 2 同思路：独立计算，不采信 AI 自述）：
 *   1. base 中双方都没删的声明必须仍在结果里（防整体删除）；
 *   2. 远端新增的声明必须在结果里；
 *   3. 本地新增的声明必须在结果里。
 * 解析不可信（括号不平衡）时直接不通过 —— 宁可不落盘。
 */
export function gateAstDeclarations(
  base: string,
  remote: string,
  local: string,
  merged: string,
): AstGateResult {
  const b = javaDeclarations(base);
  const r = javaDeclarations(remote);
  const l = javaDeclarations(local);
  const m = javaDeclarations(merged);

  if (!b.trustworthy || !r.trustworthy || !l.trustworthy || !m.trustworthy) {
    return {
      pass: false,
      missing: [],
      duplicated: [],
      detail: `声明解析不可信：base=${b.trustworthy} remote=${r.trustworthy} local=${l.trustworthy} merged=${m.trustworthy}`,
    };
  }

  const removedByRemote = missingByCount(b.counts, r.counts);
  const removedByLocal = missingByCount(b.counts, l.counts);
  const removedSet = new Set([...removedByRemote, ...removedByLocal]);

  const commonBase = new Map<string, number>();
  for (const [key, n] of b.counts) if (!removedSet.has(key)) commonBase.set(key, n);

  const remoteAdded = missingByCount(r.counts, b.counts);
  const localAdded = missingByCount(l.counts, b.counts);
  const addedRemoteRequired = new Map<string, number>();
  for (const key of remoteAdded) addedRemoteRequired.set(key, (addedRemoteRequired.get(key) ?? 0) + 1);
  const addedLocalRequired = new Map<string, number>();
  for (const key of localAdded) addedLocalRequired.set(key, (addedLocalRequired.get(key) ?? 0) + 1);

  const missingBase = missingByCount(commonBase, m.counts);
  const missingRemote = missingByCount(addedRemoteRequired, m.counts);
  const missingLocal = missingByCount(addedLocalRequired, m.counts);

  const missing = [...new Set([...missingBase, ...missingRemote, ...missingLocal])];
  const duplicated = duplicateDeclarations(base, remote, local, merged);

  if (missing.length === 0 && duplicated.length === 0) {
    return {
      pass: true,
      missing: [],
      duplicated: [],
      detail: `声明完整（公共 ${commonBase.size} / 远端新增 ${addedRemoteRequired.size} / 本地新增 ${addedLocalRequired.size}）`,
    };
  }

  const problems: string[] = [];
  if (missing.length > 0) {
    problems.push(`声明缺失 ${missing.length} 项：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " …" : ""}`);
  }
  if (duplicated.length > 0) {
    problems.push(
      `声明重复超出双方：${duplicated.slice(0, 5).join(", ")}`,
    );
  }
  return { pass: false, missing, duplicated, detail: problems.join("；") };
}
