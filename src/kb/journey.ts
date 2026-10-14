import * as fs from "node:fs";
import * as path from "node:path";
import type { KbCommit } from "./extract";
import type { KbSearch, SearchHit } from "./search";

export interface RequirementJourney {
  project: string;
  requirement: string;
  hits: SearchHit[];
  commits: KbCommit[];
  repos: string[];
  files: { repo: string; path: string; dates: string[] }[];
  timeline: { date: string; repo: string; subject: string; files: string[]; body: string }[];
  evolution: string;
}

/** 将一条新需求关联到历史需求、文件、仓库和演进时间线。 */
export function buildJourneyFromHits(query: string, hits: SearchHit[]): RequirementJourney {
  const commits = hits.flatMap((h) => h.commits).sort((a, b) => a.date.localeCompare(b.date));
  const fileMap = new Map<string, { repo: string; path: string; dates: string[] }>();
  for (const c of commits) for (const f of c.files) {
    const key = `${c.repo}\u0000${f.path}`;
    const old = fileMap.get(key);
    if (old) old.dates.push(c.date);
    else fileMap.set(key, { repo: c.repo, path: f.path, dates: [c.date] });
  }
  const evolved = commits.filter((c) => /改造|重构|改为|替换|废弃|回退|revert/i.test(c.subject));
  return {
    project: hits[0]?.project ?? "-",
    requirement: query,
    hits,
    commits,
    repos: [...new Set(commits.map((c) => c.repo))].sort(),
    files: [...fileMap.values()].sort((a, b) => a.repo.localeCompare(b.repo) || a.path.localeCompare(b.path)),
    timeline: commits.map((c) => ({ date: c.date, repo: c.repo, subject: c.subject, files: c.files.map((f) => f.path), body: c.body })),
    evolution: evolved.length > 0
      ? `发现 ${evolved.length} 条可能的演进/替换提交，生成方案时必须优先核对当前代码。`
      : "未发现明确的推翻类提交；仍需以当前代码为准。",
  };
}

export function buildRequirementJourney(query: string, search: KbSearch, limit = 12): RequirementJourney {
  return buildJourneyFromHits(query, search.search(query, limit));
}

export function renderJourney(j: RequirementJourney): string {
  const L = [`# 需求演进档案：${j.requirement}`, "", `项目：${j.project}`, `关联仓库：${j.repos.join(", ") || "-"}`, `演进判断：${j.evolution}`, "", "## 关联历史需求", ""];
  for (const h of j.hits) L.push(`- ${h.project} · ${h.requirement}（${h.firstDate} ~ ${h.lastDate}，${h.repos.join(", ")}）`);
  L.push("", "## 需求 → 文件映射", "", "| 仓库 | 文件 | 历史修改次数 |", "|---|---|---:|");
  for (const f of j.files) L.push(`| ${f.repo} | \`${f.path}\` | ${f.dates.length} |`);
  L.push("", "## 时间线", "");
  for (const t of j.timeline) L.push(`- **${t.date} ${t.repo}**：${t.subject}（${t.files.slice(0, 8).join(", ")}）`);
  return L.join("\n") + "\n";
}

export function saveJourney(j: RequirementJourney, dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const safe = j.requirement.replace(/[^\w\u4e00-\u9fff-]/g, "_").slice(0, 80) || "query";
  const file = path.join(dir, `${safe}.md`);
  fs.writeFileSync(file, renderJourney(j), "utf8");
  return file;
}
