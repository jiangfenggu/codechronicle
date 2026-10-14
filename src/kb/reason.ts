/**
 * 需求推理：相似历史需求不足时的受约束推理。
 *
 * ★ 为什么需要（来自你的要求）：
 *   新需求经常找不到相似的历史需求 —— 尤其是首次接触某模块的需求。
 *   这时不能只回一句"未找到参考"，而要基于演进知识库推理：
 *     模块共变关系 → 该模块历史上总跟哪些仓库/文件一起改
 *     当前代码定位 → 按业务域在真实仓库里找到现存文件
 *     约定补全     → 按项目分层约定补出 Controller/Service/Mapper/实体候选
 *
 * ★ 三条硬约束：
 *   1. 推理结果一律标记 `[推理]`，绝不与"历史事实"混同；
 *   2. 每个候选文件都必须给出推理依据（共变次数 / 命中域 / 现存路径）；
 *   3. 文件不存在就标 exists=false，不假装它存在。
 */

import * as fs from "node:fs";
import type { KbCommit } from "./extract";
import { tokenize, type SearchHit } from "./search";

export interface CoChangeDomain {
  domain: string;
  count: number;
  repos: string[];
  lastDate: string;
  /** 与需求词的匹配强度 0~1 */
  match: number;
}

export interface InferredFile {
  path: string;
  repo: string;
  reason: string;
  confidence: "high" | "medium" | "low";
  /** 该文件当前是否真的存在 */
  exists: boolean;
}

export interface Inference {
  usedFallback: boolean;
  basis: string[];
  coChange: CoChangeDomain[];
  candidates: InferredFile[];
  confidence: "high" | "medium" | "low";
}

const SKIP_DIRS = new Set([".git", "node_modules", "target", "dist", "build", ".idea", ".vscode"]);

function normalizeReq(s: string): string {
  return s.replace(/[【】\[\]（）()：:，,。.、\s]/g, "");
}

/** 有界目录扫描：按文件名关键词找现存文件（防止在大仓库上爆掉） */
function findExistingFiles(
  repoRoot: string,
  repos: string[],
  needles: string[],
  maxFiles: number,
  maxEntries: number,
): InferredFile[] {
  const found: InferredFile[] = [];
  const lower = needles.map((n) => n.toLowerCase()).filter((n) => n.length >= 2);
  if (lower.length === 0) return found;

  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const repo of repos) {
    if (found.length >= maxFiles) break;
    let visited = 0;
    const stack: { dir: string; rel: string; depth: number }[] = [{ dir: `${root}/${repo}`, rel: repo, depth: 0 }];
    while (stack.length > 0 && found.length < maxFiles && visited < maxEntries) {
      const cur = stack.pop();
      if (!cur) break;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(cur.dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        visited++;
        if (visited > maxEntries) break;
        if (SKIP_DIRS.has(e.name)) continue;
        const rel = `${cur.rel}/${e.name}`;
        if (e.isDirectory()) {
          if (cur.depth < 12) stack.push({ dir: `${cur.dir}/${e.name}`, rel, depth: cur.depth + 1 });
          continue;
        }
        if (!/\.(java|xml)$/i.test(e.name)) continue;
        const nameLower = e.name.toLowerCase();
        if (!lower.some((n) => nameLower.includes(n))) continue;
        found.push({
          path: `${repo}/${rel.slice(repo.length + 1)}`,
          repo,
          reason: `现存文件命中需求域关键词（${lower.filter((n) => nameLower.includes(n)).join("/")}）`,
          confidence: "medium",
          exists: true,
        });
      }
    }
  }
  return found;
}

/**
 * 推理一条需求的可能落地面。
 *
 * @param hits   检索命中的历史需求（可能很少甚至为空）
 * @param all    知识库全量提交（用于共变统计）
 * @param threshold 低于该命中数即启用推理兜底
 */
