/**
 * M3 前置体检 —— 在动任何仓库之前，先判断它是否"可安全操作"。
 *
 * 为什么必须做：
 *   每天 00:00 运行时，你可能正开着 IDEA。残留的 .git/index.lock 会让 merge 直接失败，
 *   若不先体检，就会把"IDE 正在用"误报成"冲突"，让你白查一遍。
 *
 * 命中 blocking 项 → 跳过该仓库，绝不尝试修复。
 * stash 残留不阻断，仅提示（--autostash 相关风险在 P2 处理）。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { PreflightIssue, PreflightResult, RepoInfo } from "./types";
import type { Git } from "./git";

export async function preflight(repo: RepoInfo, git: Git): Promise<PreflightResult> {
  const issues: PreflightIssue[] = [];

  // .git 可能是文件（worktree/submodule），一律走 git 自己解析
  let gitDir: string;
  try {
    gitDir = await git.gitDirAbs(repo.path);
  } catch (err) {
    return {
      repo,
      ok: false,
      stashCount: 0,
      issues: [
        {
          kind: "git-dir-unresolvable",
          detail: `无法解析 git 目录: ${(err as Error).message}`,
          blocking: true,
        },
      ],
    };
  }

  const exists = (p: string): boolean => {
    try {
      fs.statSync(p);
      return true;
    } catch {
      return false;
    }
  };

  if (exists(path.join(gitDir, "MERGE_HEAD"))) {
    issues.push({
      kind: "merge-in-progress",
      detail: "存在 MERGE_HEAD：仓库正处于未完成的合并状态",
      blocking: true,
    });
  }

  const rebaseMarkers = ["REBASE_HEAD", "rebase-merge", "rebase-apply"];
  for (const m of rebaseMarkers) {
    if (exists(path.join(gitDir, m))) {
      issues.push({
        kind: "rebase-in-progress",
        detail: `存在 ${m}：仓库正处于未完成的 rebase 状态`,
        blocking: true,
      });
      break;
    }
  }

  if (exists(path.join(gitDir, "CHERRY_PICK_HEAD"))) {
    issues.push({
      kind: "cherry-pick-in-progress",
      detail: "存在 CHERRY_PICK_HEAD：仓库正处于未完成的 cherry-pick 状态",
      blocking: true,
    });
  }

  if (exists(path.join(gitDir, "index.lock"))) {
    issues.push({
      kind: "index-lock",
      detail: "存在 .git/index.lock：多半是 IDEA / 手动 git 正在操作，稍后重试",
      blocking: true,
    });
  }

  if (repo.branch === null) {
    issues.push({
      kind: "detached-head",
      detail: "HEAD 处于 detached 状态，无法确定要拉取的目标分支",
      blocking: true,
    });
  }

  let stashCount = 0;
  try {
    stashCount = await git.stashCount(repo.path);
  } catch {
    stashCount = 0;
  }

  if (repo.branch !== null) {
    const remoteRef = `refs/remotes/origin/${repo.branch}`;
    const sha = await git.remoteRefSha(repo.path, remoteRef);
    if (sha === null) {
      issues.push({
        kind: "no-remote-branch",
        detail: `远端不存在 origin/${repo.branch}`,
        blocking: true,
      });
    }
  }

  return {
    repo,
    ok: !issues.some((i) => i.blocking),
    issues,
    stashCount,
  };
}
