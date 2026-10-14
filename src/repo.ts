/**
 * M2 仓库发现 —— 扫描 repoRoot 下的一级子目录，挑出 git 仓库。
 *
 * 实测背景（../repositories）：
 *  - 34 个 git 仓库，分支名不统一：master(33) / main(jzjs-dock) / 20250901(china-resources)
 *  - 因此分支名一律按仓库读取，绝不硬编码。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Config, RepoInfo } from "./types";
import type { Git } from "./git";

export interface DiscoverResult {
  repos: RepoInfo[];
  /** 被跳过的目录及原因，进报告 */
  skipped: { name: string; reason: string }[];
}

/** 明显不是仓库的目录，直接跳过，减少无谓的 git 调用 */
const IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "__pycache__",
  ".idea",
  ".vscode",
  ".worktrees",
]);

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function discoverRepos(config: Config, git: Git): Promise<DiscoverResult> {
  const root = config.repoRoot;
  const skipped: { name: string; reason: string }[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch (err) {
    throw new Error(`无法读取 repoRoot: ${root} :: ${(err as Error).message}`);
  }

  const include = new Set(config.repos.include);
  const exclude = new Set(config.repos.exclude);

  const candidates = entries
    .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !IGNORE_DIRS.has(e.name))
    .map((e) => e.name)
    .filter((name) => (include.size === 0 ? true : include.has(name)))
    .filter((name) => !exclude.has(name))
    .sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));

  const repos: RepoInfo[] = [];

  for (const name of candidates) {
    const dir = path.join(root, name);
    if (!isDirectory(dir)) {
      skipped.push({ name, reason: "不是目录" });
      continue;
    }
    if (!fs.existsSync(path.join(dir, ".git"))) {
      skipped.push({ name, reason: "无 .git（非仓库）" });
      continue;
    }

    const repoPath = dir.replace(/\\/g, "/");
    try {
      // 逐个取真实 toplevel，避免软链或子目录误判
      const toplevel = await git.revParseToplevel(repoPath);
      const branch = await git.currentBranch(repoPath);
      const headSha = await git.headSha(repoPath);
      repos.push({ name, path: toplevel, branch, headSha });
    } catch (err) {
      skipped.push({ name, reason: `读取仓库信息失败: ${(err as Error).message}` });
    }
  }

  return { repos, skipped };
}
