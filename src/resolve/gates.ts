/**
 * 四道门禁 —— P3 的核心安全设计。
 *
 * ★ 门禁 2 是最重要的一道：它把"AI 说它保留了"变成"机械验证它确实保留了"。
 *
 * 设计要点（来自方案评审）：
 *   1. 绝不完全采信 AI 自述。AI 自报的 KEPT_* 只作为辅助参考，
 *      主控必须【独立计算】base→remote / base→local 的新增行集合再比对。
 *   2. 门禁 1/2 必须是机械的。如果连"你的代码有没有被吃掉"都交给 AI 判断，
 *      就失去了纠错能力。
 *   3. 任一门禁不过 → 整个文件不落盘，走还原路径。
 *
 * ★ 对抗性测试发现并修复的漏洞（记录在案，防止回退）：
 *      原版门禁 2 只检查「双方新增行在不在」，
 *      而 AI 把 base 里【原有】的行删掉时，两边新增行仍全在 → 漏拦。
 *      修复：增加对 base 公共内容的校验（g2bBasePreserved）。
 *      同时把括号检查从「计数」改为「配对」（计数无法发现 }} 这种多余闭合）。
 *
 * 本模块是纯函数，便于单测与对抗性测试。
 */

import type { Confidence, ConflictClassification, GateResults } from "../types";
import { addedLines, fileTypeOf, normLine, splitLines } from "./classify";
import { inspectConflictLanguage } from "../languages/conflict-providers";

// ---------------------------------------------------------------- 门禁 1

const MARKER_RE = /^(<<<<<<<|=======|>>>>>>>)/m;

/** 门禁 1：结果里不得残留冲突标记 */
export function gate1NoMarkers(content: string): { pass: boolean; detail: string } {
  const hit = MARKER_RE.exec(content);
  if (hit) {
    const idx = hit.index;
    const around = content.slice(Math.max(0, idx - 40), idx + 60).replace(/\r?\n/g, "⏎");
    return { pass: false, detail: `残留冲突标记「${hit[0]}」，位置附近：…${around}…` };
  }
  return { pass: true, detail: "无冲突标记残留" };
}

// ---------------------------------------------------------------- 门禁 2

export interface Gate2Options {
  /** AI 声称保留的远端新增行（仅作辅助，不作为判据） */
  aiClaimedRemote?: string[];
  /** AI 声称保留的本地新增行（仅作辅助） */
  aiClaimedLocal?: string[];
}

/**
 * 门禁 2：双方新增行必须逐行出现在结果中。
 *
 * ★ 独立计算，不采信 AI 自述：
 *    - requiredRemote = addedLines(base, remote)   ← 主控自己算
 *    - requiredLocal  = addedLines(base, local)    ← 主控自己算
 *    - 然后逐行在结果里找
 *
 * ★ 同时校验 base 原有内容未被吃掉（对抗性测试发现的漏洞）：
 *    「base 的公共行」= base 中既未被远端删、也未被本地删的行。
 *    这些行必须出现在结果里，否则说明有人把原有代码删了。
 *
 * AI 的 claimed 列表只用来做**额外**检查：如果它声称保留了一些行，
 * 那这些行也必须真的在结果里（防止 AI 虚报）。
 */
