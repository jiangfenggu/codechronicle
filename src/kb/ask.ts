/**
 * K4' 知识库问答。
 *
 * ★ 双源架构（实测结论驱动）：
 *     问题 ─┬─ 知识库检索 → 相关历史需求（业务背景、改过什么）
 *           └─ 当前代码   → 实际实现（现在怎么写的）
 *
 *   为什么必须读当前代码：
 *     「合同状态怎么表示」这类概念性问题，历史需求标题里没有这些词，
 *     检索不到（实测验证）。只有当前代码才代表"现在是怎么做的"。
 *
 * ★ 安全约束：
 *   · AI 仍以 --no-tools 运行（无文件权限），代码内容由主控注入
 *   · 只读：绝不修改任何文件
 *   · 需要 switches.resolve.ai（有 API 成本）
 */

import * as fs from "node:fs";
import { run } from "../exec";
import type { Logger } from "../logger";
import type { SwitchGuard } from "../switches";
import type { KbSearch, SearchHit } from "./search";
import { buildJourneyFromHits, renderJourney } from "./journey";
import { loadProjectContext, renderProjectContext } from "./context";

export interface AskOptions {
  guard: SwitchGuard;
  piExe: string;
  timeoutMs: number;
  model: { provider: string; id: string; thinking?: string };
  /** 仓库根，用于读当前代码 */
  repoRoot: string;
  /** 知识库目录，包含人工维护的 project-context.md */
  kbDir?: string;
  maxFiles: number;
  /** 每个文件最多读多少字符 */
  maxCharsPerFile: number;
  /** 提示词模板路径 */
  promptTemplate?: string;
}

export interface AskSource {
  kind: "knowledge" | "code";
  /** 需求描述 或 文件路径 */
  label: string;
  detail: string;
}

export interface AskResult {
  ok: boolean;
  question: string;
  /** AI 的回答 */
  answer: string | null;
  /** 引用的来源 */
  sources: AskSource[];
  /** 检索到的相关需求 */
  hits: SearchHit[];
  /** 读了哪些当前代码 */
  filesRead: { path: string; chars: number; truncated: boolean }[];
  error?: string;
  durationMs: number;
}

const DEFAULT_PROMPT = `你是这个项目的代码助手。请根据下面提供的材料回答问题。

## 材料说明

材料分两类，**请严格区分**：

| 类别 | 来源 | 可信度 |
|---|---|---|
| 【知识库】 | 历史提交记录 | 说明"曾经改过什么"，**实现细节可能已过时** |
| 【当前代码】 | 文件当前内容 | **代表现在是怎么做的，以此为准** |

## 回答要求

1. **优先依据当前代码**。知识库只用来提供背景（为什么这么设计、改过哪些地方）。
2. **必须标注来源**。涉及具体实现时，写明"见 xxx.java 的 yyy 方法"。
3. **区分事实与推测**：
   - 代码里能直接看到的 → 直接陈述
   - 从历史提交推断的 → 标注"[推测]"
4. **不确定就说不确定**。材料里没有的，明说"材料中未涉及"，**不要编造**。
5. **不要发明代码**。可以引用、解释已有代码，但不要凭空写新的实现。
6. 简洁。用列表或短段落，避免长篇大论。

## 输出格式

===ANSWER===
（你的回答）

===CONFIDENCE===
high / medium / low

===BASED_ON===
（一句话说明主要依据，例如"依据 ConContractImpl.java 的 getContractList 方法"）

---

## 问题

{QUESTION}

## 材料

{MATERIALS}

---

现在按格式输出。若材料不足以回答，请如实说明并给出 low。`;

