/**
 * 需求聚合 —— 报告的真正价值所在。
 *
 * 实测依据（../repositories）：
 *   同一个需求天然跨仓库：
 *     pm      aaaaaaa  Example Developer  示例项目 合同列表多条件筛选
 *     common  bbbbbbb   Example Developer  示例项目 合同列表多条件筛选
 *   按仓库罗列只会得到"pm 进了 3 个提交、common 进了 1 个"，没有信息量。
 *
 * 因此按「归一化首行」聚合，跨仓库合并成一条需求。
 * 同时过滤掉 merge commit（实测存在 "Merge branch 'master' of http://..."）。
 */

import type {
  Config,
  IncomingCommit,
  RepoAnalysis,
  Requirement,
  RequirementFileStat,
} from "./types";
import { parseNumstatZ } from "./probe";
import type { Git } from "./git";

/** 判断是否 merge commit */
export function isMergeCommit(subject: string, prefixes: string[]): boolean {
  const s = subject.trim();
  return prefixes.some((p) => s.startsWith(p));
}

/** 归一化提交首行 → 需求键 */
export function normalizeRequirement(subject: string, stripPrefixes: string[]): string {
  let s = subject.trim();
  // 去掉英文前缀（实测存在 feat:/fix:/revert:/Changes:/bpm:）
  for (const p of stripPrefixes) {
    if (s.toLowerCase().startsWith(p.toLowerCase())) {
      s = s.slice(p.length).trim();
      break;
    }
  }
  // 去掉尾部句号，避免 "xxx功能" 与 "xxx功能。" 分裂成两条
  s = s.replace(/[。．.]+$/u, "").trim();
  return s;
}

async function collectCommitFiles(
  git: Git,
  repoName: string,
  repoPath: string,
  commits: IncomingCommit[],
  cache: Map<string, RequirementFileStat[]>,
): Promise<Map<string, RequirementFileStat[]>> {
  for (const c of commits) {
    const cacheKey = `${repoPath}#${c.sha}`;
    if (cache.has(cacheKey)) continue;
    try {
      const numstat = await git.commitNumstat(repoPath, c.sha);
      cache.set(
        cacheKey,
        parseNumstatZ(numstat)
          .filter((f) => f.path !== "")
          .map<RequirementFileStat>((f) => ({
            repo: repoName,
            path: f.path,
            added: f.added,
            deleted: f.deleted,
          })),
      );
    } catch {
      cache.set(cacheKey, []);
    }
  }
  return cache;
}

export interface RequirementOptions {
  /** 单次运行最多为多少个提交抓取文件明细，防止首次跑太久 */
  maxCommitFileLookups: number;
}

export async function buildRequirements(
  analyses: RepoAnalysis[],
  config: Config,
  git: Git,
  opts: RequirementOptions,
): Promise<{ requirements: Requirement[]; truncatedFileLookup: boolean }> {
  const strip = config.report.requirementPrefixStrip;
  const mergePrefixes = config.report.mergeCommitPrefixes;
  const byKey = new Map<string, Requirement>();
  const fileCache = new Map<string, RequirementFileStat[]>();

  let lookupBudget = opts.maxCommitFileLookups;
  let truncatedFileLookup = false;

  for (const a of analyses) {
    if (a.incomingCommits.length === 0) continue;

    for (const c of a.incomingCommits) {
      if (isMergeCommit(c.subject, mergePrefixes)) continue;
      if (c.sha === "" || c.subject === "") continue;

      const key = normalizeRequirement(c.subject, strip);
      if (key === "") continue;

      let req = byKey.get(key);
      if (!req) {
        req = { key, title: key, repos: [], commits: [], files: [] };
        byKey.set(key, req);
      }
      if (!req.repos.includes(a.repo.name)) req.repos.push(a.repo.name);
      req.commits.push({
        repo: a.repo.name,
        sha: c.sha,
        author: c.author,
        date: c.date,
        subject: c.subject,
        body: c.body,
      });
    }

    // 抓文件明细（受预算限制）
    if (lookupBudget <= 0) {
      truncatedFileLookup = true;
      continue;
    }
    const take = a.incomingCommits.slice(0, lookupBudget);
    lookupBudget -= take.length;
    await collectCommitFiles(git, a.repo.name, a.repo.path, take, fileCache);

    for (const c of take) {
      const key = normalizeRequirement(c.subject, strip);
      const req = byKey.get(key);
      if (!req) continue;
      const files = fileCache.get(`${a.repo.path}#${c.sha}`) ?? [];
      for (const f of files) {
        if (!req.files.some((x) => x.repo === f.repo && x.path === f.path)) req.files.push(f);
      }
    }
  }

  const requirements = [...byKey.values()].sort((a, b) => {
    // 提交多的排前面，其次按标题
    if (b.commits.length !== a.commits.length) return b.commits.length - a.commits.length;
    return a.title.localeCompare(b.title, "zh-Hans-CN");
  });

  for (const r of requirements) {
    r.repos.sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
    r.files.sort((a, b) => a.path.localeCompare(b.path));
    r.commits.sort((a, b) => a.date.localeCompare(b.date));
  }

  return { requirements, truncatedFileLookup };
}
