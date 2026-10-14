/**
 * M6/M9/M10 拉取执行 + 门禁校验 + 失败还原。
 *
 * ★ 本文件是整个项目风险最高的地方，设计全部来自 tools/verify-p2.sh 的实测结论。
 *
 * 核心实测结论（务必读完再改）：
 *
 *   陷阱：FF + autostash pop 冲突时，merge 退出码 = 0，
 *         但工作区有冲突标记、stash 未 pop、MERGE_HEAD 不存在。
 *         => 退出码不可信；merge --abort 在此时不可用。
 *
 *   因此：
 *     ① 只对 outcome === "would-update"（无重叠）的仓库执行 merge，
 *        从源头避开该陷阱；
 *     ② 事后必须独立校验 unmerged / markers / stash，
 *        绝不采信退出码；
 *     ③ 还原路径必须覆盖"无 MERGE_HEAD"的情况。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "./git";
import type { Logger } from "./logger";
import type { RepoAnalysis } from "./types";
import { backupRepo, type BackupResult } from "./backup";

export type MergeAttempt =
  | "merged" // 干净合并，已校验
  | "skipped-overlap" // 有重叠，主动跳过（避开陷阱）
  | "skipped-untracked" // 未跟踪碰撞，主动跳过
  | "skipped-not-behind" // 没有新提交
  | "skipped-locked" // 仓库被锁占用
  | "skipped-idempotent" // 同一 SHA 已成功处理过
  | "backup-failed" // 备份不可靠，中止
  | "merge-failed" // merge 报错且无法还原
  | "verify-failed-restored" // 校验不过，已成功还原
  | "verify-failed-unrestored"; // 校验不过，还原也不完整（最高级告警）

export interface MergeResult {
  repo: string;
  attempt: MergeAttempt;
  /** 合并后的 HEAD（成功时） */
  newHeadSha: string | null;
  backup: BackupResult | null;
  /** 校验细节 */
  verify: {
    unmergedPaths: string[];
    filesWithMarkers: string[];
    stashCount: number;
    exitCode: number;
  } | null;
  /** 还原是否完成且状态与操作前一致 */
  restored: boolean;
  notes: string[];
  error?: string;
  durationMs: number;
}

/** 采集“当前状态指纹”，用于验证还原是否与原状一致 */
async function stateFingerprint(git: Git, repoPath: string): Promise<string> {
  const recs = await git.statusPorcelainZ(repoPath);
  return recs
    .map((r) => `${r.xy} ${r.path}`)
    .sort()
    .join("\n");
}

/**
 * 采已暂存路径集合。
 *
 * 用途：autostash 的 stash pop 默认不还原 index 状态，
 * 可能把“已暂存”变成“未暂存”（内容不丢，但暂存边界会变）。
 * 这类变化必须被如实报告，不能默默吞掉。
 */
async function stagedPaths(git: Git, repoPath: string): Promise<string[]> {
  const recs = await git.statusPorcelainZ(repoPath);
  return recs
    .filter((r) => "MADRCU".includes(r.xy[0] ?? " "))
    .map((r) => r.path)
    .sort();
}

/**
 * 还原到操作前状态。
 *
 * 覆盖两条路径（实测得出）：
 *   有 MERGE_HEAD → git merge --abort
 *   无 MERGE_HEAD → reset --hard 到旧 HEAD（此时改动在 stash 里，且我们有 patch 备份）
 * 然后用 patch 还原已跟踪改动，再复制回未跟踪文件。
 */
