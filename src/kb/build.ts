/**
 * K1'/K2'/K3' 知识库索引与文档生成。
 *
 * 产出三类文档（对应你确认的三条设计）：
 *   ┌─ 总文档（索引 + 当前有效规则 + 作废清单）
 *   ├─ 分文档（按需求/按提交拆）
 *   └─ 模块档案（"这个模块被哪些需求改过"）
 *
 * ★ 关键设计（你确认的）：
 *   1. 定位 = 业务规则库 + 历史决策库（代码风格交给当前代码）
 *   2. 总文档 = 索引 + 当前有效规则清单，**不是内容堆叠**
 *   3. 有生效性机制（active / evolved / superseded）
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { KbCommit, KbEntry, Validity } from "./extract";
import { judgeValidity } from "./extract";

// ---------------------------------------------------------------- 生效性计算

/**
 * 计算每条知识条目的生效性。
 *
 * 需要知道"该文件在此提交之后被改过几次"。
 * 做法：先建 file → 日期序列，再对每条提交统计。
 */
export function computeValidity(commits: KbCommit[]): KbEntry[] {
  // file key → 所有修改日期（升序）
  const fileDates = new Map<string, string[]>();
  for (const c of commits) {
    for (const f of c.files) {
      const k = `${c.repo}\u0000${f.path}`;
      const arr = fileDates.get(k);
      if (arr) arr.push(c.date);
      else fileDates.set(k, [c.date]);
    }
  }
  for (const arr of fileDates.values()) arr.sort();

  return commits.map((c) => {
    let laterTouches = 0;
    for (const f of c.files) {
      const dates = fileDates.get(`${c.repo}\u0000${f.path}`) ?? [];
      // 该文件在此提交之后被改过的次数
      for (const d of dates) {
        if (d > c.date) laterTouches++;
      }
    }
    const v = judgeValidity(c, laterTouches);
    return {
      ...c,
      validity: v.validity,
      confidence: v.confidence,
      validityReason: v.reason,
      laterTouches,
    };
  });
}

// ---------------------------------------------------------------- 聚合

export interface RequirementGroup {
  project: string;
  requirement: string;
  /** 跨仓库 */
  repos: string[];
  entries: KbEntry[];
  firstDate: string;
  lastDate: string;
  /** 综合置信度：取最新一条的置信度（最新知识最可信） */
  confidence: number;
  /** 该需求涉及的业务域 */
  domains: string[];
  add: number;
  del: number;
  /** 整体生效性：全部 superseded 才算 superseded */
  validity: Validity;
}

/** 按「项目 + 需求」聚合（跨仓库合并） */
export function groupByRequirement(entries: KbEntry[]): RequirementGroup[] {
  const map = new Map<string, RequirementGroup>();
  for (const e of entries) {
    const key = `${e.project}\u0000${e.requirement}`;
    let g = map.get(key);
    if (!g) {
      g = {
        project: e.project,
        requirement: e.requirement,
        repos: [],
        entries: [],
        firstDate: e.date,
        lastDate: e.date,
        confidence: 0,
        domains: [],
        add: 0,
        del: 0,
        validity: "active",
      };
      map.set(key, g);
    }
    g.entries.push(e);
    if (!g.repos.includes(e.repo)) g.repos.push(e.repo);
    if (e.date < g.firstDate) g.firstDate = e.date;
    if (e.date > g.lastDate) g.lastDate = e.date;
    g.add += e.add;
    g.del += e.del;
    for (const f of e.files) {
      if (f.domain !== "-" && !g.domains.includes(f.domain)) g.domains.push(f.domain);
    }
  }
  for (const g of map.values()) {
    g.entries.sort((a, b) => a.date.localeCompare(b.date));

    // ★ 置信度不能只看最新一条。
    //
    //   实测踩过的 bug：最新提交的 laterTouches 必然是 0（它就是最后一改），
    //   于是用"最新一条的置信度"会把几乎所有需求都算成 active（实测 7907/8143 active）。
    //   正确做法：取所有条目的【最高】置信度 ——
    //   只要该需求在某个时点的知识是可靠的，整条需求就值得参考。
    g.confidence = g.entries.reduce((m, e) => Math.max(m, e.confidence), 0);

    // ★ 生效性同样不能只看最新一条，要看该需求的【最可靠状态】：
    //   · 只要有任意一条是 active → 需求整体 active
    //   · 否则若有 evolved → evolved
    //   · 全部 superseded → superseded
    const hasActive = g.entries.some((e) => e.validity === "active");
    const hasEvolved = g.entries.some((e) => e.validity === "evolved");
    g.validity = hasActive ? "active" : hasEvolved ? "evolved" : "superseded";

    g.repos.sort();
    g.domains.sort();
  }
  return [...map.values()].sort((a, b) => b.lastDate.localeCompare(a.lastDate));
}

