/**
 * K1' 知识库核心：提取 + 索引 + 生效性判定。
 *
 * ★ 设计定位（据实测定稿）：
 *    知识库是【业务规则库 + 历史决策库】，不是代码风格生成素材库。
 *    代码风格靠"读当前代码"，业务规则靠这里。
 *
 * ★ 生效性判定（K2'，由实测数据支撑）：
 *    实测三个可靠信号：
 *      甲、文件热度：52% 的文件从未被再改 → 无矛盾风险
 *          后续被改 N 次 → 置信度按 1/(1+N) 衰减
 *      乙、推翻类词：297 条提交（2.5%）含"改为/改造/重构/废弃/revert"
 *          → 命中即标 superseded
 *      丙、业务对象跨年反复改造（13 个对象）
 *          → 整体降权
 *
 * ★ 实测背景（为什么不做 30 天硬窗口）：
 *    22年新增代码行现在仍存活 76%，26 年 99.5% —— 项目是渐进演化，不是推倒重来。
 *    所以不该按时间砍，而该按"是否已被推翻"标注。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "../git";
import type { Logger } from "../logger";

// ---------------------------------------------------------------- 类型

/** 知识条目的生效性 */
export type Validity =
  | "active" // 仍然有效
  | "evolved" // 所在代码已演进（同文件后续被改）
  | "superseded"; // 被后续提交明确推翻

export interface KbFileChange {
  path: string;
  add: number;
  del: number;
  /** 业务域（从路径提取，100% 可靠） */
  domain: string;
  /** 分层（controller/service/mapper…） */
  layer: string;
}

export interface KbCommit {
  sha: string;
  repo: string;
  date: string;
  author: string;
  subject: string;
  body: string;
  /** 项目（经别名表归一） */
  project: string;
  /** 需求描述（剥掉项目前缀） */
  requirement: string;
  files: KbFileChange[];
  add: number;
  del: number;
}

/** 带生效性判定的知识条目 */
export interface KbEntry extends KbCommit {
  validity: Validity;
  /** 0~1，越大越可信 */
  confidence: number;
  /** 判定原因（可审计） */
  validityReason: string;
  /** 之后改过同一文件的提交数 */
  laterTouches: number;
}

export interface KbDoc {
  version: number;
  generatedAt: string;
  /** 项目别名表（引用 kb/projects.json） */
  entries: KbEntry[];
}

// ---------------------------------------------------------------- 路径解析

const LAYER_ORDER = [
  "controller", "feign", "client", "service", "mapper", "dao",
  "entity", "pojo", "dto", "vo", "resources", "config", "task", "job",
];

export function layerOf(p: string): string {
  const low = p.toLowerCase().replace(/\\/g, "/");
  for (const k of LAYER_ORDER) {
    if (low.includes(`/${k}/`) || low.includes(`/${k}s/`)) return k;
  }
  return "-";
}

/** 分层目录名（这些本身不是业务域，要跳过看下一段） */
const LAYER_DIRS = new Set([
  "service", "services", "controller", "controllers", "mapper", "mappers",
  "dao", "impl", "entity", "entities", "pojo", "pojos", "dto", "dtos",
  "vo", "vos", "feign", "client", "clients", "listener", "listeners",
  "task", "tasks", "job", "jobs", "scheduled", "resources", "model", "models",
  "request", "response", "config", "common", "base", "util", "utils",
]);

/**
 * 从文件路径提取业务域。
 *
 * ★ 实测踩过的 bug：
 *   原实现用 `/(entity|pojo|dto)/` 这类正则，遇到
 *     .../entity/project/ProvPilotProject.java
 *   会直接返回 "entity"（分层名），而不是真正的业务域 "project"。
 *   修正：跳过所有分层目录，取分层目录之后的【第一个非分层目录】。
 *   再退一步时才用倒数第二段。
 *
 * ★ 第二个实测 bug：API 版本号 v1 被当成业务域
 *     .../controller/v1/contract/ConContractController.java
 *   修正：加 NON_DOMAIN 过滤，继续往后找真正的业务域（contract）。
 */
const NON_DOMAIN =
  /^(v\d+|v\d+\.\d+|api|rest|impl|core|main|java|kotlin|static|webapp|mysql|oracle|postgres|dm\d*|sql|tests?)$/i;

