/**
 * K6 AI 代码生成。
 *
 * ★ 实测与设计判断（决定了本模块的产出形态）：
 *
 *   1. 代码风格来自【当前代码】，业务规则来自【知识库】
 *      → 必须先检索"相似的历史需求"，再读那些需求涉及的当前文件作为模板
 *
 *   2. 不可能产出"完整可运行代码"
 *      → 缺少调用方、表结构、前端等上下文
 *      → **诚实定位：产出「影响面 + 改造点 + 代码片段」**
 *
 *   3. 最缺的是"需求 → 该改哪些文件"这一步
 *      → 这是本模块最大的价值
 *
 * ★ 安全：
 *   · AI 无文件权限（--no-tools），代码由主控读取注入
 *   · 输出写 reports/，**绝不直接改代码**
 *   · 需要 switches 允许（会调 AI，有成本）
 */

import * as fs from "node:fs";
import { run } from "../exec";
import type { Logger } from "../logger";
import type { SwitchGuard } from "../switches";
import type { KbSearch, SearchHit } from "./search";
import { buildJourneyFromHits, renderJourney } from "./journey";
import { loadProjectContext, renderProjectContext } from "./context";
import { inferRequirementPlan, renderInference, type Inference } from "./reason";
import type { KbCommit } from "./extract";

export interface GenOptions {
  guard: SwitchGuard;
  piExe: string;
  timeoutMs: number;
  model: { provider: string; id: string; thinking?: string };
  repoRoot: string;
  /** 最多读几个参考文件 */
  maxFiles: number;
  /** 每个文件最多多少字符 */
  maxCharsPerFile: number;
  promptTemplate?: string;
  /** 项目上下文与人工维护知识库目录 */
  kbDir?: string;
  /** 知识库全量提交，用于历史不足时的演进推理 */
  allCommits?: KbCommit[];
}

export interface GenFileChange {
  /** 要改/新增的文件 */
  path: string;
  /** 改动类型 */
  action: "新增" | "修改" | "可能需改";
  /** 改什么（具体到方法/字段） */
  detail: string;
  /** 为什么（依据） */
  reason: string;
  /** 参考的现有实现 */
  reference: string | null;
}

export interface GenSnippet {
  /** 文件路径 */
  path: string;
  /** 代码内容 */
  code: string;
  /** 说明 */
  note: string;
}

export interface GenResult {
  ok: boolean;
  requirement: string;
  /** 需求类型判断 */
  reqType: string | null;
  /** 影响面清单（最有价值的部分） */
  changes: GenFileChange[];
  /** 代码片段 */
  snippets: GenSnippet[];
  /** 待确认的问题 */
  questions: string[];
  riskNotes: string | null;
  confidence: string | null;
  /** 检索到的相似需求 */
  hits: SearchHit[];
  /** 读过的参考文件 */
  filesRead: { path: string; chars: number; truncated: boolean }[];
  /** 历史相似需求不足时的演进推理结果 */
  inference: Inference | null;
  raw: string;
  error?: string;
  durationMs: number;
}