export function gate2BothSidesPresent(
  base: string,
  remote: string,
  local: string,
  merged: string,
  opts: Gate2Options = {},
): {
  pass: boolean;
  missingRemote: string[];
  missingLocal: string[];
  missingBase: string[];
  detail: string;
} {
  const baseLines = splitLines(base);
  const remoteAdded = addedLines(baseLines, splitLines(remote));
  const localAdded = addedLines(baseLines, splitLines(local));

  const mergedLines = splitLines(merged).map(normLine).filter((x) => x !== "");
  const mergedSet = new Set(mergedLines);
  // 分别按出现次数校验双方。相同新增行可由结果中的同一行同时满足，
  // 但任一侧新增了两次而结果只保留一次时会被拦截。
  const missingRemote = missingByCount(remoteAdded, mergedLines);
  const missingLocal = missingByCount(localAdded, mergedLines);

  // ---- base 公共内容校验
  // base 的行中，若两边都还保留（未删），则结果里必须也有
  const removedByRemote = new Set(addedLines(splitLines(remote), baseLines).map(normLine));
  const removedByLocal = new Set(addedLines(splitLines(local), baseLines).map(normLine));
  const baseCommon = uniq(baseLines.map(normLine).filter((x) => x !== ""))
    .filter((ln) => !removedByRemote.has(ln) && !removedByLocal.has(ln));
  const missingBase = baseCommon.filter((ln) => !mergedSet.has(ln));

  // AI 虚报检查：声称保留但结果里没有
  const lyingRemote = (opts.aiClaimedRemote ?? [])
    .map(normLine)
    .filter((x) => x !== "" && !mergedSet.has(x));
  const lyingLocal = (opts.aiClaimedLocal ?? [])
    .map(normLine)
    .filter((x) => x !== "" && !mergedSet.has(x));

  const problems: string[] = [];
  if (missingRemote.length > 0) {
    problems.push(`远端新增行缺失 ${missingRemote.length} 行：${preview(missingRemote)}`);
  }
  if (missingLocal.length > 0) {
    problems.push(`本地新增行缺失 ${missingLocal.length} 行：${preview(missingLocal)}`);
  }
  if (missingBase.length > 0) {
    problems.push(`原有内容被吃掉 ${missingBase.length} 行：${preview(missingBase)}`);
  }
  if (lyingRemote.length > 0) {
    problems.push(`AI 声称保留但实际缺失（远端）${lyingRemote.length} 行：${preview(lyingRemote)}`);
  }
  if (lyingLocal.length > 0) {
    problems.push(`AI 声称保留但实际缺失（本地）${lyingLocal.length} 行：${preview(lyingLocal)}`);
  }

  const pass =
    missingRemote.length === 0 &&
    missingLocal.length === 0 &&
    missingBase.length === 0 &&
    lyingRemote.length === 0 &&
    lyingLocal.length === 0;

  return {
    pass,
    missingRemote,
    missingLocal,
    missingBase,
    detail: pass
      ? `双方新增行与原有内容均在（远端 +${uniq(remoteAdded).length} / 本地 +${uniq(localAdded).length} / 公共 ${baseCommon.length}）`
      : problems.join("；"),
  };
}

function counts(a: string[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const raw of a) {
    const x = normLine(raw);
    if (x !== "") out.set(x, (out.get(x) ?? 0) + 1);
  }
  return out;
}

function missingByCount(required: string[], actual: string[]): string[] {
  const have = counts(actual);
  const missing: string[] = [];
  for (const raw of required) {
    const x = normLine(raw);
    const n = have.get(x) ?? 0;
    if (n > 0) have.set(x, n - 1);
    else if (x !== "") missing.push(x);
  }
  return missing;
}

function uniq(a: string[]): string[] {
  return [...new Set(a)];
}

function preview(a: string[], n = 3): string {
  return a.slice(0, n).map((x) => `「${x.slice(0, 40)}」`).join(" ") + (a.length > n ? " …" : "");
}

// ---------------------------------------------------------------- 门禁 3

/**
 * 门禁 3：结构检查（★ 不做 Java 编译 —— 见 docs/09 第 7.3 节）。
 *
 * 检查项：
 *   - 非空
 *   - 括号配对（{} () []）
 *   - 长度异常（结果比两边都短很多 → 可疑）
 *   - 按文件类型：XML 标签配对 / properties 键重复
 */
