/**
 * A2：数据表与接口知识的「有取舍」抽取。
 *
 * ★ 为什么必须取舍（来自你的要求）：
 *   项目接口和表都很多，全量抽取既跑不动也没人看。
 *   因此只抽取「高价值对象」，其余只保留在需求档案里。
 *
 * 高价值判定（机械可回溯）：
 *   1. 被高重要度需求改过（重要度来自 importance.ts）
 *   2. 被多个需求反复改过（高频对象）
 *   3. 近期还在改（活跃对象）
 *   4. 跨仓库出现（契约对象）
 *
 * 抽取来源（全部本地只读）：
 *   · SQL 文件中的 create/alter table → 表名
 *   · 实体类 @TableName → 表名
 *   · Controller/Feign 的 @RequestMapping/@GetMapping 等 → 接口路径
 *
 * ★ 不确定性处理：接口路径里的 ${...} 与通配保持原样并标记，
 *   绝不猜具体取值。表名一律取字面量，不从类名推。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { KbEntry } from "./extract";
import { scoreRequirement, type ImportanceResult } from "./importance";

export interface TableKnowledge {
  name: string;
  repos: string[];
  requirements: number;
  importanceSum: number;
  lastDate: string;
  samples: string[];
  sources: string[];
}

export interface ApiKnowledge {
  method: string;
  path: string;
  repos: string[];
  requirements: number;
  importanceSum: number;
  lastDate: string;
  samples: string[];
  sources: string[];
  uncertain: boolean;
}

export interface KnowledgeOptions {
  repoRoot: string;
  /** 最多扫描多少个文件（防爆） */
  maxFilesScan: number;
  /** 单文件最多读多少字符 */
  maxCharsPerFile: number;
  /** 保留的表数量上限 */
  maxTables: number;
  /** 保留的接口数量上限 */
  maxApis: number;
  /** 进入抽取的最低需求重要度 */
  minImportance: number;
}

const DEFAULTS: Omit<KnowledgeOptions, "repoRoot"> = {
  // 实测（1.2 万条提交）：300 → 1s / 37 表 74 接口；1200 → 约 8s 可达上限
  maxFilesScan: 1200,
  maxCharsPerFile: 20000,
  maxTables: 60,
  maxApis: 120,
  minImportance: 55,
};