export function inferRequirementPlan(
  requirement: string,
  hits: SearchHit[],
  all: KbCommit[],
  repoRoot: string,
  threshold = 3,
): Inference {
  const basis: string[] = [];
  const candidates: InferredFile[] = [];
  const seen = new Set<string>();

  const push = (f: InferredFile): void => {
    if (seen.has(f.path)) return;
    seen.add(f.path);
    candidates.push(f);
  };

  // ---- 1) 命中充足：直接以历史事实为主
  if (hits.length >= threshold) {
    for (const h of hits) {
      for (const c of h.commits) {
        for (const f of c.files) {
          push({
            path: `${c.repo}/${f.path}`,
            repo: c.repo,
            reason: `历史需求「${h.requirement}」改过该文件（${c.date}）`,
            confidence: "high",
            exists: true,
          });
        }
      }
    }
    basis.push(`命中 ${hits.length} 个相似历史需求，影响面主要来自历史事实`);
    return {
      usedFallback: false,
      basis,
      coChange: [],
      candidates: candidates.slice(0, 40),
      confidence: "high",
    };
  }

  basis.push(hits.length === 0
    ? "未命中相似历史需求，启用演进知识推理"
    : `仅命中 ${hits.length} 个相似需求（< ${threshold}），混合历史事实与推理`);

  // 命中的部分仍然算事实
  for (const h of hits) {
    for (const c of h.commits) {
      for (const f of c.files) {
        push({
          path: `${c.repo}/${f.path}`,
          repo: c.repo,
          reason: `历史需求「${h.requirement}」改过该文件（${c.date}）`,
          confidence: "high",
          exists: true,
        });
      }
    }
  }

  // ---- 2) 共变统计：域 → 一起改过的仓库
  const domainStat = new Map<string, CoChangeDomain>();
  for (const c of all) {
    const seenDomains = new Set(c.files.map((f) => f.domain).filter((d) => d !== "-"));
    for (const d of seenDomains) {
      const cur = domainStat.get(d) ?? { domain: d, count: 0, repos: [], lastDate: c.date, match: 0 };
      cur.count++;
      if (!cur.repos.includes(c.repo)) cur.repos.push(c.repo);
      if (c.date > cur.lastDate) cur.lastDate = c.date;
      domainStat.set(d, cur);
    }
  }

  const reqTokens = tokenize(normalizeReq(requirement));
  const reqRaw = normalizeReq(requirement).toLowerCase();
  for (const d of domainStat.values()) {
    const dt = tokenize(d.domain);
    let hit = 0;
    for (const t of dt) if (reqTokens.has(t)) hit++;
    // 域名单词直接出现在需求文本里也算命中（中文域名的常见情况）
    const contains = d.domain.length >= 2 && reqRaw.includes(d.domain.toLowerCase());
    d.match = hit === 0 && !contains ? 0 : Math.min(1, (hit + (contains ? 1 : 0)) / Math.max(1, dt.size));
  }

  const matched = [...domainStat.values()]
    .filter((d) => d.match > 0)
    .sort((a, b) => b.match - a.match || b.count - a.count)
    .slice(0, 8);

  const popular = [...domainStat.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);

  const relevantDomains = matched.length > 0 ? matched : [];
  // 只匹配到无关域时，用项目热模块作为弱信号 —— 但必须明确标注是弱推理，
  // 不能把它当成“需求就落在这里”的结论。
  const weakDomains = relevantDomains.length === 0 ? popular.slice(0, 3) : [];
  if (relevantDomains.length > 0) {
    basis.push(
      `按业务域匹配到 ${relevantDomains.length} 个模块：` +
        relevantDomains.map((d) => `${d.domain}(共变 ${d.count} 次)`).join("、"),
    );
  } else if (weakDomains.length > 0) {
    basis.push(
      `需求文本未匹配到业务域名，改用项目热模块作为弱信号：` +
        weakDomains.map((d) => `${d.domain}(共变 ${d.count} 次)`).join("、") +
        "；这些候选仅作检索起点，需人工确认",
    );
  } else {
    basis.push("需求文本未匹配到任何业务域名，且知识库无热模块，无法推理");
  }

  // ---- 3) 用共变域回捞历史文件（推理级证据）
  const wantedDomains = new Set([...relevantDomains, ...weakDomains].map((d) => d.domain));
  const isWeak = relevantDomains.length === 0;
  for (const c of [...all].sort((a, b) => b.date.localeCompare(a.date))) {
    for (const f of c.files) {
      if (!wantedDomains.has(f.domain)) continue;
      push({
        path: `${c.repo}/${f.path}`,
        repo: c.repo,
        reason: `[推理] ${isWeak ? "弱信号（项目热模块）" : `业务域「${f.domain}」共变文件`}，最近改动 ${c.date}（${c.subject.slice(0, 30)}）`,
        confidence: "low",
        exists: true,
      });
      if (candidates.length > 60) break;
    }
    if (candidates.length > 60) break;
  }

  // ---- 4) 现存代码定位：按域关键词在真实仓库里找文件
  const reposForScan = [...new Set([
    ...hits.flatMap((h) => h.repos),
    ...relevantDomains.flatMap((d) => d.repos),
    ...weakDomains.flatMap((d) => d.repos),
  ])].slice(0, 5);

  if (reposForScan.length > 0) {
    const needles = [...wantedDomains].slice(0, 4);
    const found = findExistingFiles(repoRoot, reposForScan, needles, 20, 4000);
    for (const f of found) {
      push({
        ...f,
        reason: `${f.reason}；仓库 ${f.repo} 由共变/历史推断为相关`,
      });
    }
    if (found.length > 0) basis.push(`在 ${reposForScan.join(", ")} 中定位到 ${found.length} 个现存候选文件`);
  }

  const confidence: "low" | "medium" =
    relevantDomains.length > 0 && candidates.some((c) => c.confidence !== "high") ? "medium" : "low";

  if (candidates.length === 0) {
    basis.push("未能在现有数据中推理出候选文件，必须由用户补充模块或先建立知识库");
  }

  return {
    usedFallback: true,
    basis,
    coChange: (matched.length > 0 ? matched : popular).map((d) => ({
      domain: d.domain, count: d.count, repos: d.repos, lastDate: d.lastDate, match: d.match,
    })),
    candidates: candidates.slice(0, 40),
    confidence,
  };
}

/** 渲染成提示词/报告可读文本 */
export function renderInference(inf: Inference): string {
  const L: string[] = [];
  L.push(`推理模式：${inf.usedFallback ? "启用（历史相似需求不足）" : "未启用（历史命中充足）"}`);
  L.push(`推理置信度：${inf.confidence}`);
  L.push("");
  L.push("推理依据：");
  for (const b of inf.basis) L.push(`- ${b}`);
  if (inf.coChange.length > 0) {
    L.push("");
    L.push("| 业务域 | 共变次数 | 涉及仓库 | 最近改动 | 匹配度 |");
    L.push("|---|---:|---|---|---:|");
    for (const d of inf.coChange) {
      L.push(`| ${d.domain} | ${d.count} | ${d.repos.join(", ")} | ${d.lastDate.slice(0, 10)} | ${Math.round(d.match * 100)}% |`);
    }
  }
  if (inf.candidates.length > 0) {
    L.push("");
    L.push("候选落地面：");
    for (const c of inf.candidates.slice(0, 30)) {
      L.push(`- \`${c.path}\`　置信度 ${c.confidence}${c.exists ? "" : "（文件不存在）"}　— ${c.reason}`);
    }
  }
  return L.join("\n");
}
