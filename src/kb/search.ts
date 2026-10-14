/**
 * K4' 知识库检索。
 *
 * ★ 实测结论（tools/analyze-kb-search.py）：
 *   · 「合同列表怎么加筛选条件」→ 纯关键词检索很准（覆盖 45% 排第一）
 *   · 「合同状态怎么表示」→ 检索不准（概念性问题，需求标题里没这些词）
 *
 * 所以检索只负责"找到相关的历史需求"，**实现细节必须读当前代码**。
 *
 * 排序模型（实测调优）：
 *   得分 = (0.5 + 0.5×覆盖度) × (0.4 + 0.6×时效) × (1 + log(提交数))
 *     覆盖度 = 命中的查询词数 / 查询词总数
 *     时效   = 0.5 ^ (距今天数 / 180)      ← 半衰期 180 天
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { KbCommit } from "./extract";

export interface SearchHit {
  project: string;
  requirement: string;
  /** 命中词数 */
  hits: number;
  /** 命中词 / 查询词总数 */
  coverage: number;
  score: number;
  commits: KbCommit[];
  repos: string[];
  firstDate: string;
  lastDate: string;
  add: number;
  del: number;
  /** 业务域 */
  domains: string[];
  /** 是否已被推翻（命中推翻类词） */
  superseded: boolean;
}

/** 中英文混合分词：中文 2-gram + 英文词 */
export function tokenize(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.match(/[A-Za-z][A-Za-z0-9_]{1,}|[\u4e00-\u9fff]{2,}/g) ?? []) {
    out.add(w.toLowerCase());
  }
  for (const seg of s.match(/[\u4e00-\u9fff]{2,}/g) ?? []) {
    for (let i = 0; i < seg.length - 1; i++) {
      out.add(`${seg[i]}${seg[i + 1]}`.toLowerCase());
    }
  }
  return out;
}

export class KbSearch {
  private readonly groups = new Map<string, KbCommit[]>();
  private readonly inv = new Map<string, Set<string>>();
  /** 各需求的额外文本（文件路径、业务域），用于检索 */
  private readonly extraText = new Map<string, string>();

  constructor(commits: KbCommit[]) {
    for (const c of commits) {
      const key = `${c.project}\u0000${c.requirement}`;
      const arr = this.groups.get(key);
      if (arr) arr.push(c);
      else this.groups.set(key, [c]);
    }
    for (const [key, items] of this.groups) {
      const paths = items.flatMap((i) => i.files.map((f) => f.path));
      const domains = items.flatMap((i) => i.files.map((f) => f.domain));
      const text = `${key.replace("\u0000", " ")} ${paths.join(" ")} ${domains.join(" ")}`;
      this.extraText.set(key, text);
      for (const t of tokenize(text)) {
        const s = this.inv.get(t);
        if (s) s.add(key);
        else this.inv.set(t, new Set([key]));
      }
    }
  }

  get size(): number {
    return this.groups.size;
  }

  /** 检索 */
  search(query: string, limit = 8): SearchHit[] {
    const qs = tokenize(query);
    if (qs.size === 0) return [];

    const hitWords = new Map<string, Set<string>>();
    for (const t of qs) {
      for (const key of this.inv.get(t) ?? []) {
        const s = hitWords.get(key);
        if (s) s.add(t);
        else hitWords.set(key, new Set([t]));
      }
    }

    const today = Date.now();
    const hits: SearchHit[] = [];
    for (const [key, words] of hitWords) {
      const items = this.groups.get(key);
      if (!items || items.length === 0) continue;

      const coverage = words.size / qs.size;
      const lastDate = items.reduce((m, i) => (i.date > m ? i.date : m), items[0]?.date ?? "");
      const firstDate = items.reduce((m, i) => (i.date < m ? i.date : m), items[0]?.date ?? "");
      const days = Math.max(0, (today - Date.parse(lastDate)) / 86400000);
      const recency = 0.5 ** (days / 180);
      const scale = 1 + Math.log1p(items.length);
      const score = (0.5 + 0.5 * coverage) * (0.4 + 0.6 * recency) * scale;

      const [project = "", requirement = ""] = key.split("\u0000");

      hits.push({
        project,
        requirement,
        hits: words.size,
        coverage,
        score: Math.round(score * 1000) / 1000,
        commits: items,
        repos: [...new Set(items.map((i) => i.repo))].sort(),
        firstDate,
        lastDate,
        add: items.reduce((s, i) => s + i.add, 0),
        del: items.reduce((s, i) => s + i.del, 0),
        domains: [...new Set(items.flatMap((i) => i.files.map((f) => f.domain)))].filter(
          (d) => d !== "-",
        ).sort(),
        superseded: /改造|重构|改为|废弃|作废|回退|revert/i.test(requirement),
      });
    }

    hits.sort((a, b) => b.score - a.score);
    return hits.slice(0, limit);
  }

  /** 某需求涉及的文件（去重） */
  filesOf(hit: SearchHit): string[] {
    return [...new Set(hit.commits.flatMap((c) => c.files.map((f) => f.path)))];
  }
}

/** 从 kb/cache.json 加载提交（与知识库共用一份数据） */
export function loadKbCommits(kbDir: string): KbCommit[] {
  const file = path.posix.join(kbDir, "cache.json");
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8")) as { commits?: KbCommit[] };
    return d.commits ?? [];
  } catch {
    return [];
  }
}