export function buildAskPrompt(
  question: string,
  hits: SearchHit[],
  files: { path: string; content: string; truncated: boolean }[],
  templatePath?: string,
  projectRoot = ".",
  kbDir = ".",
): string {
  let tpl = DEFAULT_PROMPT;
  try {
    if (templatePath && fs.existsSync(templatePath)) {
      tpl = fs.readFileSync(templatePath, "utf8");
    }
  } catch {
    /* 用内置 */
  }

  const mat: string[] = [];

  const journey = buildJourneyFromHits(question, hits);
  mat.push("### 【项目整体上下文】");
  mat.push("");
  mat.push(renderProjectContext(loadProjectContext(projectRoot, kbDir)));
  mat.push("");
  mat.push("### 【需求演进】需求到仓库、文件和提交时间线");
  mat.push("");
  mat.push(renderJourney(journey));
  mat.push("");

  mat.push("### 【知识库】相关历史需求");
  mat.push("");
  if (hits.length === 0) {
    mat.push("（未检索到相关历史需求）");
  } else {
    for (const h of hits.slice(0, 6)) {
      const sup = h.superseded ? "　⚠️ 含推翻类词，可能已作废" : "";
      mat.push(`- **${h.project} · ${h.requirement}**${sup}`);
      mat.push(
        `  涉及仓库：${h.repos.join(", ")}　时间：${h.firstDate}~${h.lastDate}　` +
          `业务域：${h.domains.slice(0, 4).join(", ") || "-"}`,
      );
      const fs2 = [...new Set(h.commits.flatMap((c) => c.files.map((f) => f.path)))].slice(0, 8);
      for (const p of fs2) mat.push(`    - \`${p}\``);
    }
  }
  mat.push("");

  mat.push("### 【当前代码】相关文件内容");
  mat.push("");
  if (files.length === 0) {
    mat.push("（未找到可读的相关文件）");
  } else {
    for (const f of files) {
      mat.push(`#### \`${f.path}\`${f.truncated ? "（已截断）" : ""}`);
      mat.push("```");
      mat.push(f.content);
      mat.push("```");
      mat.push("");
    }
  }

  return tpl.replace(/\{QUESTION\}/g, question).replace(/\{MATERIALS\}/g, mat.join("\n"));
}

export function parseAskOutput(raw: string): {
  ok: boolean;
  answer: string | null;
  confidence: string | null;
  basedOn: string | null;
  error?: string;
} {
  if (!raw || raw.trim() === "") {
    return { ok: false, answer: null, confidence: null, basedOn: null, error: "AI 输出为空" };
  }
  const section = (name: string): string | null => {
    const re = new RegExp(`===\\s*${name}\\s*===([\\s\\S]*?)(?=\\n===|$)`, "i");
    const m = re.exec(raw);
    return m ? (m[1] ?? "").trim() : null;
  };
  const answer = section("ANSWER");
  if (answer === null) {
    return { ok: false, answer: null, confidence: null, basedOn: null, error: "缺少 ===ANSWER=== 段" };
  }
  const confRaw = (section("CONFIDENCE") ?? "").toLowerCase();
  const confidence = confRaw.includes("high")
    ? "high"
    : confRaw.includes("medium")
      ? "medium"
      : confRaw.includes("low")
        ? "low"
        : null;
  const basedOn = section("BASED_ON");
  return { ok: true, answer, confidence, basedOn };
}

/**
 * 从检索结果里提取要读的当前代码文件。
 *
 * ★ 策略：优先读与问题最相关的需求所涉及的文件，
 *   并按「最近被改过」排序（新的更可能代表当前实现）。
 */
