/**
 * K5 提交深度审计。
 *
 * ★ 设计依据（实测否决了"规则判漏改"）：
 *   tools/analyze-k5-layers.py 的实测结果：
 *     · 43.4% 的提交只改 1 层 —— 这是常态，不是漏改
 *     · 改 Controller 不改 Service 占 53%
 *     · 改 Mapper 接口不改 XML 占 91.6%
 *   靠分层规则判"漏改"会产生海量误报，**必须让 AI 读 diff 内容判断**。
 *
 * 审计维度（由 AI 完成，主控只提供材料）：
 *   1. 改了什么（事实归纳）
 *   2. 风险点（空指针 / SQL 注入 / 事务 / 并发 / 兼容性）
 *   3. 可能的遗漏（基于 diff 内容，不是规则）
 *   4. 规范符合度（分层、命名）
 *
 * ★ 输出定位：**审计是给人看的建议，不是判决**。
 *   所有结论必须带依据，不确定的必须标注。
 */

import * as fs from "node:fs";
import { run } from "../exec";
import type { Logger } from "../logger";
import type { SwitchGuard } from "../switches";
import type { Git } from "../git";

export interface AuditOptions {
  guard: SwitchGuard;
  piExe: string;
  timeoutMs: number;
  model: { provider: string; id: string; thinking?: string };
  repoRoot: string;
  /** 单个提交的 diff 最多注入多少字符 */
  maxDiffChars: number;
  /** 一次最多审计多少提交 */
  maxCommits: number;
  promptTemplate?: string;
}

export interface AuditFinding {
  /** 风险等级 */
  level: "high" | "medium" | "low" | "info";
  /** 类别 */
  kind: string;
  /** 描述 */
  detail: string;
  /** 依据（文件:行 或 代码片段） */
  evidence: string;
}

export interface CommitAudit {
  repo: string;
  sha: string;
  subject: string;
  author: string;
  date: string;
  files: number;
  add: number;
  del: number;
  ok: boolean;
  /** 改了什么（AI 归纳） */
  summary: string | null;
  findings: AuditFinding[];
  /** AI 对"是否可能漏改"的判断 */
  completeness: string | null;
  confidence: string | null;
  raw: string;
  error?: string;
  durationMs: number;
}

const DEFAULT_PROMPT = `你是代码审计助手。请审计下面这次提交（一个 git commit 的完整 diff）。

## 审计维度

请逐项检查，**只报告有实际依据的问题**：

| 维度 | 关注点 |
|---|---|
| 空指针 | 可能为 null 的返回值/参数未判空 |
| SQL | 拼接而非参数化、缺 where 条件的 update/delete |
| 事务 | 多表写入未加事务注解 |
| 并发 | 共享状态、缓存未处理竞态 |
| 兼容性 | 改了接口签名/字段类型，可能导致调用方编译失败 |
| 边界 | 数组越界、除零、集合为空 |
| 规范 | 分层错位、命名不符、魔法值未抽常量 |
| 完整性 | 基于 diff 内容判断是否有明显的"改了 A 但必须同步改 B"却漏了 |

## 严格规则

1. **必须给出证据**：每条问题都要指明文件与代码片段。没有证据的不要报。
2. **不要臆测**：看不到的东西（如类定义、调用方）不要假设。
3. **区分等级**：
   - high：可能导致线上故障或数据错误
   - medium：潜在问题，特定条件下触发
   - low：风格/规范问题
   - info：值得知道的补充信息（不是问题）
4. **宁缺毋滥**：没问题就明说"未发现明显问题"，不要为凑数而报。
5. **关于漏改**：本项目实测显示 43% 的提交只改一层，这是常态。
   所以**不要仅因为"没改 Service"就判为漏改**，必须有 diff 内容的依据
   （例如改了接口签名但没看到对应实现的调整）。

## 输出格式（严格遵守）

===SUMMARY===
（一句话说明这次提交做了什么，中文）

===FINDINGS===
（每条一行，格式：等级 | 类别 | 文件 | 描述）
（没有就写 NONE）

===COMPLETENESS===
（一句话：从 diff 看是否有明显遗漏。没有就说"未发现明显遗漏"）

===CONFIDENCE===
high / medium / low

---

## 提交信息

- 仓库：{REPO}
- 提交：{SHA}
- 作者：{AUTHOR}
- 日期：{DATE}
- 首行：{SUBJECT}
- 备注：{BODY}
- 文件数：{FILECOUNT}　增删：+{ADD}/-{DEL}

## Diff

{DIFF}

---

现在按格式输出。`;

export function buildAuditPrompt(
  meta: {
    repo: string; sha: string; author: string; date: string;
    subject: string; body: string; fileCount: number; add: number; del: number;
  },
  diff: string,
  templatePath?: string,
): string {
  let tpl = DEFAULT_PROMPT;
  try {
    if (templatePath && fs.existsSync(templatePath)) {
      tpl = fs.readFileSync(templatePath, "utf8");
    }
  } catch {
    /* 用内置 */
  }
  return tpl
    .replace(/\{REPO\}/g, meta.repo)
    .replace(/\{SHA\}/g, meta.sha)
    .replace(/\{AUTHOR\}/g, meta.author)
    .replace(/\{DATE\}/g, meta.date)
    .replace(/\{SUBJECT\}/g, meta.subject)
    .replace(/\{BODY\}/g, meta.body || "（无）")
    .replace(/\{FILECOUNT\}/g, String(meta.fileCount))
    .replace(/\{ADD\}/g, String(meta.add))
    .replace(/\{DEL\}/g, String(meta.del))
    .replace(/\{DIFF\}/g, diff);
}