const DEFAULT_PROMPT = `你是这个项目的开发助手。用户给出一条**新需求**，你要基于项目的
【历史相似需求】和【当前代码】，给出**落地改造方案**。

## 重要定位（先说清楚）

**你不需要、也不可能产出"完整可运行的代码"** —— 因为你看不到
调用方、表结构、前端、配置等全部上下文。

你要产出的是**可直接执行的改造方案**，包含三部分：

1. **影响面清单**：要改哪些文件、每个文件改什么、为什么
2. **关键代码片段**：可以在现有代码基础上补充的片段（不是整文件）
3. **待确认问题**：你需要向用户澄清的点

**影响面清单是最重要的产出。** 用户最缺的就是"这个需求该改哪些文件"。

## 依据优先级

| 材料 | 用途 |
|---|---|
| 【项目规范】（下面给出） | 分层、命名约定 |
| 【当前代码】 | **代码风格以此为准**；找出可复用的现有实现 |
| 【历史相似需求】 | 参考"类似需求当初改了哪些文件" |

## 严格规则

1. **风格必须来自当前代码**。不要用你自己习惯的写法。
   如果参考文件里用了某种模式（如 QueryMap 分页、统一返回体），照做。

2. **影响面要有依据**。每条都要说明"为什么判断要改这个文件"，
   例如"历史需求 X 也同时改了这类文件"或"当前代码中该 Service 已存在同类方法"。

3. **代码片段要标注位置**。写清"加在哪个类的哪个方法后面"，
   不要给一个孤立的类。

4. **区分确定与不确定**：
   - 依据充分的 → 直接写
   - 需要用户确认的 → 放进"待确认问题"

5. **不要编造**：
   - 不要虚构不存在的类/方法/字段
   - 不确定表结构时，明说"需要确认表结构"
   - 宁可少写，不要编造

6. **中文输出**。

## 输出格式（严格遵守，不要用 markdown 代码块包裹整体）

===REQTYPE===
（一句话判断需求类型，如"新增查询接口"、"已有接口增加筛选条件"、"新增表及实体"）

===CHANGES===
（每条一行，格式：文件路径 | 动作 | 改什么 | 为什么 | 参考）
（动作只能是：新增 / 修改 / 可能需改）
（参考写现有实现的位置，没有写 NONE）

===SNIPPET===
（可多个。每个片段的格式：
---FILE: 文件路径
---NOTE: 这个片段加在哪里、做什么
---CODE:
（代码内容，注意缩进）
---END
）

===QUESTIONS===
（需要用户澄清的问题，每条一行。没有写 NONE）

===RISK===
（一句话提示风险点，如"涉及表结构变更，需确认数据库脚本"。没有写 NONE）

===CONFIDENCE===
high / medium / low

---

## 新需求

{REQUIREMENT}

## 项目规范

{CONVENTIONS}

## 历史相似需求

{HISTORY}

## 当前代码（参考风格与可复用实现）

{CODE}

---

现在按格式输出。`;

const DEFAULT_CONVENTIONS = `（未提供项目规范文件，请从下方当前代码中自行总结分层与命名约定）

从本项目实测总结的通用约定：
- 分层：Controller → Service(接口) → ServiceImpl → Mapper(接口) → Mapper.xml
- Controller 路径：src/main/java/.../controller/v1/<业务域>/<Xxx>Controller.java
- Service 接口：.../service/<业务域>/IXxxService.java；实现：.../service/<业务域>/impl/XxxImpl.java
- Mapper：.../mapper/<业务域>/XxxMapper.java；XML：src/main/resources/mappers/<业务域>/XxxMapper.xml
- 实体：.../pojo/entity/<业务域>/Xxx.java；DTO：.../pojo/dto/<业务域>/XxxDTO.java
- 分页常用 QueryMap；返回统一包装类
- 业务域目录名要一致（controller/service/mapper 下用同一个域名字）`;

export function buildGenPrompt(
  requirement: string,
  hits: SearchHit[],
  files: { path: string; content: string; truncated: boolean }[],
  opts: { conventions?: string; templatePath?: string; projectRoot?: string; kbDir?: string; inferenceText?: string },
): string {
  let tpl = DEFAULT_PROMPT;
  try {
    if (opts.templatePath && fs.existsSync(opts.templatePath)) {
      tpl = fs.readFileSync(opts.templatePath, "utf8");
    }
  } catch {
    /* 用内置 */
  }

  const history: string[] = [];
  if (opts.projectRoot) {
    history.push("### 项目整体上下文");
    history.push(renderProjectContext(loadProjectContext(opts.projectRoot, opts.kbDir ?? "kb")));
    history.push("### 本需求的历史演进时间线");
    history.push(renderJourney(buildJourneyFromHits(requirement, hits)));
  }
  if (hits.length === 0) {
    history.push("（未找到相似的历史需求）");
  } else {
    for (const h of hits.slice(0, 6)) {
      const sup = h.superseded ? "　⚠️ 含推翻类词，可能已作废" : "";
      history.push(`### ${h.project} · ${h.requirement}${sup}`);
      history.push(`- 仓库：${h.repos.join(", ")}　时间：${h.firstDate}~${h.lastDate}`);
      const fp = [...new Set(h.commits.flatMap((c) => c.files.map((f) => f.path)))]
        .filter((p) => /\.(java|xml)$/i.test(p))
        .slice(0, 12);
      history.push("- 当时改动的文件：");
      for (const p of fp) history.push(`  - \`${p}\``);
      history.push("");
    }
  }

  const code: string[] = [];
  if (files.length === 0) {
    code.push("（未找到可参考的当前代码）");
  } else {
    for (const f of files) {
      code.push(`#### \`${f.path}\`${f.truncated ? "（已截断）" : ""}`);
      code.push("```");
      code.push(f.content);
      code.push("```");
      code.push("");
    }
  }

  return tpl
    .replace(/\{REQUIREMENT\}/g, requirement)
    .replace(/\{CONVENTIONS\}/g, opts.conventions ?? DEFAULT_CONVENTIONS)
    .replace(/\{HISTORY\}/g, history.join("\n"))
    .replace(/\{CODE\}/g, code.join("\n"))
    .replace(/\{INFERENCE\}/g, opts.inferenceText ?? "（未启用推理）");
}