function pickFiles(
  hits: SearchHit[],
  repoRoot: string,
  maxFiles: number,
  maxCharsPerFile: number,
): { path: string; content: string; truncated: boolean }[] {
  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  // 文件 → 最近修改日期
  const fileLast = new Map<string, string>();
  for (const h of hits) {
    for (const c of h.commits) {
      for (const f of c.files) {
        const key = `${c.repo}\u0000${f.path}`;
        const cur = fileLast.get(key);
        if (!cur || c.date > cur) fileLast.set(key, c.date);
      }
    }
  }
  const sorted = [...fileLast.entries()].sort((a, b) => b[1].localeCompare(a[1]));

  const out: { path: string; content: string; truncated: boolean }[] = [];
  for (const [key] of sorted) {
    if (out.length >= maxFiles) break;
    const [repo = "", rel = ""] = key.split("\u0000");
    // 只读代码类文件
    if (!/\.(java|xml|properties|yml|yaml|sql)$/i.test(rel)) continue;

    const abs = `${root}/${repo}/${rel}`;
    // 兼容 WSL 与 Windows 两种路径
    const candidates = [abs];
    if (/^[A-Za-z]:\//.test(abs)) {
      candidates.push(`/mnt/${abs[0]?.toLowerCase()}/${abs.slice(3)}`);
    }
    let content: string | null = null;
    for (const cand of candidates) {
      try {
        content = fs.readFileSync(cand, "utf8");
        break;
      } catch {
        /* 试下一个 */
      }
    }
    if (content === null) continue;

    const truncated = content.length > maxCharsPerFile;
    out.push({
      path: `${repo}/${rel}`,
      content: truncated ? content.slice(0, maxCharsPerFile) + "\n…（已截断）" : content,
      truncated,
    });
  }
  return out;
}

/** 主入口：问答 */
export async function askKb(
  question: string,
  search: KbSearch,
  opts: AskOptions,
  logger: Logger,
): Promise<AskResult> {
  const started = Date.now();
  const fail = (error: string, hits: SearchHit[] = []): AskResult => ({
    ok: false,
    question,
    answer: null,
    sources: [],
    hits,
    filesRead: [],
    error,
    durationMs: Date.now() - started,
  });

  // ---- 开关判定（问答独立判定，不受 resolve.enabled 影响）
  const sw = opts.guard.canAskKb();
  if (!sw.allowed) return fail(`问答未启用（${sw.reason}）`);
  if (!fs.existsSync(opts.piExe)) return fail(`pi 不存在: ${opts.piExe}`);

  // ---- 1) 检索知识库
  const hits = search.search(question, 8);
  logger.info(`[ask] 检索到 ${hits.length} 个相关需求`);

  // ---- 2) 提取并读取当前代码
  const files = pickFiles(hits, opts.repoRoot, opts.maxFiles, opts.maxCharsPerFile);
  logger.info(`[ask] 读取 ${files.length} 个当前代码文件`);

  const sources: AskSource[] = [
    ...hits.slice(0, 5).map((h) => ({
      kind: "knowledge" as const,
      label: `${h.project} · ${h.requirement}`,
      detail: `${h.repos.join(", ")}　${h.firstDate}~${h.lastDate}`,
    })),
    ...files.map((f) => ({
      kind: "code" as const,
      label: f.path,
      detail: f.truncated ? `${f.content.length} 字符（已截断）` : `${f.content.length} 字符`,
    })),
  ];

  // ---- 3) 调 AI
  const prompt = buildAskPrompt(question, hits, files, opts.promptTemplate, opts.repoRoot, opts.kbDir ?? "kb");
  const modelArg = `${opts.model.provider}/${opts.model.id}`;
  logger.info(`[ask] 提示词 ${prompt.length} 字符，模型 ${modelArg}`);

  let stdout = "";
  try {
    const r = await run(opts.piExe, ["-p", "--no-tools", "--no-session", "--model", modelArg], {
      timeoutMs: opts.timeoutMs,
      stdin: prompt,
    });
    if (r.timedOut) return fail(`AI 超时（${opts.timeoutMs}ms）`, hits);
    if (r.code !== 0) return fail(`AI 退出码 ${r.code}`, hits);
    stdout = r.stdout;
  } catch (err) {
    return fail(`AI 调用异常：${(err as Error).message}`, hits);
  }

  const parsed = parseAskOutput(stdout);
  if (!parsed.ok) {
    return fail(`解析失败：${parsed.error}`, hits);
  }

  return {
    ok: true,
    question,
    answer: parsed.answer,
    sources,
    hits,
    filesRead: files.map((f) => ({ path: f.path, chars: f.content.length, truncated: f.truncated })),
    durationMs: Date.now() - started,
  };
}