export function gate3Structure(
  classification: ConflictClassification,
  remote: string,
  local: string,
  merged: string,
): { pass: boolean; checks: { name: string; pass: boolean; detail: string }[] } {
  const checks: { name: string; pass: boolean; detail: string }[] = [];

  // 1) 非空
  const nonEmpty = merged.trim() !== "";
  checks.push({
    name: "非空",
    pass: nonEmpty,
    detail: nonEmpty ? `结果 ${merged.length} 字符` : "结果为空",
  });
  if (!nonEmpty) return { pass: false, checks };

  // 2) 长度异常：结果比两边都短 30% 以上 → 可能丢内容
  const maxLen = Math.max(remote.length, local.length);
  const lenOk = merged.length >= maxLen * 0.7;
  checks.push({
    name: "长度合理",
    pass: lenOk,
    detail: `结果 ${merged.length} / 较长边 ${maxLen}`,
  });

  // 3) 括号配对（对 java/xml 有意义）
  //
  // ★ 对抗性测试发现的漏洞：
  //   原实现只数「左括号个数 == 右括号个数」，
  //   而 `}}`（多余闭合）与 `{}`（正常）计数完全相同 → 漏拦。
  //   修复：改为真正的栈式配对检查。
  const ft = fileTypeOf(classification.file);
  if (ft === "java" || ft === "xml") {
    const deep = checkBracketPairing(merged);
    checks.push({ name: "括号配对", pass: deep.pass, detail: deep.detail });

    // 括号不应为负（出现未匹配的闭合）——栈式检查已覆盖，这里额外计数提示
    for (const [name, open, close] of [["{}", "{", "}"], ["()", "(", ")"], ["[]", "[", "]"]] as [string, string, string][]) {
      const o = countChar(merged, open);
      const c = countChar(merged, close);
      checks.push({
        name: `括号计数 ${name}`,
        pass: o === c,
        detail: `${open}=${o} ${close}=${c}`,
      });
    }
  }

  // 4) XML：标签配对（简易）
  if (ft === "xml") {
    const xml = checkXmlTags(merged);
    checks.push({ name: "XML 标签配对", pass: xml.pass, detail: xml.detail });
  }

  // 5) properties：重复键
  if (ft === "properties" || ft === "i18n") {
    const dup = checkDuplicateKeys(merged);
    checks.push({ name: "无重复键", pass: dup.pass, detail: dup.detail });
  }

  return { pass: checks.every((c) => c.pass), checks };
}

function countChar(s: string, ch: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) if (s[i] === ch) n++;
  return n;
}

/**
 * 栈式括号配对检查。
 *
 * 跳过字符串字面量与注释中的括号（避免误报），
 * 并检测「闭合符比开启符多」这种计数检查发现不了的情况。
 */
function checkBracketPairing(text: string): { pass: boolean; detail: string } {
  const openers = "{([";
  const match: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
  const stack: { ch: string; line: number }[] = [];
  let line = 1;
  let inLineComment = false;
  let inBlockComment = false;
  let inStr: string | null = null;

  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    const next = text[i + 1];

    if (c === "\n") {
      line++;
      inLineComment = false;
      continue;
    }
    if (inLineComment) continue;
    if (inBlockComment) {
      if (c === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr !== null) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    // 开启字符串
    if (c === '"' || c === "'") {
      inStr = c;
      continue;
    }
    // 开启注释
    if (c === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    if (openers.includes(c)) {
      stack.push({ ch: c, line });
    } else if (c in match) {
      const top = stack.pop();
      if (top === undefined || top.ch !== match[c]) {
        return {
          pass: false,
          detail: `第 ${line} 行出现多余或不匹配的「${c}」`,
        };
      }
    }
  }
  if (stack.length > 0) {
    const last = stack[stack.length - 1] as { ch: string; line: number };
    return { pass: false, detail: `第 ${last.line} 行的「${last.ch}」未闭合（共 ${stack.length} 个未闭合）` };
  }
  return { pass: true, detail: "括号配对正常" };
}

/** 简易 XML 标签配对检查（忽略自闭合与注释） */
function checkXmlTags(text: string): { pass: boolean; detail: string } {
  const stack: string[] = [];
  const tagRe = /<\/?([A-Za-z_][\w.\-:]*)([^>]*?)(\/?)>/g;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = tagRe.exec(text)) !== null) {
    // 跳过注释内的内容
    const before = text.slice(0, m.index);
    const lastCommentOpen = before.lastIndexOf("<!--");
    const lastCommentClose = before.lastIndexOf("-->");
    if (lastCommentOpen > lastCommentClose) continue;

    const full = m[0];
    const name = m[1] as string;
    const selfClose = m[3] === "/" || full.startsWith("<?") || full.startsWith("<!");
    if (selfClose) continue;
    if (full.startsWith("</")) {
      const top = stack.pop();
      if (top !== name) {
        return {
          pass: false,
          detail: `关闭标签 </${name}> 与期望 </${top ?? "?"}> 不匹配（第 ${i + 1} 个标签）`,
        };
      }
    } else {
      stack.push(name);
    }
    i++;
  }
  if (stack.length > 0) {
    return { pass: false, detail: `未闭合标签：${stack.slice(-3).join(", ")}` };
  }
  return { pass: true, detail: "标签配对正常" };
}