async function restore(
  git: Git,
  logger: Logger,
  opts: {
    repoPath: string;
    repoName: string;
    backup: BackupResult;
    originalFingerprint: string;
    /** merge 前已经存在的 stash；以 SHA 识别，避免新增 stash 导致 stash@{n} 整体重编号 */
    stashBefore: { ref: string; sha: string }[];
  },
): Promise<{ ok: boolean; detail: string[] }> {
  const detail: string[] = [];
  const { repoPath, backup } = opts;

  // ---- 步骤 1：清除未完成的合并状态
  const aborted = await git.mergeAbort(repoPath);
  if (aborted) {
    detail.push("merge --abort 成功");
  } else {
    detail.push("无 MERGE_HEAD（陷阱场景），改用 reset --hard 回到旧 HEAD");
    try {
      await git.resetHard(repoPath, backup.headSha);
      detail.push(`reset --hard ${backup.headSha.slice(0, 8)} 完成`);
    } catch (err) {
      detail.push(`reset --hard 失败：${(err as Error).message}`);
      return { ok: false, detail };
    }
  }

  // ---- 步骤 2：只恢复本次 merge 新建的 autostash，绝不触碰用户原有 stash
  const stashNow = await git.stashEntries(repoPath);
  const beforeShas = new Set(opts.stashBefore.map((x) => x.sha));
  const createdByThisRun = stashNow.filter((entry) => !beforeShas.has(entry.sha));
  if (createdByThisRun.length === 1) {
    const entry = createdByThisRun[0] as { ref: string; sha: string };
    const popped = await git.stashPopRef(repoPath, entry.ref);
    detail.push(popped
      ? `本次 autostash ${entry.ref} (${entry.sha.slice(0, 8)}) 恢复成功`
      : `本次 autostash ${entry.ref} (${entry.sha.slice(0, 8)}) 恢复失败，stash 已保留`);
  } else if (createdByThisRun.length > 1) {
    detail.push(`检测到 ${createdByThisRun.length} 条新增 stash，来源不唯一，拒绝自动 pop：${createdByThisRun.map((x) => x.sha.slice(0, 8)).join(", ")}`);
  } else if (opts.stashBefore.length > 0) {
    detail.push(`保留用户原有 ${opts.stashBefore.length} 条 stash，未执行 pop`);
  }

  // ---- 步骤 3：若 stash 未精确恢复原状态，用分层 patch 重建 index/worktree
  let afterStash = await stateFingerprint(git, repoPath);
  if (afterStash !== opts.originalFingerprint &&
      (backup.stagedPatchFile !== null || backup.unstagedPatchFile !== null)) {
    detail.push("stash 未精确恢复原状态，使用 staged/unstaged 分层补丁重建");
    try {
      await git.resetHard(repoPath, backup.headSha);
      if (backup.stagedPatchFile !== null) {
        const staged = await git.applyPatchToIndex(repoPath, backup.stagedPatchFile);
        if (!staged.ok) detail.push(`staged patch 恢复失败：${staged.stderr.trim().slice(0, 120)}`);
      }
      if (backup.unstagedPatchFile !== null) {
        const unstaged = await git.applyPatch(repoPath, backup.unstagedPatchFile);
        if (!unstaged.ok) detail.push(`unstaged patch 恢复失败：${unstaged.stderr.trim().slice(0, 120)}`);
      }
      afterStash = await stateFingerprint(git, repoPath);
      if (afterStash === opts.originalFingerprint) {
        detail.push("分层补丁恢复成功（暂存边界已保留）");
        if (createdByThisRun.length === 1) {
          const stale = createdByThisRun[0] as { ref: string; sha: string };
          const current = (await git.stashEntries(repoPath)).find((x) => x.sha === stale.sha);
          const dropped = current ? await git.stashDropRef(repoPath, current.ref) : true;
          detail.push(dropped
            ? `已删除本次残留 autostash ${stale.sha.slice(0, 8)}`
            : `本次 autostash ${stale.sha.slice(0, 8)} 未删除，需人工确认`);
        }
      } else {
        detail.push("分层补丁后状态仍与原状态不一致");
      }
    } catch (err) {
      detail.push(`分层补丁恢复异常：${(err as Error).message}`);
    }
  } else if (backup.patchFile !== null) {
    detail.push("stash 已恢复原状态，无需重复应用 patch");
  }

  // ---- 步骤 4：复制回未跟踪文件（只补不存在的，绝不覆盖）
  for (const rel of backup.untrackedBackedUp) {
    const isDir = rel.endsWith("/");
    const cleanRel = isDir ? rel.slice(0, -1) : rel;
    const src = path.posix.join(backup.dir, "untracked", cleanRel);
    const dst = path.posix.join(repoPath, cleanRel);
    try {
      if (!fs.existsSync(dst)) {
        if (isDir) {
          copyDir(src, dst);
        } else {
          fs.mkdirSync(path.posix.dirname(dst), { recursive: true });
          fs.copyFileSync(src, dst);
        }
        detail.push(`未跟踪条目已恢复：${rel}`);
      }
    } catch (err) {
      detail.push(`未跟踪条目恢复失败 ${rel}：${(err as Error).message}`);
    }
  }

  // ---- 步骤 5：★ 验证还原结果与操作前一致
  try {
    const now = await stateFingerprint(git, repoPath);
    if (now === opts.originalFingerprint) {
      detail.push("状态校验通过：与操作前完全一致");
      return { ok: true, detail };
    }
    detail.push("状态校验不通过：与操作前不一致（见下方差异）");
    detail.push(diffText(opts.originalFingerprint, now));
    logger.error(`[还原] ${opts.repoName} 状态与原状不一致`);
    return { ok: false, detail };
  } catch (err) {
    detail.push(`状态校验异常：${(err as Error).message}`);
    return { ok: false, detail };
  }
}