export function parseGenOutput(raw: string): {
  ok: boolean;
  reqType: string | null;
  changes: GenFileChange[];
  snippets: GenSnippet[];
  questions: string[];
  riskNotes: string | null;
  confidence: string | null;
  error?: string;
} {
  const empty = {
    ok: false, reqType: null, changes: [], snippets: [],
    questions: [], riskNotes: null, confidence: null,
  };
  if (!raw || raw.trim() === "") return { ...empty, error: "AI 输出为空" };

  const section = (name: string): string | null => {
    const re = new RegExp(`===\\s*${name}\\s*===([\\s\\S]*?)(?=\\n===|$)`, "i");
    const m = re.exec(raw);
    return m ? (m[1] ?? "").trim() : null;
  };

  const typeRaw = section("REQTYPE");
  const reqType = typeRaw === null || /^none$/i.test(typeRaw) ? null : typeRaw.split(/\r?\n/)[0]?.trim() ?? null;

  // 解析 CHANGES：文件路径 | 动作 | 改什么 | 为什么 | 参考
  const changes: GenFileChange[] = [];
  const cRaw = section("CHANGES");
  if (cRaw !== null && !/^none$/i.test(cRaw.trim())) {
    for (const line of cRaw.split(/\r?\n/)) {
      const t = line.replace(/^\s*[-*]\s*/, "").replace(/`/g, "").trim();
      if (t === "" || /^none$/i.test(t)) continue;
      const p = t.split("|").map((x) => x.trim());
      if (p.length < 4) continue;
      const actRaw = p[1] ?? "";
      const action: GenFileChange["action"] =
        actRaw.includes("新增") ? "新增"
        : actRaw.includes("可能") ? "可能需改"
        : "修改";
      changes.push({
        path: p[0] ?? "",
        action,
        detail: p[2] ?? "",
        reason: p[3] ?? "",
        reference: p[4] && !/^none$/i.test(p[4]) ? p[4] : null,
      });
    }
  }

  // 解析 SNIPPET 段（可能多个）
  const snippets: GenSnippet[] = [];
  const snRaw = section("SNIPPET");
  if (snRaw !== null) {
    const blocks = snRaw.split(/---FILE:/).slice(1);
    for (const b of blocks) {
      const fileM = /^\s*(.+?)\r?\n/.exec(b);
      const noteM = /---NOTE:\s*([\s\S]*?)\r?\n---CODE:/.exec(b);
      const codeM = /---CODE:\s*\r?\n([\s\S]*?)---END/.exec(b);
      if (!codeM) continue;
      snippets.push({
        path: fileM ? fileM[1]!.replace(/`/g, "").trim() : "?",
        note: noteM ? noteM[1]!.trim() : "",
        code: codeM[1]!.replace(/\s+$/, ""),
      });
    }
  }

  const qRaw = section("QUESTIONS");
  const questions: string[] = [];
  if (qRaw !== null && !/^none$/i.test(qRaw.trim())) {
    for (const l of qRaw.split(/\r?\n/)) {
      const t = l.replace(/^\s*[-*\d.]+\s*/, "").trim();
      if (t !== "" && !/^none$/i.test(t)) questions.push(t);
    }
  }

  const rRaw = section("RISK");
  const riskNotes = rRaw === null || /^none$/i.test(rRaw) ? null : rRaw.split(/\r?\n/)[0]?.trim() ?? null;

  const confRaw = (section("CONFIDENCE") ?? "").toLowerCase();
  const confidence = confRaw.includes("high")
    ? "high"
    : confRaw.includes("medium")
      ? "medium"
      : confRaw.includes("low")
        ? "low"
        : null;

  // 至少要有一个段才算成功
  const ok = typeRaw !== null || cRaw !== null;
  return { ok, reqType, changes, snippets, questions, riskNotes, confidence,
    ...(ok ? {} : { error: "输出缺少 REQTYPE 与 CHANGES 段" }) };
}