/** properties 重复键检查 */
function checkDuplicateKeys(text: string): { pass: boolean; detail: string } {
  const seen = new Map<string, number>();
  for (const raw of splitLines(text)) {
    const ln = raw.trim();
    if (ln === "" || ln.startsWith("#") || ln.startsWith("!")) continue;
    const eq = ln.indexOf("=");
    const colon = ln.indexOf(":");
    const idx = eq === -1 ? colon : colon === -1 ? eq : Math.min(eq, colon);
    if (idx <= 0) continue;
    const k = ln.slice(0, idx).trim();
    seen.set(k, (seen.get(k) ?? 0) + 1);
  }
  const dups = [...seen.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  return dups.length === 0
    ? { pass: true, detail: "无重复键" }
    : { pass: false, detail: `重复键 ${dups.length} 个：${dups.slice(0, 5).join(", ")}` };
}

// ---------------------------------------------------------------- 门禁 4

/** 门禁 4：置信度必须是 high */
export function gate4Confidence(c: Confidence | null): { pass: boolean; value: Confidence | null; detail: string } {
  const pass = c === "high";
  return {
    pass,
    value: c,
    detail: pass ? "置信度 high" : `置信度 ${c ?? "(未提供)"}，未达 high`,
  };
}

// ---------------------------------------------------------------- 汇总

/**
 * 汇总通用门禁与真实文件适用的声明检查，语义缺口保持人工处理。
 * @param classification 冲突类型及真实文件名，自报 fileType/language 不授予提供器能力。
 * @param sides 本次三份有界来源正文。
 * @param merged 候选合并正文。
 * @param confidence 通用置信度门禁输入。
 * @param opts 双方改动保留策略。
 * @returns 通用检查、语言提供器结果及是否通过；Java 保留兼容 g5Ast。
 * @throws 文本超限或提供器契约错误时拒绝。
 * @remarks Java 对照：应用服务组合多个策略，未实现语言检查不会变为验证成功。
 */
export function runAllGates(
  classification: ConflictClassification,
  sides: { base: string; remote: string; local: string },
  merged: string,
  confidence: Confidence | null,
  opts: Gate2Options = {},
): GateResults {
  const g1 = gate1NoMarkers(merged);
  const g2 = gate2BothSidesPresent(sides.base, sides.remote, sides.local, merged, opts);
  const g3 = gate3Structure(classification, sides.remote, sides.local, merged);
  const g4 = gate4Confidence(confidence);

  // 按真实文件选择声明提供器；缺少提供器的源码只保留通用检查，不授予自动合并。
  const language = inspectConflictLanguage(classification.file, sides, merged);
  const g5 = language.checks;
  const fileType = fileTypeOf(classification.file);
  const languageAllows = !["code", "text", "other"].includes(fileType) || language.status === "checked";

  return {
    g1NoMarkers: g1,
    g2BothSidesPresent: g2,
    g3Structure: g3,
    g4Confidence: g4,
    ...(g5 ? { g5Ast: { pass: g5.pass, detail: g5.detail, missing: g5.missing } } : {}),
    g5Language: language,
    pass: g1.pass && g2.pass && g3.pass && g4.pass && (g5 === null || g5.pass) && languageAllows,
  };
}