export function parseAuditOutput(raw: string): {
  ok: boolean;
  summary: string | null;
  findings: AuditFinding[];
  completeness: string | null;
  confidence: string | null;
  error?: string;
} {
  const empty = { ok: false, summary: null, findings: [], completeness: null, confidence: null };
  if (!raw || raw.trim() === "") return { ...empty, error: "AI 输出为空" };

  const section = (name: string): string | null => {
    const re = new RegExp(`===\\s*${name}\\s*===([\\s\\S]*?)(?=\\n===|$)`, "i");
    const m = re.exec(raw);
    return m ? (m[1] ?? "").trim() : null;
  };

  const summaryRaw = section("SUMMARY");
  if (summaryRaw === null) return { ...empty, error: "缺少 ===SUMMARY=== 段" };
  const summary = summaryRaw.split(/\r?\n/)[0]?.trim() ?? null;

  // 解析 findings：格式「等级 | 类别 | 文件 | 描述」
  const findings: AuditFinding[] = [];
  const fRaw = section("FINDINGS");
  if (fRaw !== null && !/^none$/i.test(fRaw.trim())) {
    for (const line of fRaw.split(/\r?\n/)) {
      const t = line.replace(/^\s*[-*]\s*/, "").trim();
      if (t === "" || /^none$/i.test(t)) continue;
      const parts = t.split("|").map((x) => x.trim());
      if (parts.length < 4) continue;
      const lv = (parts[0] ?? "").toLowerCase();
      const level: AuditFinding["level"] =
        lv.includes("high") ? "high"
        : lv.includes("medium") ? "medium"
        : lv.includes("low") ? "low"
        : "info";
      findings.push({
        level,
        kind: parts[1] ?? "",
        evidence: parts[2] ?? "",
        detail: parts.slice(3).join(" | "),
      });
    }
  }

  const compRaw = section("COMPLETENESS");
  const completeness =
    compRaw === null || /^none$/i.test(compRaw) ? null : compRaw.split(/\r?\n/)[0]?.trim() ?? null;

  const confRaw = (section("CONFIDENCE") ?? "").toLowerCase();
  const confidence = confRaw.includes("high")
    ? "high"
    : confRaw.includes("medium")
      ? "medium"
      : confRaw.includes("low")
        ? "low"
        : null;

  return { ok: true, summary, findings, completeness, confidence };
}

/** 审计单个提交 */
export async function auditCommit(
  git: Git,
  repoName: string,
  sha: string,
  opts: AuditOptions,
  logger: Logger,
): Promise<CommitAudit> {
  const started = Date.now();
  const repoPath = `${opts.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
  const base: CommitAudit = {
    repo: repoName, sha, subject: "", author: "", date: "",
    files: 0, add: 0, del: 0,
    ok: false, summary: null, findings: [], completeness: null, confidence: null,
    raw: "", durationMs: 0,
  };

  // 开关判定（审计是人工主动发起的只读功能，与自动消解无关）
  const sw = opts.guard.canUseAiTools();
  if (!sw.allowed) {
    return { ...base, error: `AI 未启用（${sw.reason}）`, durationMs: Date.now() - started };
  }

  try {
    // 元信息
    const metaRaw = await git.raw(repoPath, [
      "show", sha, "--no-patch", "--format=%H\x1f%an\x1f%ad\x1f%s\x1f%b", "--date=short",
    ]);
    const parts = metaRaw.trim().split("\x1f");
    const subject = (parts[3] ?? "").trim();
    const author = (parts[1] ?? "").trim();
    const date = (parts[2] ?? "").trim();
    const body = (parts[4] ?? "").trim();

    // 文件统计
    const ns = await git.raw(repoPath, ["show", sha, "--numstat", "--format="]);
    let fileCount = 0;
    let add = 0;
    let del = 0;
    for (const ln of ns.split(/\r?\n/)) {
      const t = ln.split("\t");
      if (t.length < 3) continue;
      fileCount++;
      if (t[0] !== "-") add += Number(t[0]) || 0;
      if (t[1] !== "-") del += Number(t[1]) || 0;
    }

    // diff（限制大小）
    let diff = await git.raw(repoPath, ["show", sha, "--format=", "--no-color", "--unified=3"]);
    let truncated = false;
    if (diff.length > opts.maxDiffChars) {
      diff = diff.slice(0, opts.maxDiffChars);
      truncated = true;
    }

    const prompt = buildAuditPrompt(
      { repo: repoName, sha, author, date, subject, body, fileCount, add, del },
      diff + (truncated ? "\n…（diff 已截断，仅审计以上内容）" : ""),
      opts.promptTemplate,
    );

    const modelArg = `${opts.model.provider}/${opts.model.id}`;
    logger.info(`[audit] ${repoName}/${sha.slice(0, 8)}：prompt ${prompt.length} 字符`);

    const r = await run(opts.piExe, ["-p", "--no-tools", "--no-session", "--model", modelArg], {
      timeoutMs: opts.timeoutMs,
      stdin: prompt,
    });
    const durationMs = Date.now() - started;

    if (r.timedOut) {
      return { ...base, subject, author, date, files: fileCount, add, del,
        error: `超时（${opts.timeoutMs}ms）`, durationMs };
    }
    if (r.code !== 0) {
      return { ...base, subject, author, date, files: fileCount, add, del,
        error: `退出码 ${r.code}`, durationMs };
    }

    const parsed = parseAuditOutput(r.stdout);
    return {
      repo: repoName, sha, subject, author, date, files: fileCount, add, del,
      ok: parsed.ok,
      summary: parsed.summary,
      findings: parsed.findings,
      completeness: parsed.completeness,
      confidence: parsed.confidence,
      raw: r.stdout,
      ...(parsed.ok ? {} : { error: parsed.error }),
      durationMs,
    };
  } catch (err) {
    return { ...base, error: (err as Error).message, durationMs: Date.now() - started };
  }
}
