/**
 * P3e：「为什么」推测生成。
 *
 * ★ 核心原则（方案评审确定）：**必须标注为推测，绝不伪装成事实**
 *
 *   数据来源分三级，报告中必须区分：
 *     [事实]      commit 首行 —— 人写的，可直接引用
 *     [作者备注]  commit body —— 作者写的（你说会写简略的）
 *     [推测]      AI 从 diff 反推 —— **可能错，必须标注**
 *
 *   实测背景：本项目 commit body 普遍为空、无 MR，
 *   所以"为什么"从来没有权威来源。AI 只能推测。
 *
 * ★ 输出必须带：
 *     - 置信度
 *     - 依据（基于哪些 diff 特征）
 *     - 明确的"未经人确认"声明
 */

import * as fs from "node:fs";
import { run } from "../exec";
import type { Confidence } from "../types";
import type { Logger } from "../logger";
import type { SwitchGuard } from "../switches";

export interface WhyInput {
  /** 项目名 */
  project: string;
  /** 需求描述 */
  requirement: string;
  /** 涉及仓库 */
  repos: string[];
  /** 提交首行列表（事实） */
  commitSubjects: string[];
  /** 作者备注（body）列表 */
  commitBodies: string[];
  /** 文件变更摘要（+N/-M 与路径） */
  fileChanges: { repo: string; path: string; add: number; del: number }[];
  /** 关键新增内容（方法/SQL 名等，由调用方从 diff 提取） */
  addedSymbols: string[];
}

export interface WhyResult {
  ok: boolean;
  /** AI 推测的原因 */
  reason: string | null;
  confidence: Confidence | null;
  /** 依据（AI 声明的判断基础） */
  basis: string | null;
  /** 原始输出（留档） */
  raw: string;
  error?: string;
  durationMs: number;
}

const DEFAULT_PROMPT = `你在分析一次代码提交，需要推测「为什么这么改」。

## 你的任务
根据下面给出的【事实信息】，推测开发者修改代码的原因。

## 严格规则

1. **只做推测，不要当成事实**。你的输出会标注为 [推测]。
2. **必须给出依据**：说明你是根据哪些信息推断的。
3. **允许不确定**。如果信息不足，confidence 写 low，reason 写"信息不足，无法推测"。
4. **不要编造业务背景**。例如不要凭空说"客户投诉"、"性能问题"，除非信息里有。
5. 60 字以内，中文。

## 输出格式（严格遵守）

===REASON===
（一句话推测的原因；无法推测则写 NONE）

===CONFIDENCE===
high / medium / low

===BASIS===
（一句话说明判断依据，例如"基于新增了 3 个筛选参数且无删除行"）

---

## 事实信息

- 项目：{PROJECT}
- 需求：{REQUIREMENT}
- 涉及仓库：{REPOS}

### 提交首行（事实，人写的）
{SUBJECTS}

### 作者备注（若有）
{BODIES}

### 文件变更
{FILES}

### 关键新增内容（方法/SQL/字段名）
{SYMBOLS}

---

现在按格式输出。若信息不足以推测，请如实写 NONE 与 low。
`;

export function buildWhyPrompt(input: WhyInput, templatePath: string): string {
  let tpl = DEFAULT_PROMPT;
  try {
    if (fs.existsSync(templatePath)) tpl = fs.readFileSync(templatePath, "utf8");
  } catch {
    /* 用内置 */
  }
  const files = input.fileChanges
    .slice(0, 40)
    .map((f) => `- ${f.repo}/${f.path}  +${f.add}/-${f.del}`)
    .join("\n");
  const symbols = input.addedSymbols.slice(0, 60).map((s) => `- ${s}`).join("\n");
  const subjects = input.commitSubjects.slice(0, 20).map((s) => `- ${s}`).join("\n");
  const bodies = input.commitBodies.slice(0, 10).map((s) => `- ${s}`).join("\n");

  return tpl
    .replace(/\{PROJECT\}/g, input.project)
    .replace(/\{REQUIREMENT\}/g, input.requirement)
    .replace(/\{REPOS\}/g, input.repos.join(", "))
    .replace(/\{SUBJECTS\}/g, subjects || "（无）")
    .replace(/\{BODIES\}/g, bodies || "（无）")
    .replace(/\{FILES\}/g, files || "（无）")
    .replace(/\{SYMBOLS\}/g, symbols || "（无）");
}

export function parseWhyOutput(raw: string): Omit<WhyResult, "durationMs"> {
  const fail = (error: string): Omit<WhyResult, "durationMs"> => ({
    ok: false,
    reason: null,
    confidence: null,
    basis: null,
    raw,
    error,
  });
  if (!raw || raw.trim() === "") return fail("AI 输出为空");

  const section = (name: string): string | null => {
    const re = new RegExp(`===\\s*${name}\\s*===([\\s\\S]*?)(?=\\n===|$)`, "i");
    const m = re.exec(raw);
    return m ? (m[1] ?? "").trim() : null;
  };

  const reasonRaw = section("REASON");
  if (reasonRaw === null) return fail("缺少 ===REASON=== 段");

  const reason = /^none$/i.test(reasonRaw) ? null : reasonRaw.split(/\r?\n/)[0] ?? null;

  const confRaw = (section("CONFIDENCE") ?? "").toLowerCase();
  const confidence: Confidence | null = confRaw.includes("high")
    ? "high"
    : confRaw.includes("medium")
      ? "medium"
      : confRaw.includes("low")
        ? "low"
        : null;

  const basisRaw = section("BASIS");
  const basis = basisRaw === null || /^none$/i.test(basisRaw) ? null : basisRaw.split(/\r?\n/)[0] ?? null;

  return { ok: true, reason, confidence, basis, raw };
}

export interface WhyOptions {
  guard: SwitchGuard;
  piExe: string;
  timeoutMs: number;
  model: { provider: string; id: string; thinking?: string };
  promptTemplate: string;
}

/**
 * 推测「为什么」。
 *
 * ★ 需要 AI 开关打开（会产生 API 成本）。
 *   开关关闭时直接返回"未启用"，不报错。
 */
export async function inferWhy(
  input: WhyInput,
  opts: WhyOptions,
  logger: Logger,
): Promise<WhyResult> {
  const started = Date.now();
  const fail = (error: string): WhyResult => ({
    ok: false,
    reason: null,
    confidence: null,
    basis: null,
    raw: "",
    error,
    durationMs: Date.now() - started,
  });

  const sw = opts.guard.canUseAi();
  if (!sw.allowed) {
    return fail(`AI 未启用（${sw.reason}）`);
  }
  if (!fs.existsSync(opts.piExe)) return fail(`pi 不存在: ${opts.piExe}`);

  const prompt = buildWhyPrompt(input, opts.promptTemplate);
  const modelArg = `${opts.model.provider}/${opts.model.id}`;

  try {
    const r = await run(opts.piExe, ["-p", "--no-tools", "--no-session", "--model", modelArg], {
      timeoutMs: opts.timeoutMs,
      stdin: prompt,
    });
    if (r.timedOut) return fail(`超时（${opts.timeoutMs}ms）`);
    if (r.code !== 0) return fail(`退出码 ${r.code}`);

    const parsed = parseWhyOutput(r.stdout);
    if (!parsed.ok) logger.warn(`[why] 解析失败：${parsed.error}`);
    return { ...parsed, durationMs: Date.now() - started };
  } catch (err) {
    return fail(`调用异常：${(err as Error).message}`);
  }
}