export function domainOf(p: string): string {
  const s = p.replace(/\\/g, "/");
  let parts = s.split("/").filter(Boolean);

  // ★ 先剥掉「构建路径前缀」，否则会误命中仓库名/包名。
  //
  //   实测踩过的 bug：
  //     common/src/main/java/com/example/common/model/request/Contract/X.java
  //   第 0 段 "common" 既是仓库名又在 LAYER_DIRS 里，
  //   于是被判为分层目录，返回了第二段 "src" 当业务域。
  //   修正：先定位到源码根（src/main/java 之后的 com/xxx 包之后）。
  const srcIdx = parts.findIndex((x) => x.toLowerCase() === "src");
  if (srcIdx >= 0) {
    // 跳过 src / main / java（或 test / kotlin 等）+ 顶层包 com|org|cn
    let i = srcIdx;
    const skipTop = new Set(["src", "main", "test", "java", "kotlin", "resources", "webapp"]);
    while (i < parts.length && skipTop.has((parts[i] ?? "").toLowerCase())) i++;
    // 顶层包 + 紧随其后的 2~3 段（com/example/xxx）
    if (i < parts.length && /^(com|org|cn|net|io)$/i.test(parts[i] ?? "")) {
      i += 3; // com + 公司名 + 项目名
    }
    parts = parts.slice(Math.max(0, Math.min(i, parts.length - 2)));
  }

  // 现在从「业务目录区」开始找：跳过分层名，取第一个非分层目录
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = (parts[i] ?? "").toLowerCase();
    if (!LAYER_DIRS.has(seg)) continue;
    for (let j = i + 1; j < parts.length - 1; j++) {
      const nxt = parts[j] ?? "";
      if (!nxt || LAYER_DIRS.has(nxt.toLowerCase())) continue;
      if (/^\d{4}$/.test(nxt)) continue;
      if (NON_DOMAIN.test(nxt)) continue; // v1 / mysql 等不是业务域，继续往后看
      if (nxt.includes(".")) break;
      return nxt;
    }
  }

  // 退化：从后往前找第一个合理的目录名
  for (let i = parts.length - 2; i >= 0; i--) {
    const seg = parts[i] ?? "";
    if (!seg || /^\d{4}$/.test(seg) || seg.includes(".")) continue;
    if (LAYER_DIRS.has(seg.toLowerCase()) && seg === seg.toLowerCase()) continue;
    if (NON_DOMAIN.test(seg)) continue;
    return seg;
  }
  return "-";
}


// ---------------------------------------------------------------- 生效性判定

/** 推翻类关键词（实测 297 条命中，2.5%） */
const OVERTURN_WORDS = [
  "改造", "重构", "改为", "替换", "废弃", "作废", "回退", "revert",
  "重写", "替换为", "改成",
];

/** 判断提交首行是否含推翻类词 */
export function looksOverturn(subject: string): string | null {
  const s = subject.toLowerCase();
  for (const w of OVERTURN_WORDS) {
    if (s.includes(w.toLowerCase())) return w;
  }
  return null;
}

/**
 * 计算一条知识条目的生效性。
 *
 * @param entry        该提交
 * @param laterTouches 该提交涉及的文件，在此提交【之后】被改动的次数
 */
