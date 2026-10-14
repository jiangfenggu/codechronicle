/**
 * P3b 第 4 层：AI 语义合并。
 *
 * ★ 安全约束（方案评审确定，不可违反）：
 *   1. AI 以 `--no-tools` 运行 —— 物理上没有 read/write/bash 权限，只能返回文本。
 *      文件内容由主控注入提示词，AI 看不到文件系统。
 *   2. AI 的输出必须经过四道门禁校验，通过才可能落盘（且 P3b 仍不落盘）。
 *   3. 解析失败 = uncertain，直接降级，绝不"猜一下"。
 *   4. 不采信 AI 自述的 KEPT_* —— 门禁会独立计算。
 *
 * ★ 调用格式（实测确认可用，约 17 秒/次）：
 *      pi.cmd -p --no-tools --no-session --model <model>
 *   提示词走 stdin，避免命令行长度限制与转义问题。
 */

import * as fs from "node:fs";
import { run } from "../exec";
import type { Confidence, ConflictClassification, ConflictSides, ResolveDecision } from "../types";
import type { Logger } from "../logger";

export interface AiResolveOptions {
  /** pi 可执行文件 */
  piExe: string;
  /** 超时（毫秒） */
  timeoutMs: number;
  /** 模型（动态配置） */
  model: { provider: string; id: string; thinking?: string };
  /** 提示词模板路径 */
  promptTemplate: string;
  /** 是否启用（P3b 默认可开，但结果仍不落盘） */
  enabled: boolean;
}

export interface AiResult {
  ok: boolean;
  decision: ResolveDecision | null;
  merged: string | null;
  keptRemote: string[];
  keptLocal: string[];
  confidence: Confidence | null;
  rationale: string;
  /** 原始输出（留档用） */
  raw: string;
  /** 失败原因 */
  error?: string;
  durationMs: number;
}

// ---------------------------------------------------------------- 提示词

const DEFAULT_TEMPLATE = `# 冲突合并任务

你是代码合并助手。把 Git 冲突合并成一份正确、完整的代码。

## 铁律
1. **双方内容都必须保留**，除非语义上互相排斥。
2. **不要发明新代码**，只能重组已有行。
3. **不确定就返回 uncertain**，不要猜。

## 三方内容（不要弄反）
- BASE   = 共同祖先
- REMOTE = 远端（别人的）
- LOCAL  = 本地（待合并的）

注意：这里没有 ours/theirs 概念，请用名字指代。

## 必须返回 suggest-only 或 uncertain 的情况
- 任一方删除了 BASE 中存在的代码
- 同一逻辑被改成互相排斥的写法
- 涉及 SQL 语义、依赖版本、配置项语义
- 你不确定结果能否正确运行

## 输出格式（严格遵守）
必须包含以下标记，顺序固定，不要用 JSON，不要整体包 markdown 代码块：

===DECISION===
auto-merge / suggest-only / uncertain

===MERGED===
完整文件内容（非 auto-merge 时写 NONE）

===KEPT_REMOTE===
逐行列出保留的远端新增行，没有写 NONE

===KEPT_LOCAL===
逐行列出保留的本地新增行，没有写 NONE

===CONFIDENCE===
high / medium / low

===RATIONALE===
一句话理由（中文，60 字内）

## 校验提醒
- 残留 <<<<<<< / ======= / >>>>>>> 会直接判失败
- BASE 原有内容被吃掉会直接判失败
- 双方新增行缺失会直接判失败
- 不要省略代码（禁止写「其余不变」）
- 不要伪造 KEPT_*（会独立计算并比对）

---

文件：{FILE}
类型：{FILETYPE}
分类：{CLS} — {CLS_REASON}

===BASE===
{BASE}
===END_BASE===

===REMOTE===
{REMOTE}
===END_REMOTE===

===LOCAL===
{LOCAL}
===END_LOCAL===

现在按格式输出。
`;

/** 加载提示词模板并填充变量 */
export function buildPrompt(
  templatePath: string,
  sides: ConflictSides,
  cls: ConflictClassification,
  extra: { remoteCommits?: string; localBody?: string } = {},
): string {
  let tpl = DEFAULT_TEMPLATE;
  try {
    if (fs.existsSync(templatePath)) {
      tpl = fs.readFileSync(templatePath, "utf8");
    }
  } catch {
    // 用内置模板
  }
  return tpl
    .replace(/\{FILE\}/g, sides.file)
    .replace(/\{FILETYPE\}/g, cls.fileType)
    .replace(/\{CLS\}/g, cls.cls)
    .replace(/\{CLS_REASON\}/g, cls.reason)
    .replace(/\{REMOTE_COMMITS\}/g, extra.remoteCommits ?? "（无）")
    .replace(/\{LOCAL_BODY\}/g, extra.localBody ?? "（无）")
    .replace(/\{BASE\}/g, sides.base)
    .replace(/\{REMOTE\}/g, sides.remote)
    .replace(/\{LOCAL\}/g, sides.local);
}

// ---------------------------------------------------------------- 输出解析

const NONE = /^none$/i;

function section(text: string, name: string): string | null {
  // 匹配 ===NAME=== ... 到下一个 === 标记或结尾
  const re = new RegExp(`===\\s*${name}\\s*===([\\s\\S]*?)(?=\\n===|$)`, "i");
  const m = re.exec(text);
  return m ? (m[1] ?? "").trim() : null;
}