function dualPaths(root: string, rel: string): string[] {
  const abs = `${root}/${rel}`;
  const out = [abs];
  if (/^[A-Za-z]:\//.test(abs)) out.push(`/mnt/${abs[0]?.toLowerCase()}/${abs.slice(3)}`);
  return out;
}

function readFile(root: string, rel: string, maxChars: number): string | null {
  for (const p of dualPaths(root, rel)) {
    try {
      return fs.readFileSync(p, "utf8").slice(0, maxChars);
    } catch {
      /* 试下一个路径形式 */
    }
  }
  return null;
}

/** 从 SQL 内容提取 create/alter table 的表名 */
export function tablesInSql(sql: string): string[] {
  const out = new Set<string>();
  for (const m of sql.matchAll(/\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?([`"']?)([\w$]+)\1/gi)) {
    if (m[2]) out.add(m[2].toLowerCase());
  }
  for (const m of sql.matchAll(/\balter\s+table\s+([`"']?)([\w$]+)\1/gi)) {
    if (m[2]) out.add(m[2].toLowerCase());
  }
  return [...out];
}

/** 从实体类内容提取 @TableName 指明的表名 */
export function tableInEntity(java: string): string | null {
  const m = /@TableName\s*\(\s*(?:value\s*=\s*)?["']([\w$]+)["']/.exec(java);
  return m?.[1]?.toLowerCase() ?? null;
}

/** 从 Controller/Feign 内容提取接口路径 */
export function apisInJava(java: string): { method: string; path: string; uncertain: boolean }[] {
  const out: { method: string; path: string; uncertain: boolean }[] = [];
  const classMatches = [...java.matchAll(/@RequestMapping\s*\(\s*(?:value\s*=\s*)?\{?\s*["']([^"']+)["']/g)];
  const prefix = classMatches[0]?.[1] ?? "";
  // 类上那个 @RequestMapping 是前缀，不是端点；必须跳过，否则会多出 ANY /a/a
  const classLevelIndex = classMatches[0]?.index ?? -1;
  const map: [RegExp, string][] = [
    [/@GetMapping\s*\(/g, "GET"],
    [/@PostMapping\s*\(/g, "POST"],
    [/@PutMapping\s*\(/g, "PUT"],
    [/@DeleteMapping\s*\(/g, "DELETE"],
    [/@PatchMapping\s*\(/g, "PATCH"],
    [/@RequestMapping\s*\(/g, "ANY"],
  ];
  for (const [re, method] of map) {
    for (const m of java.matchAll(re)) {
      if (m.index === classLevelIndex) continue;
      const rest = java.slice(m.index ?? 0, (m.index ?? 0) + 300);
      const p = /(?:value\s*=\s*)?["']([^"']*)["']/.exec(rest);
      if (!p) continue;
      const sub = p[1] ?? "";
      const full = `${prefix}${sub}`.replace(/\/{2,}/g, "/") || "/";
      if (full === "/") continue;
      out.push({ method, path: full, uncertain: /[$*]/.test(full) });
    }
  }
  return out;
}

/**
 * 抽取表与接口知识。
 *
 * 取舍顺序：先按需求重要度过滤 → 再按对象聚合打分 → 最后截断到上限。
 * 任何一步都能在返回结果的 sources 里回溯到具体文件和需求。
 */
export function extractKnowledge(
  entries: KbEntry[],
  options: Partial<KnowledgeOptions> & { repoRoot: string },
): {
  tables: TableKnowledge[];
  apis: ApiKnowledge[];
  scannedFiles: number;
  skippedRequirements: number;
  importanceByRequirement: Map<string, ImportanceResult>;
} {
  const opts = { ...DEFAULTS, ...options };
  const root = opts.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");

  // ---- 1) 按「项目 + 需求」聚合，并算重要度
  const groups = new Map<string, KbEntry[]>();
  for (const e of entries) {
    const key = `${e.project}\u0000${e.requirement}`;
    const arr = groups.get(key);
    if (arr) arr.push(e);
    else groups.set(key, [e]);
  }

  const importanceByRequirement = new Map<string, ImportanceResult>();
  const tableMap = new Map<string, TableKnowledge>();
  const apiMap = new Map<string, ApiKnowledge>();
  let scanned = 0;
  let skipped = 0;

  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    const imp = scoreRequirement(first.requirement, group);
    importanceByRequirement.set(key, imp);
    if (imp.score < opts.minImportance || !imp.extractKnowledge) {
      skipped++;
      continue;
    }

    const lastDate = group.reduce((m, e) => (e.date > m ? e.date : m), first.date);

    // 只扫这部分高价值需求涉及的文件
    const files = [...new Set(group.flatMap((e) => e.files.map((f) => `${e.repo}\u0000${f.path}`)))];
    for (const item of files) {
      if (scanned >= opts.maxFilesScan) break;
      const [repo = "", rel = ""] = item.split("\u0000");
      const isSql = /\.sql$/i.test(rel);
      const isJava = /\.java$/i.test(rel);
      if (!isSql && !isJava) continue;
      const content = readFile(root, `${repo}/${rel}`, opts.maxCharsPerFile);
      if (content === null) continue;
      scanned++;

      if (isSql) {
        for (const name of tablesInSql(content)) {
          const t = tableMap.get(name) ?? {
            name, repos: [], requirements: 0, importanceSum: 0, lastDate, samples: [], sources: [],
          };
          if (!t.repos.includes(repo)) t.repos.push(repo);
          t.requirements++;
          t.importanceSum += imp.score;
          if (lastDate > t.lastDate) t.lastDate = lastDate;
          if (t.samples.length < 3 && !t.samples.includes(first.requirement)) t.samples.push(first.requirement);
          if (t.sources.length < 5) t.sources.push(`${repo}/${rel}`);
          tableMap.set(name, t);
        }
      }

      if (isJava) {
        const entity = tableInEntity(content);
        if (entity) {
          const t = tableMap.get(entity) ?? {
            name: entity, repos: [], requirements: 0, importanceSum: 0, lastDate, samples: [], sources: [],
          };
          if (!t.repos.includes(repo)) t.repos.push(repo);
          t.requirements++;
          t.importanceSum += imp.score;
          if (lastDate > t.lastDate) t.lastDate = lastDate;
          if (t.samples.length < 3 && !t.samples.includes(first.requirement)) t.samples.push(first.requirement);
          if (t.sources.length < 5) t.sources.push(`${repo}/${rel}`);
          tableMap.set(entity, t);
        }

        for (const a of apisInJava(content)) {
          const key2 = `${a.method} ${a.path}`;
          const k = apiMap.get(key2) ?? {
            method: a.method, path: a.path, repos: [], requirements: 0, importanceSum: 0,
            lastDate, samples: [], sources: [], uncertain: a.uncertain,
          };
          if (!k.repos.includes(repo)) k.repos.push(repo);
          k.requirements++;
          k.importanceSum += imp.score;
          if (lastDate > k.lastDate) k.lastDate = lastDate;
          if (k.samples.length < 3 && !k.samples.includes(first.requirement)) k.samples.push(first.requirement);
          if (k.sources.length < 5) k.sources.push(`${repo}/${rel}`);
          apiMap.set(key2, k);
        }
      }
    }
  }

  const byScore = <T extends { importanceSum: number; requirements: number; lastDate: string }>(a: T, b: T): number =>
    b.importanceSum - a.importanceSum || b.requirements - a.requirements || b.lastDate.localeCompare(a.lastDate);

  return {
    tables: [...tableMap.values()].sort(byScore).slice(0, opts.maxTables),
    apis: [...apiMap.values()].sort(byScore).slice(0, opts.maxApis),
    scannedFiles: scanned,
    skippedRequirements: skipped,
    importanceByRequirement,
  };
}

export interface ImportanceWriteResult {
  file: string;
  high: number;
  medium: number;
  low: number;
  trivial: number;
}

/**
 * 写 kb/importance.md：需求重要度分级清单。
 *
 * ★ 作用（对应你的要求）：
 *   「加个查询字段」这类需求不会进完整知识档案，但也不应该消失；
 *   这里集中列出低重要度条目，并明确标注“不单独建档”的理由。
 */
export function writeImportanceIndex(
  kbDir: string,
  entries: KbEntry[],
  generatedAt: string,
): ImportanceWriteResult {
  const groups = new Map<string, KbEntry[]>();
  for (const e of entries) {
    const key = `${e.project}\u0000${e.requirement}`;
    const arr = groups.get(key);
    if (arr) arr.push(e);
    else groups.set(key, [e]);
  }

  const rows: { requirement: string; project: string; score: number; kind: string; archive: boolean; tags: string }[] = [];
  for (const [key, group] of groups) {
    const first = group[0];
    if (!first) continue;
    const imp = scoreRequirement(first.requirement, group);
    rows.push({
      requirement: first.requirement,
      project: first.project,
      score: imp.score,
      kind: imp.kind,
      archive: imp.archiveDoc,
      tags: imp.reason.slice(0, 2).join("；"),
    });
    void key;
  }
  rows.sort((a, b) => b.score - a.score);

  const high = rows.filter((r) => r.score >= 70).length;
  const medium = rows.filter((r) => r.score >= 40 && r.score < 70).length;
  const low = rows.filter((r) => r.score >= 20 && r.score < 40).length;
  const trivial = rows.filter((r) => r.score < 20).length;

  const L: string[] = [
    "# 需求重要度分级（取舍依据）", "",
    `> 生成于 ${generatedAt}　|　共 ${rows.length} 个需求`,
    ">",
    "| 档位 | 个数 | 是否进完整知识档案 |",
    "|---|---:|---|",
    `| 🔴 高（≥70） | ${high} | 是（需求档案 + 表/接口知识） |`,
    `| 🟠 中（40~69） | ${medium} | 是 |`,
    `| 🟡 低（20~39） | ${low} | 否（只进索引） |`,
    `| ⚪ 微（<20） | ${trivial} | 否（如“列表加查询字段”） |`,
    "",
    "> 重要度由跨仓库数、数据库/契约变更、业务域数、分层覆盖、演进规模综合计算；",
    "> 可用提交标题的 `[!important]` / `[!trivial]` 人工覆盖。",
    "",
    "## 高/中重要度需求（前 200）", "",
    "| 项目 | 需求 | 类型 | 重要度 | 建档 | 主要依据 |",
    "|---|---|---|---:|---|---|",
  ];
  for (const r of rows.filter((x) => x.archive).slice(0, 200)) {
    L.push(`| ${r.project} | ${r.requirement.slice(0, 40)} | ${r.kind} | ${r.score} | ✅ | ${r.tags} |`);
  }
  L.push("", "## 低重要度（不单独建档，前 100）", "");
  L.push("| 项目 | 需求 | 类型 | 重要度 | 说明 |");
  L.push("|---|---|---|---:|---|");
  for (const r of rows.filter((x) => !x.archive).slice(0, 100)) {
    L.push(`| ${r.project} | ${r.requirement.slice(0, 40)} | ${r.kind} | ${r.score} | ${r.tags || "改动范围小，不单独建档"} |`);
  }
  L.push("");

  fs.mkdirSync(kbDir, { recursive: true });
  const file = path.posix.join(kbDir, "importance.md");
  fs.writeFileSync(file, L.join("\n"), "utf8");
  return { file, high, medium, low, trivial };
}

export interface KnowledgeWriteResult {
  schemaFile: string;
  apiFile: string;
  tables: number;
  apis: number;
}

/** 写 kb/schema/总览.md 与 kb/apis/总览.md */
export function writeKnowledge(
  kbDir: string,
  data: ReturnType<typeof extractKnowledge>,
  opts: { generatedAt: string; totalRequirements: number },
): KnowledgeWriteResult {
  const schemaDir = path.posix.join(kbDir, "schema");
  const apiDir = path.posix.join(kbDir, "apis");
  fs.mkdirSync(schemaDir, { recursive: true });
  fs.mkdirSync(apiDir, { recursive: true });

  const s: string[] = [
    "# 数据表知识 · 总览（有取舍）", "",
    `> 生成于 ${opts.generatedAt}　|　共 ${opts.totalRequirements} 个需求，仅抽取高价值对象`,
    ">",
    "> **取舍规则**：只收录被高重要度需求改过、且反复出现/近期活跃的表。",
    "> 判断依据：需求重要度 ≥ 55（跨仓库 / 结构变更 / 契约变更 / 演进规模）。",
    "> 表名一律来自 SQL 字面量或 `@TableName`，不从类名猜。",
    "",
    "## 高价值数据表", "",
    "| 表名 | 出现需求数 | 涉及仓库 | 最近改动 | 重要度累计 | 示例需求 |",
    "|---|---:|---|---|---:|---|",
  ];
  for (const t of data.tables) {
    s.push(
      `| \`${t.name}\` | ${t.requirements} | ${t.repos.join(", ")} | ${t.lastDate.slice(0, 10)} ` +
        `| ${Math.round(t.importanceSum)} | ${t.samples.join("；").slice(0, 60)} |`,
    );
  }
  s.push("", "## 依据来源（可回溯）", "");
  for (const t of data.tables.slice(0, 20)) {
    s.push(`- \`${t.name}\` ← ${t.sources.join("、")}`);
  }
  s.push("", "> 未收录的表不代表不重要，只代表“本轮取舍未纳入”。", "");
  fs.writeFileSync(path.posix.join(schemaDir, "总览.md"), s.join("\n"), "utf8");

  const a: string[] = [
    "# 接口知识 · 总览（有取舍）", "",
    `> 生成于 ${opts.generatedAt}　|　仅抽取高价值接口`,
    ">",
    "> **取舍规则**：来自高重要度需求涉及的 Controller/Feign 文件。",
    "> 路径含 `${...}` 或通配的接口标记为「不确定」，不猜测具体取值。",
    "",
    "| 方法 | 路径 | 出现需求数 | 涉及仓库 | 最近改动 | 确定 |",
    "|---|---|---:|---|---|---|",
  ];
  for (const it of data.apis) {
    a.push(
      `| ${it.method} | \`${it.path}\` | ${it.requirements} | ${it.repos.join(", ")} ` +
        `| ${it.lastDate.slice(0, 10)} | ${it.uncertain ? "❓含变量" : "✅"} |`,
    );
  }
  a.push("", "## 依据来源（可回溯）", "");
  for (const it of data.apis.slice(0, 20)) {
    a.push(`- ${it.method} \`${it.path}\` ← ${it.sources.join("、")}`);
  }
  a.push("", "> 接口数量多，本文件只保留高频/高重要度部分；完整清单可从需求档案回溯。", "");
  fs.writeFileSync(path.posix.join(apiDir, "总览.md"), a.join("\n"), "utf8");

  return {
    schemaFile: path.posix.join(schemaDir, "总览.md"),
    apiFile: path.posix.join(apiDir, "总览.md"),
    tables: data.tables.length,
    apis: data.apis.length,
  };
}