function diffText(before: string, after: string): string {
  const b = new Set(before.split("\n").filter(Boolean));
  const a = new Set(after.split("\n").filter(Boolean));
  const onlyBefore = [...b].filter((x) => !a.has(x)).slice(0, 10);
  const onlyAfter = [...a].filter((x) => !b.has(x)).slice(0, 10);
  const out: string[] = [];
  if (onlyBefore.length) out.push(`  操作前有、现在没有: ${onlyBefore.join(" | ")}`);
  if (onlyAfter.length) out.push(`  现在有、操作前没有: ${onlyAfter.join(" | ")}`);
  return out.join("\n") || "  (集合相同但顺序/计数不同)";
}

function copyDir(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.posix.join(src, e.name);
    const d = path.posix.join(dst, e.name);
    if (e.isDirectory()) copyDir(s, d);
    else if (e.isFile()) fs.copyFileSync(s, d);
  }
}

/**
 * 对一个仓库执行拉取。
 *
 * 只有在 analysis.outcome === "would-update" 时才真正 merge。
 * 其余情况一律跳过并说明原因 —— 这是"严"的落地。
 */
export async function mergeRepo(
  git: Git,
  logger: Logger,
  analysis: RepoAnalysis,
  opts: {
    backupRoot: string;
    runId: string;
    /** 每个仓库的操作超时 */
    timeoutMs: number;
  },
): Promise<MergeResult> {
  const repoName = analysis.repo.name;
  const repoPath = analysis.repo.path;
  const startedAt = Date.now();
  const notes: string[] = [];
  const base: MergeResult = {
    repo: repoName,
    attempt: "skipped-not-behind",
    newHeadSha: null,
    backup: null,
    verify: null,
    restored: false,
    notes,
    durationMs: 0,
  };

  // ---------- 门禁 0：只对"无重叠"的仓库动手 ----------
  if (analysis.outcome === "would-conflict") {
    base.attempt = "skipped-overlap";
    base.durationMs = Date.now() - startedAt;
    notes.push(
      `本地与远端在 ${analysis.collision.tracked.length} 个文件上重叠，主动跳过 merge。`,
    );
    notes.push(
      "原因：实测发现 FF + autostash pop 冲突时 merge 退出码为 0，无法可靠判定，因此从源头避开。",
    );
    return base;
  }
  if (analysis.outcome === "would-block-untracked") {
    base.attempt = "skipped-untracked";
    base.durationMs = Date.now() - startedAt;
    notes.push(
      `${analysis.collision.untracked.length} 个本地未跟踪文件会被远端新增文件覆盖，主动跳过。`,
    );
    return base;
  }
  if (analysis.outcome !== "would-update") {
    base.attempt = "skipped-not-behind";
    base.durationMs = Date.now() - startedAt;
    notes.push(`outcome=${analysis.outcome}，无需拉取`);
    return base;
  }

  const branch = analysis.repo.branch as string;
  const originalFingerprint = await stateFingerprint(git, repoPath);
  const originalHead = analysis.repo.headSha;
  const stashBefore = await git.stashEntries(repoPath);
  const stagedBefore = await stagedPaths(git, repoPath);

  // ---------- 第 1 道防线：快照备份 ----------
  // 未跟踪文件只在"会被远端新增覆盖"时才需要备份；
  // 走到这里说明没有碰撞，所以只备已跟踪改动。
  const backup = await backupRepo(git, logger, {
    repoPath,
    repoName,
    backupRoot: opts.backupRoot,
    runId: opts.runId,
    headSha: originalHead,
    untrackedPaths: [],
  });
  base.backup = backup;

  if (!backup.ok) {
    base.attempt = "backup-failed";
    base.error = backup.error ?? "备份失败";
    base.durationMs = Date.now() - startedAt;
    notes.push(`备份不可靠，已中止（${base.error}）`);
    return base;
  }
  if (!backup.patchCheckOk) {
    base.attempt = "backup-failed";
    base.error = "patch 校验未通过";
    base.durationMs = Date.now() - startedAt;
    notes.push("patch 备份无法干净应用，已中止（不硬来）");
    return base;
  }
  notes.push(
    `备份完成：HEAD=${originalHead.slice(0, 8)}，patch ${backup.patchBytes} 字节（已校验可应用）`,
  );

  // ---------- 第 2 道防线：隔离合并 ----------
  let exitCode = -1;
  try {
    const r = await git.mergeAutostash(repoPath, `origin/${branch}`);
    exitCode = r.code;
    if (r.code === 1) {
      notes.push(`merge 返回 1（冲突或未跟踪碰撞）：${r.stderr.trim().split(/\r?\n/).slice(0, 2).join(" | ")}`);
    }
  } catch (err) {
    base.attempt = "merge-failed";
    base.error = (err as Error).message;
    base.durationMs = Date.now() - startedAt;
    notes.push(`merge 执行异常：${base.error}`);
  }

  // ---------- 第 3 道防线：事后校验（★ 不看退出码）----------
  const unmergedPaths = await git.unmergedPaths(repoPath);
  const filesWithMarkers = await git.filesWithConflictMarkers(repoPath, unmergedPaths);
  const stashAfter = await git.stashEntries(repoPath);
  const stashUnchanged =
    stashAfter.length === stashBefore.length &&
    stashAfter.every((entry, i) => entry.sha === stashBefore[i]?.sha);

  base.verify = { unmergedPaths, filesWithMarkers, stashCount: stashAfter.length, exitCode };

  const verifyOk =
    base.attempt !== "merge-failed" &&
    unmergedPaths.length === 0 &&
    filesWithMarkers.length === 0 &&
    stashUnchanged;

  if (verifyOk) {
    base.attempt = "merged";
    base.newHeadSha = await git.headSha(repoPath);
    base.durationMs = Date.now() - startedAt;
    notes.push(
      `合并成功：${originalHead.slice(0, 8)} → ${base.newHeadSha.slice(0, 8)}（unmerged=0 markers=0 stash未变化）`,
    );

    // 暂存边界核对：autostash 的 pop 默认不还原 index
    const stagedAfter = await stagedPaths(git, repoPath);
    const lost = stagedBefore.filter((p) => !stagedAfter.includes(p));
    if (lost.length > 0) {
      notes.push(
        `⚠️ 暂存边界发生变化：${lost.length} 个文件由已暂存变为未暂存（${lost.slice(0, 5).join(", ")}）；` +
          `内容未丢，请核对 git status 后自行重新暂存`,
      );
    }
    return base;
  }

  // ---------- 第 4 道防线：失败即还原 ----------
  notes.push(
    `校验未通过：unmerged=${unmergedPaths.length} markers=${filesWithMarkers.length} ` +
      `stash=${stashAfter.length}（操作前 ${stashBefore.length}） merge退出码=${exitCode}`,
  );
  if (exitCode === 0 && unmergedPaths.length > 0) {
    notes.push("⚠️ 命中已知陷阱：merge 退出码为 0 但实际存在未合并文件");
  }
  if (unmergedPaths.length > 0) {
    notes.push(`未合并文件：${unmergedPaths.slice(0, 10).join(", ")}`);
  }

  const rest = await restore(git, logger, {
    repoPath,
    repoName,
    backup,
    originalFingerprint,
    stashBefore,
  });
  base.restored = rest.ok;
  for (const d of rest.detail) notes.push(`[还原] ${d}`);

  base.attempt = rest.ok ? "verify-failed-restored" : "verify-failed-unrestored";
  base.durationMs = Date.now() - startedAt;
  if (!rest.ok) {
    base.error = "还原后状态与操作前不一致";
    logger.error(`[还原] ${repoName}: 还原不完整，需要人工介入`);
  }
  return base;
}