function parseLines(raw: string | null): string[] {
  if (raw === null) return [];
  const t = raw.trim();
  if (t === "" || NONE.test(t)) return [];
  return t
    .split(/\r?\n/)
    .map((x) => x.replace(/^\s*[-*]\s+/, "").trim())
    .filter((x) => x !== "" && !NONE.test(x));
}

/** 剥离 markdown 代码块包裹（AI 有时会自作主张加 ```） */
function stripFence(s: string): string {
  const t = s.trim();
  const m = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n?```$/.exec(t);
  return m ? (m[1] ?? "") : t;
}

/**
 * 解析 AI 输出。
 * ★ 任何解析失败都返回 ok=false，由上层降级为 uncertain —— 绝不猜。
 */
export function parseAiOutput(raw: string): Omit<AiResult, "durationMs"> {
  const base: Omit<AiResult, "durationMs"> = {
    ok: false,
    decision: null,
    merged: null,
    keptRemote: [],
    keptLocal: [],
    confidence: null,
    rationale: "",
    raw,
  };

  if (!raw || raw.trim() === "") {
    return { ...base, error: "AI 输出为空" };
  }

  const decRaw = section(raw, "DECISION");
  if (decRaw === null) {
    return { ...base, error: "缺少 ===DECISION=== 段" };
  }
  const decLower = decRaw.toLowerCase();
  let decision: ResolveDecision;
  if (decLower.includes("auto-merge") || decLower.includes("auto_merge")) {
    decision = "auto-merge";
  } else if (decLower.includes("suggest-only") || decLower.includes("suggest_only")) {
    decision = "suggest-only";
  } else if (decLower.includes("uncertain")) {
    decision = "uncertain";
  } else {
    return { ...base, error: `无法识别的 DECISION: ${decRaw.slice(0, 60)}` };
  }

  const mergedRaw = section(raw, "MERGED");
  if (mergedRaw === null) {
    return { ...base, decision, error: "缺少 ===MERGED=== 段" };
  }
  const merged = NONE.test(mergedRaw) ? null : stripFence(mergedRaw);

  const confRaw = section(raw, "CONFIDENCE");
  let confidence: Confidence | null = null;
  if (confRaw !== null) {
    const c = confRaw.toLowerCase();
    if (c.includes("high")) confidence = "high";
    else if (c.includes("medium")) confidence = "medium";
    else if (c.includes("low")) confidence = "low";
  }

  const rationale = (section(raw, "RATIONALE") ?? "").split(/\r?\n/)[0]?.slice(0, 200) ?? "";

  // auto-merge 必须给出内容
  if (decision === "auto-merge" && (merged === null || merged.trim() === "")) {
    return {
      ...base,
      decision,
      confidence,
      rationale,
      error: "decision=auto-merge 但未给出 MERGED 内容",
    };
  }

  return {
    ok: true,
    decision,
    merged,
    keptRemote: parseLines(section(raw, "KEPT_REMOTE")),
    keptLocal: parseLines(section(raw, "KEPT_LOCAL")),
    confidence,
    rationale,
    raw,
  };
}

// ---------------------------------------------------------------- 调用

/**
 * 调用 AI 做冲突合并。
 *
 * ★ 提示词走 stdin（不是命令行参数）：
 *    避免命令行长度限制，也避免引号/换行转义问题。
 */
export async function aiResolve(
  sides: ConflictSides,
  cls: ConflictClassification,
  opts: AiResolveOptions,
  logger: Logger,
  extra: { remoteCommits?: string; localBody?: string } = {},
): Promise<AiResult> {
  const started = Date.now();
  const fail = (error: string): AiResult => ({
    ok: false,
    decision: null,
    merged: null,
    keptRemote: [],
    keptLocal: [],
    confidence: null,
    rationale: "",
    raw: "",
    error,
    durationMs: Date.now() - started,
  });

  if (!opts.enabled) return fail("第4层 AI 未启用");
  if (!fs.existsSync(opts.piExe)) return fail(`pi 可执行文件不存在: ${opts.piExe}`);

  const prompt = buildPrompt(opts.promptTemplate, sides, cls, extra);
  const modelArg = `${opts.model.provider}/${opts.model.id}`;

  const args = [
    "-p",
    "--no-tools", // ★ AI 无文件权限
    "--no-session",
    "--model",
    modelArg,
  ];

  logger.info(`[ai] 调用 AI 合并 ${sides.file}（模型 ${modelArg}，提示词 ${prompt.length} 字符）`);

  let stdout = "";
  let stderr = "";
  try {
    const r = await run(opts.piExe, args, {
      timeoutMs: opts.timeoutMs,
      stdin: prompt, // ★ 提示词走 stdin
    });
    stdout = r.stdout;
    stderr = r.stderr;
    if (r.timedOut) return fail(`AI 调用超时（${opts.timeoutMs}ms）`);
    if (r.code !== 0) {
      return fail(`AI 退出码 ${r.code}: ${stderr.trim().split(/\r?\n/).slice(-3).join(" | ")}`);
    }
  } catch (err) {
    return fail(`AI 调用异常: ${(err as Error).message}`);
  }

  const parsed = parseAiOutput(stdout);
  if (!parsed.ok) {
    logger.warn(`[ai] ${sides.file}: 解析失败 - ${parsed.error}`);
  }
  return { ...parsed, durationMs: Date.now() - started };
}
