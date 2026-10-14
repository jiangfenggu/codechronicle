/**
 * 需求重要度与知识覆盖取舍。
 *
 * ★ 为什么需要（来自你的要求）：
 *   1) 「有时候需求就是加查询字段」—— 这种不该进完整知识档案；
 *   2) 接口和表都很多，不可能全量归档 —— 必须有取舍依据。
 *
 * 本模块只做判定，不做渲染：给出需求类型、重要度分数、是否值得归档，
 * 以及需要沉淀哪几类知识（需求档案 / 数据表 / 接口 / 决策）。
 */

import type { KbCommit } from "./extract";

export type RequirementKind =
  | "simple-field" // 加一个字段/查询条件（低重要度）
  | "query-filter" // 列表筛选调整
  | "crud" // 常规 CRUD / 主子表
  | "cross-repo" // 跨仓库契约变更
  | "schema-change" // 涉及表结构/脚本
  | "flow-file" // 流程文件、附件
  | "evaluation" // 履约评价等高风险管理域
  | "unknown";

export interface ImportanceResult {
  kind: RequirementKind;
  /** 0~100 */
  score: number;
  reason: string[];
  /** 是否值得生成独立需求档案 */
  archiveDoc: boolean;
  /** 是否值得抽取数据表/接口知识 */
  extractKnowledge: boolean;
  /** 命中的人工标记（如标题带 [!important]） */
  tagged: "important" | "trivial" | null;
}

const SIMPLE_FILE_RE = /(pojo\/(dto|vo|request)\/|\/mappers?\/|Mapper\.xml$)/i;
const QUERY_WORD_RE = /筛选|查询条件|查询字段|过滤条件|列表增加|条件查询|queryMap|过滤/;

/** 从提交标题识别人工标记，便于人工覆盖自动判定 */
function tagOf(subject: string): "important" | "trivial" | null {
  if (/\[!important\]|【重要】|\[重要\]/.test(subject)) return "important";
  if (/\[!trivial\]|【简单】|\[简单\]/.test(subject)) return "trivial";
  return null;
}

/**
 * 计算一条需求的重要度。
 *
 * 信号来源全部是机械可得的：仓库数、文件类型、业务域数、改动规模、关键词。
 * 不做主观猜测，任何加权都能在 reason 里回溯。
 */
export function scoreRequirement(
  requirement: string,
  entries: KbCommit[],
): ImportanceResult {
  const repos = new Set(entries.map((e) => e.repo));
  const files = entries.flatMap((e) => e.files);
  const domains = new Set(files.map((f) => f.domain).filter((d) => d !== "-"));
  const layers = new Set(files.map((f) => f.layer));
  const paths = files.map((f) => f.path);
  const add = entries.reduce((s, e) => s + e.add, 0);
  const del = entries.reduce((s, e) => s + e.del, 0);
  const reason: string[] = [];

  let score = 0;

  if (repos.size > 1) {
    score += 30;
    reason.push(`跨 ${repos.size} 个仓库（契约/调用链风险）`);
  } else if (repos.size === 1) {
    score += 10;
  }

  if (paths.some((p) => /\.sql$/i.test(p) || /resources\/db|migration/i.test(p))) {
    score += 25;
    reason.push("涉及数据库脚本/结构");
  }
  if (paths.some((p) => /controller\//i.test(p))) {
    score += 15;
    reason.push("涉及对外接口（Controller）");
  }
  if (paths.some((p) => /(feign|client)\//i.test(p))) {
    score += 15;
    reason.push("涉及跨服务调用契约（Feign/Client）");
  }
  if (paths.some((p) => /SysFile|sys_file|Annex|附件/i.test(p))) {
    score += 15;
    reason.push("涉及流程文件/附件");
  }
  if (domains.size >= 3) {
    score += 15;
    reason.push(`涉及 ${domains.size} 个业务域`);
  } else if (domains.size === 2) {
    score += 8;
  }
  if (layers.size >= 4) {
    score += 10;
    reason.push(`覆盖 ${layers.size} 个分层`);
  }
  if (entries.length >= 5) {
    score += 10;
    reason.push(`累计 ${entries.length} 次提交（持续演进）`);
  }
  if (/履约|评价|考核|评分|排名|加扣分|免责/.test(requirement)) {
    score += 20;
    reason.push("命中高风险管理域（履约评价）");
  }
  if (del > add * 2 && del > 50) {
    score += 10;
    reason.push(`删除量显著（-${del} 行，疑似重构/废弃）`);
  }

  // ---- 低重要度信号：只有 DTO/VO/Mapper.xml 的筛选类改动
  const simpleShaped =
    paths.length > 0 &&
    paths.every((p) => SIMPLE_FILE_RE.test(p)) &&
    paths.length <= 6 &&
    add <= 60 &&
    del <= 30;
  const queryShaped = QUERY_WORD_RE.test(requirement);
  if (simpleShaped && queryShaped) {
    score = Math.min(score, 25);
    reason.push("形态为「列表筛选/字段微调」，按低重要度处理");
  } else if (simpleShaped) {
    score = Math.min(score, 35);
    reason.push("改动集中在 DTO/VO/Mapper.xml，按中低重要度处理");
  }

  score = Math.max(0, Math.min(100, score));

  const isEvaluation = /履约|评价|考核|评分|排名|加扣分|免责/.test(requirement);
  const isFlowFile = paths.some((p) => /SysFile|sys_file|Annex|附件/i.test(p));
  // 高风险域强制进档：履约评价与流程文件出错代价远高于普通 CRUD，
  // 因此不允许因为“只改一个仓库”就被压成低重要度。
  if (isEvaluation) {
    score = Math.max(score, 65);
    reason.push("高风险管理域强制进档（履约评价）");
  }
  if (isFlowFile) {
    score = Math.max(score, 45);
    reason.push("流程文件/附件涉及一致性，强制进档");
  }

  let kind: RequirementKind = "unknown";
  if (isEvaluation) kind = "evaluation";
  else if (paths.some((p) => /\.sql$/i.test(p))) kind = "schema-change";
  else if (repos.size > 1) kind = "cross-repo";
  else if (isFlowFile) kind = "flow-file";
  else if (simpleShaped && queryShaped) kind = "query-filter";
  else if (simpleShaped) kind = "simple-field";
  else if (paths.some((p) => /controller\//i.test(p))) kind = "crud";

  const tagged = tagOf(requirement);
  if (tagged === "important") {
    score = Math.max(score, 70);
    reason.push("人工标记 [!important]，强制高重要度");
  }
  if (tagged === "trivial") {
    score = Math.min(score, 20);
    reason.push("人工标记 [!trivial]，强制低重要度");
  }

  return {
    kind,
    score,
    reason,
    archiveDoc: score >= 40,
    extractKnowledge: score >= 55,
    tagged,
  };
}

/** 知识库总文档里展示用的标签 */
export function importanceLabel(score: number): string {
  if (score >= 70) return "🔴 高";
  if (score >= 40) return "🟠 中";
  if (score >= 20) return "🟡 低";
  return "⚪ 微";
}