/** 选择参考文件：优先历史需求涉及的文件，按最近修改排序 */
function pickReferenceFiles(
  hits: SearchHit[],
  repoRoot: string,
  maxFiles: number,
  maxCharsPerFile: number,
): { path: string; content: string; truncated: boolean }[] {
  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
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
    // 优先 Java/XML（能体现风格与结构）
    if (!/\.(java|xml)$/i.test(rel)) continue;
    // 跳过明显的噪音
    if (/\/test\//i.test(rel) || /pom\.xml$/i.test(rel)) continue;

    const abs = `${root}/${repo}/${rel}`;
    const cands = [abs];
    if (/^[A-Za-z]:\//.test(abs)) {
      cands.push(`/mnt/${abs[0]?.toLowerCase()}/${abs.slice(3)}`);
    }
    let content: string | null = null;
    for (const c of cands) {
      try {
        content = fs.readFileSync(c, "utf8");
        break;
      } catch {
        /* 下一个 */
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

/** 主入口：根据需求生成改造方案 */
export async function generateCode(
  requirement: string,
  search: KbSearch,
  opts: GenOptions,
  logger: Logger,
): Promise<GenResult> {
  const started = Date.now();
  const fail = (error: string, hits: SearchHit[] = []): GenResult => ({
    ok: false, requirement, reqType: null, changes: [], snippets: [],
    questions: [], riskNotes: null, confidence: null, hits, filesRead: [],
    inference: null,
    raw: "", error, durationMs: Date.now() - started,
  });

  const sw = opts.guard.canUseAiTools();
  if (!sw.allowed) return fail(`AI 未启用（${sw.reason}）`);
  if (!fs.existsSync(opts.piExe)) return fail(`pi 不存在: ${opts.piExe}`);

  // 1) 检索相似需求
  const hits = search.search(requirement, 8);
  logger.info(`[gen] 检索到 ${hits.length} 个相似需求`);

  // 2) 读参考代码
  const files = pickReferenceFiles(hits, opts.repoRoot, opts.maxFiles, opts.maxCharsPerFile);
  logger.info(`[gen] 读取 ${files.length} 个参考文件`);

  // 2.5) 历史不足时的演进推理（相似需求少是常态，不能只回「未找到」）
  const inference = inferRequirementPlan(
    requirement,
    hits,
    opts.allCommits ?? [],
    opts.repoRoot,
  );
  if (inference.usedFallback) {
    logger.info(
      `[gen] 启用演进推理（置信度 ${inference.confidence}，候选 ${inference.candidates.length} 个，` +
        `共变域 ${inference.coChange.length} 个）`,
    );
  }

  // 3) 调 AI
  const prompt = buildGenPrompt(requirement, hits, files, {
    ...(opts.promptTemplate ? { templatePath: opts.promptTemplate } : {}),
    projectRoot: opts.repoRoot,
    kbDir: opts.kbDir ?? "kb",
    inferenceText: renderInference(inference),
  });
  const modelArg = `${opts.model.provider}/${opts.model.id}`;
  logger.info(`[gen] 提示词 ${prompt.length} 字符`);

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

  const parsed = parseGenOutput(stdout);
  if (!parsed.ok) return fail(`解析失败：${parsed.error}`, hits);

  return {
    ok: true,
    requirement,
    reqType: parsed.reqType,
    changes: parsed.changes,
    snippets: parsed.snippets,
    questions: parsed.questions,
    riskNotes: parsed.riskNotes,
    confidence: parsed.confidence,
    hits,
    filesRead: files.map((f) => ({ path: f.path, chars: f.content.length, truncated: f.truncated })),
    inference,
    raw: stdout,
    durationMs: Date.now() - started,
  };
}