export interface ModuleGroup {
  repo: string;
  domain: string;
  requirements: { project: string; requirement: string; date: string; confidence: number }[];
  repos: string[];
  count: number;
}

/** 按「仓库 + 业务域」聚合 —— 回答"这个模块被哪些需求改过" */
export function groupByModule(entries: KbEntry[]): Map<string, ModuleGroup> {
  const map = new Map<string, ModuleGroup>();
  for (const e of entries) {
    const seen = new Set<string>();
    for (const f of e.files) {
      if (f.domain === "-") continue;
      const key = `${e.repo}\u0000${f.domain}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let g = map.get(key);
      if (!g) {
        g = { repo: e.repo, domain: f.domain, requirements: [], repos: [], count: 0 };
        map.set(key, g);
      }
      g.requirements.push({
        project: e.project,
        requirement: e.requirement,
        date: e.date,
        confidence: e.confidence,
      });
      g.count++;
    }
  }
  for (const g of map.values()) {
    g.requirements.sort((a, b) => b.date.localeCompare(a.date));
  }
  return map;
}

// ---------------------------------------------------------------- 渲染

function fmtDate(iso: string): string {
  return iso.slice(0, 10);
}
function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

const VALIDITY_LABEL: Record<Validity, string> = {
  active: "✅ 有效",
  evolved: "⚠️ 已演进",
  superseded: "❌ 已推翻",
};

/** 生成「总文档」—— 索引 + 当前有效规则 + 作废清单 */
export function renderIndexDoc(
  _entries: KbEntry[],
  groups: RequirementGroup[],
  modules: Map<string, ModuleGroup>,
  opts: { generatedAt: string; totalCommits: number; detailedThreshold: number },
): string {
  const L: string[] = [];
  const active = groups.filter((g) => g.validity === "active");
  const evolved = groups.filter((g) => g.validity === "evolved");
  const superseded = groups.filter((g) => g.validity === "superseded");

  L.push("# 项目需求知识库 · 总文档");
  L.push("");
  L.push(`> 生成于 ${opts.generatedAt}　|　覆盖 ${opts.totalCommits} 条提交　|　${groups.length} 个需求`);
  L.push("");
  L.push("## 怎么用这份文档");
  L.push("");
  L.push("| 你想知道 | 看哪一节 |");
  L.push("|---|---|");
  L.push("| 现在有哪些业务规则 | 第一节「当前有效的需求」 |");
  L.push("| 某个模块被什么改过 | 第三节「模块档案」 |");
  L.push("| 某个做法现在还算数吗 | 看需求条目的生效性标记 |");
  L.push("| 哪些做法已被推翻 | 第二节「已推翻（勿参考）」 |");
  L.push("");
  L.push("**生效性标记含义**：");
  L.push("");
  L.push("| 标记 | 含义 | 置信度 |");
  L.push("|---|---|---|");
  L.push("| ✅ 有效 | 涉及文件此后未被再改，或改动很少 | 高 |");
  L.push("| ⚠️ 已演进 | 涉及文件此后被反复修改，代码已明显变化 | 中 |");
  L.push("| ❌ 已推翻 | 提交信息含「改造/重构/改为/废弃/revert」等 | 低 |");
  L.push("");
  L.push("> ⚠️ **本知识库定位**：业务规则与历史决策的索引。");
  L.push("> **代码风格、分层规范请直接读当前代码** —— 那比历史 diff 有效得多。");
  L.push("");

  // 统计
  L.push("## 概览");
  L.push("");
  L.push("| 状态 | 需求数 | 占比 |");
  L.push("|---|---:|---:|");
  L.push(`| ✅ 有效 | ${active.length} | ${pct(active.length / Math.max(groups.length, 1))} |`);
  L.push(`| ⚠️ 已演进 | ${evolved.length} | ${pct(evolved.length / Math.max(groups.length, 1))} |`);
  L.push(`| ❌ 已推翻 | ${superseded.length} | ${pct(superseded.length / Math.max(groups.length, 1))} |`);
  L.push("");

  // 项目分布
  const byProj = new Map<string, number>();
  for (const g of groups) byProj.set(g.project, (byProj.get(g.project) ?? 0) + 1);
  L.push("### 按项目分布（Top 20）");
  L.push("");
  L.push("| 项目 | 需求数 |");
  L.push("|---|---:|");
  for (const [p, n] of [...byProj.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
    L.push(`| ${p} | ${n} |`);
  }
  L.push("");

  // 第一节：当前有效
  L.push("## 一、当前有效的需求");
  L.push("");
  L.push("> 这些需求的代码大概率仍然存在。可作为业务规则参考。");
  L.push("");
  L.push("| 项目 | 需求 | 仓库 | 时间 | 业务域 | 置信度 |");
  L.push("|---|---|---|---|---|---:|");
  for (const g of active.slice(0, 200)) {
    L.push(
      `| ${g.project} | ${trunc(g.requirement, 46)} | ${g.repos.length} | ${fmtDate(g.lastDate)} ` +
        `| ${g.domains.slice(0, 3).join(", ") || "-"} | ${pct(g.confidence)} |`,
    );
  }
  if (active.length > 200) L.push(`| … | 另有 ${active.length - 200} 个 | | | | |`);
  L.push("");

  // 第二节：已推翻
  if (superseded.length > 0) {
    L.push("## 二、已推翻（勿参考）");
    L.push("");
    L.push("> ⚠️ **这些做法已被后续提交取代。AI 生成代码时不应参考。**");
    L.push("");
    L.push("| 项目 | 需求 | 时间 | 推翻原因 |");
    L.push("|---|---|---|---|");
    for (const g of superseded.slice(0, 100)) {
      const latest = g.entries[g.entries.length - 1];
      L.push(
        `| ${g.project} | ${trunc(g.requirement, 40)} | ${fmtDate(g.lastDate)} ` +
          `| ${trunc(latest?.validityReason ?? "", 60)} |`,
      );
    }
    L.push("");
  }

  // 第三节：模块档案
  L.push("## 三、模块档案");
  L.push("");
  L.push("> **改某个模块前，先看这里。**");
  L.push("> 按「仓库 + 业务域」聚合，列出改过它的需求（按时间倒序）。");
  L.push("");
  const modList = [...modules.values()].sort((a, b) => b.count - a.count);
  L.push(`共 ${modList.length} 个模块。下面列出改动最多的 30 个：`);
  L.push("");
  for (const m of modList.slice(0, 30)) {
    L.push(`### ${m.repo} / ${m.domain}`);
    L.push("");
    L.push(`改动 ${m.count} 次。近期需求：`);
    L.push("");
    L.push("| 日期 | 项目 | 需求 | 置信度 |");
    L.push("|---|---|---|---:|");
    for (const r of m.requirements.slice(0, 12)) {
      L.push(`| ${r.date} | ${r.project} | ${trunc(r.requirement, 44)} | ${pct(r.confidence)} |`);
    }
    L.push("");
  }

  // 第四节：已演进
  if (evolved.length > 0) {
    L.push("## 四、已演进（参考时留意）");
    L.push("");
    L.push("> 这些需求涉及的代码后来被反复改过。规则可能仍有效，但**实现细节已变**。");
    L.push("");
    L.push("| 项目 | 需求 | 时间 | 后续修改次数 | 置信度 |");
    L.push("|---|---|---|---:|---:|");
    for (const g of evolved.slice(0, 80)) {
      const latest = g.entries[g.entries.length - 1];
      L.push(
        `| ${g.project} | ${trunc(g.requirement, 42)} | ${fmtDate(g.lastDate)} ` +
          `| ${latest?.laterTouches ?? 0} | ${pct(g.confidence)} |`,
      );
    }
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("### 关于本知识库");
  L.push("");
  L.push("| 项 | 说明 |");
  L.push("|---|---|");
  L.push("| 数据来源 | `git log --numstat`（只读，不触碰工作区） |");
  L.push("| 生效性判定 | 文件热度衰减 + 推翻类词检测（实测支撑，见 docs/15） |");
  L.push("| 能回答 | 改了什么、涉及哪些模块、是否仍有效 |");
  L.push("| **不能回答** | **为什么这么改**（除非提交写了 body） |");
  L.push("| 定位 | 业务规则索引。**代码风格请读当前代码** |");
  L.push("");

  return L.join("\n");
}

/** 生成「需求分文档」 */
export function renderRequirementDoc(g: RequirementGroup): string {
  const L: string[] = [];
  L.push(`# ${g.project} · ${g.requirement}`);
  L.push("");
  L.push(`> 生效性：**${VALIDITY_LABEL[g.validity]}**　|　置信度 ${pct(g.confidence)}`);
  L.push("");
  L.push("## 概要");
  L.push("");
  L.push(`- 涉及仓库：**${g.repos.join(", ")}**`);
  L.push(`- 业务域：${g.domains.join(", ") || "-"}`);
  L.push(`- 时间：${fmtDate(g.firstDate)} ~ ${fmtDate(g.lastDate)}`);
  L.push(`- 提交数：${g.entries.length}`);
  L.push(`- 代码变化：+${g.add} / -${g.del}`);
  L.push("");

  L.push("## 提交明细");
  L.push("");
  L.push("| 日期 | 仓库 | 作者 | 生效性 | 置信度 | 提交 |");
  L.push("|---|---|---|---|---:|---|");
  for (const e of g.entries) {
    L.push(
      `| ${e.date} | ${e.repo} | ${e.author} | ${VALIDITY_LABEL[e.validity]} ` +
        `| ${pct(e.confidence)} | ${trunc(e.subject, 46)} |`,
    );
  }
  L.push("");

  L.push("## 涉及文件");
  L.push("");
  L.push("| 仓库 | 文件 | 分层 | 业务域 | 变化 |");
  L.push("|---|---|---|---|---|");
  const seen = new Set<string>();
  for (const e of g.entries) {
    for (const f of e.files) {
      const k = `${e.repo}\u0000${f.path}`;
      if (seen.has(k)) continue;
      seen.add(k);
      L.push(`| ${e.repo} | \`${f.path}\` | ${f.layer} | ${f.domain} | +${f.add}/-${f.del} |`);
    }
  }
  L.push("");

  L.push("## 为什么");
  L.push("");
  const withBody = g.entries.filter((e) => e.body.trim() !== "");
  if (withBody.length > 0) {
    for (const e of withBody.slice(0, 8)) {
      L.push(`- [作者备注] ${e.body.replace(/\s+/g, " ").slice(0, 200)}`);
    }
    const missing = g.entries.length - withBody.length;
    if (missing > 0) {
      L.push(`- ${missing} 条提交无作者备注（无权威来源，如需推测可开启 AI 归纳）`);
    }
  } else {
    L.push("全部提交均无作者备注 —— **没有权威的「为什么」来源**。");
    L.push("");
    L.push("> 若需要，可开启 `switches.resolve.ai` 让 AI 从 diff 反推，");
    L.push("> 但结果会标注为 `[推测]`，不是事实。");
  }
  L.push("");

  L.push("---");
  L.push("");
  L.push("> 数据来源：`git log --numstat`（只读）");
  L.push("");
  return L.join("\n");
}

function trunc(s: string, n: number): string {
  const t = s.replace(/\|/g, "/").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

// ---------------------------------------------------------------- 落盘

export interface WriteResult {
  indexFile: string;
  reqDir: string;
  reqCount: number;
  moduleCount: number;
}

export interface WriteDocsOptions {
  generatedAt: string;
  /**
   * 生成独立文档的最低「重要度」。低于阈值的只进总文档索引，不单独出文件。
   *
   * ★ 为什么需要：
   *   实测全量跑出 8143 个需求 / 8109 篇文档 / 39MB。
   *   其中「通用」桶占 5862 个（71%），多为零散改动的碎片。
   *   全部出文档既占空间，也让人无从下手。
   *
   * 重要度 = 提交数 × 覆盖面（仓库数）× 时效 × 置信度
   */
  minScore: number;
  /** 最多生成多少篇（防极端情况） */
  maxDocs: number;
}

/** 计算一个需求的重要度（0~5 左右） */
export function requirementScore(g: RequirementGroup): number {
  const commits = Math.min(g.entries.length, 10);
  const repos = Math.min(g.repos.length, 5);
  const domains = Math.min(g.domains.length, 5);
  // 时效：越近越重要（与 switches 无关，纯排序用）
  const days = Math.max(0, Math.round((Date.now() - Date.parse(g.lastDate)) / 86400000));
  const recency = 0.5 ** (days / 180); // 半衰期 180 天
  const score =
    (1 + Math.log1p(commits)) *
    (1 + 0.4 * (repos - 1)) *
    (1 + 0.2 * (domains - 1)) *
    (0.5 + 0.5 * recency) *
    (0.4 + 0.6 * g.confidence);
  return Math.round(score * 100) / 100;
}

export function writeKbDocs(
  outDir: string,
  entries: KbEntry[],
  opts: WriteDocsOptions,
): WriteResult {
  const groups = groupByRequirement(entries);
  const modules = groupByModule(entries);

  const reqDir = path.posix.join(outDir, "requirements");
  fs.mkdirSync(reqDir, { recursive: true });

  // 按重要度排序，取前 maxDocs 个且超过阈值者，生成独立文档
  const scored = groups
    .map((g) => ({ g, score: requirementScore(g) }))
    .sort((a, b) => b.score - a.score);

  let reqCount = 0;
  const written: { file: string; score: number }[] = [];
  for (const { g, score } of scored) {
    if (score < opts.minScore) break;
    if (reqCount >= opts.maxDocs) break;
    const safeP = safeName(g.project);
    const safeR = safeName(g.requirement).slice(0, 60) || "untitled";
    const file = path.posix.join(reqDir, `${safeP}__${safeR}.md`);
    fs.writeFileSync(file, renderRequirementDoc(g), "utf8");
    written.push({ file, score });
    reqCount++;
  }

  // 总文档
  const indexDoc = renderIndexDoc(entries, groups, modules, {
    generatedAt: opts.generatedAt,
    totalCommits: entries.length,
    detailedThreshold: opts.minScore,
  });
  const indexFile = path.posix.join(outDir, "总文档.md");
  fs.writeFileSync(indexFile, indexDoc, "utf8");

  return { indexFile, reqDir, reqCount, moduleCount: modules.size };
}

export function safeName(s: string): string {
  return s.replace(/[^\w\u4e00-\u9fff\-]/g, "_").replace(/_+/g, "_").slice(0, 80);
}