export function judgeValidity(
  entry: KbCommit,
  laterTouches: number,
): { validity: Validity; confidence: number; reason: string } {
  const overturn = looksOverturn(entry.subject);

  // 信号乙：明确推翻 → superseded
  if (overturn) {
    return {
      validity: "superseded",
      confidence: 0.15,
      reason: `提交信息含推翻类词「${overturn}」，该设计可能已被取代`,
    };
  }

  // 信号甲：文件后续被改 → 演进，置信度衰减
  // 实测：52% 的文件从未被再改；被改越多越可能失效
  const decay = 1 / (1 + laterTouches * 0.6);

  if (laterTouches === 0) {
    return {
      validity: "active",
      confidence: clamp(0.9 * decay + 0.1, 0, 1),
      reason: "涉及文件此后未被修改，知识仍然有效",
    };
  }
  if (laterTouches <= 2) {
    return {
      validity: "active",
      confidence: clamp(0.75 * decay + 0.1, 0, 1),
      reason: `涉及文件此后被修改 ${laterTouches} 次，仍可参考`,
    };
  }
  return {
    validity: "evolved",
    confidence: clamp(0.5 * decay + 0.05, 0, 1),
    reason: `涉及文件此后被修改 ${laterTouches} 次，代码已明显演进`,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

// ---------------------------------------------------------------- 提取

export interface ExtractOptions {
  repoRoot: string;
  /** 只处理这些日期之后的提交（ISO 日期字符串）；不传则全量 */
  since?: string;
  /** 已处理过的 sha（增量） */
  processed?: Set<string>;
  maxCommitsPerRepo?: number;
}

/**
 * 从仓库提取提交。（只读：只用 git log/show）
 *
 * ★ 不执行任何写操作，不需要网络。
 */
export async function extractCommits(
  git: Git,
  repoName: string,
  opts: ExtractOptions,
  logger: Logger,
): Promise<KbCommit[]> {
  const repoPath = `${opts.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
  const args = [
    "log",
    "--no-merges",
    "--numstat",
    "--date=short",
    "--pretty=format:@C@%H\x1f%an\x1f%ad\x1f%s\x1f%b\x1e",
  ];
  if (opts.since) args.push(`--since=${opts.since}`);
  const limit = opts.maxCommitsPerRepo ?? 0;
  if (limit > 0) args.push(`-n${limit}`);

  let raw = "";
  try {
    const r = await git.raw(repoPath, args);
    raw = r;
  } catch (err) {
    logger.warn(`[kb] ${repoName}: git log 失败 ${(err as Error).message}`);
    return [];
  }

  const commits: KbCommit[] = [];
  // 切分提交块
  const blocks = raw.split("@C@").slice(1);
  for (const blk of blocks) {
    const recEnd = blk.indexOf("\x1e");
    if (recEnd < 0) continue;
    const header = blk.slice(0, recEnd);
    const bodyRaw = blk.slice(recEnd + 1);

    const h = header.split("\x1f");
    if (h.length < 4) continue;
    const sha = (h[0] ?? "").trim();
    const author = (h[1] ?? "").trim();
    const date = (h[2] ?? "").trim();
    const subject = (h[3] ?? "").trim();
    const body = (h[4] ?? "").trim();

    if (opts.processed?.has(`${repoName}:${sha}`) || opts.processed?.has(sha)) continue;

    // 解析 numstat
    const files: KbFileChange[] = [];
    let add = 0;
    let del = 0;
    for (const ln of bodyRaw.split(/\r?\n/)) {
      const t = ln.replace(/\r$/, "");
      const parts = t.split("\t");
      if (parts.length < 3) continue;
      const a = parts[0] === "-" ? 0 : Number(parts[0]);
      const d = parts[1] === "-" ? 0 : Number(parts[1]);
      const p = (parts[2] ?? "").replace(/\\/g, "/");
      if (!p || Number.isNaN(a) || Number.isNaN(d)) continue;
      files.push({ path: p, add: a, del: d, domain: domainOf(p), layer: layerOf(p) });
      add += a;
      del += d;
    }
    if (files.length === 0) continue;

    commits.push({
      sha, repo: repoName, date, author, subject, body,
      project: "", // 由别名表填充
      requirement: "",
      files, add, del,
    });
  }

  logger.debug(`[kb] ${repoName}: 提取 ${commits.length} 条提交`);
  return commits;
}

// ---------------------------------------------------------------- 别名归一

export interface ProjectAlias {
  generic: string;
  /** 别名 → 规范项目名 */
  map: Map<string, string>;
  /** 按长度降序的别名列表（最长前缀优先） */
  sorted: string[];
}

export function loadAlias(kbDir: string): ProjectAlias {
  const file = path.posix.join(kbDir, "projects.json");
  const generic = "通用";
  const map = new Map<string, string>();
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8")) as {
      generic?: string;
      projects?: { name: string; aliases?: string[] }[];
    };
    for (const p of d.projects ?? []) {
      map.set(p.name, p.name);
      for (const a of p.aliases ?? []) map.set(a, p.name);
    }
    return {
      generic: d.generic ?? generic,
      map,
      sorted: [...map.keys()].sort((a, b) => b.length - a.length),
    };
  } catch {
    return { generic, map, sorted: [] };
  }
}

const STOP_PREFIX = new Set([
  "merge", "update", "add", "fix", "feat", "config", "changes", "change",
  "init", "initial", "remove", "delete", "modify", "test", "refactor",
  "chore", "docs", "revert", "bpm", "new", "first", "bugfix", "hotfix",
  "perf", "style", "build", "ci", "no", "yes", "ok",
  "类型", "修改", "更新", "新增", "添加", "删除", "调整", "修复", "优化",
  "完善", "补充", "提交", "合并", "上传", "回滚", "增加",
]);

/** 提取提交首行的项目前缀候选 */
export function extractPrefix(subject: string): string | null {
  let s = (subject ?? "").trim();
  if (!s) return null;
  s = s.replace(/^(revert|fixup|squash)\s*[:：]\s*/i, "");
  // 前导括号：(示例组织)项目申报 → 示例组织
  const paren = /^[（(\[【]\s*([^）)\]】]{2,20})\s*[）)\]】]/.exec(s);
  let tok: string;
  if (paren && paren[1]) {
    tok = paren[1].trim();
  } else {
    tok = s.split(/[ \t:：,，。;；、/\\\-—]/)[0]?.trim() ?? "";
  }
  if (!tok || tok.length < 2) return null;
  if (STOP_PREFIX.has(tok.toLowerCase().replace(/[:：]$/, ""))) return null;
  const hasCn = /[\u4e00-\u9fff]/.test(tok);
  const hasEn = /^[A-Za-z]{2,}$/.test(tok);
  if (!hasCn && !hasEn) return null;
  return tok;
}

/** 用别名表归一：返回 { project, requirement } */
export function resolveProject(
  subject: string,
  alias: ProjectAlias,
): { project: string; requirement: string } {
  const pref = extractPrefix(subject);
  const s = (subject ?? "").trim();
  if (pref === null) return { project: alias.generic, requirement: s };

  const direct = alias.map.get(pref);
  if (direct) {
    return { project: direct, requirement: stripPrefix(s, pref) || s };
  }
  for (const a of alias.sorted) {
    if (pref.startsWith(a)) {
      const p = alias.map.get(a);
      if (p) return { project: p, requirement: stripPrefix(s, pref) || s };
    }
  }
  return { project: alias.generic, requirement: s };
}

function stripPrefix(subject: string, prefix: string): string {
  const esc = prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^[（(\\[【]?\\s*${esc}\\s*[）)\\]】]?[\\s:：,，。;；\\-—]*`);
  return subject.replace(re, "").trim();
}
