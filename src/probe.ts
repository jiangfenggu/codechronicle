/**
 * M4 状态探测 —— dry-run 的核心。
 *
 * 只做只读操作：
 *   1. fetch（仅更新 origin/* 引用，不碰工作区）
 *   2. 算 ahead/behind
 *   3. 列远端本次带来的文件变化
 *   4. 列本地脏文件（已修改 / 已暂存 / 未跟踪）
 *   5. 求交集 —— 这才是有没有冲突风险的真实判据
 *
 * 预判口径（务必如实转述，不要当成既成事实）：
 *   - 远端变更 ∩ 本地已跟踪改动 → 重叠，merge 时才知是否真冲突
 *   - 远端新增 ∩ 本地未跟踪     → 会让 merge 直接拒绝（untracked would be overwritten）
 */

import type {
  CollisionInfo,
  DirtyFile,
  IncomingCommit,
  RemoteChange,
  RepoAnalysis,
  RepoInfo,
} from "./types";
import { preflight } from "./preflight";
import type { Git } from "./git";

// ---------------------------------------------------------------- 解析工具

/** 解析 numstat -z 输出（含 rename 的双路径形式） */
export function parseNumstatZ(text: string): { path: string; added: number; deleted: number }[] {
  const out: { path: string; added: number; deleted: number }[] = [];
  const parts = text.split("\0");
  let i = 0;
  while (i < parts.length) {
    const rec = parts[i];
    if (rec === undefined || rec === "") {
      i++;
      continue;
    }
    const m = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(rec);
    if (!m) {
      i++;
      continue;
    }
    const added = m[1] === "-" ? 0 : Number(m[1]);
    const deleted = m[2] === "-" ? 0 : Number(m[2]);
    let p = m[3] ?? "";
    if (p === "") {
      // rename/copy：其后紧跟 old、new 两条记录
      const oldPath = parts[i + 1] ?? "";
      const newPath = parts[i + 2] ?? "";
      p = newPath !== "" ? newPath : oldPath;
      i += 3;
    } else {
      i += 1;
    }
    out.push({ path: p.replace(/\\/g, "/"), added, deleted });
  }
  return out;
}

/** 解析 %x1f/%x1e 分隔的 log 输出 */
export function parseCommits(text: string): IncomingCommit[] {
  const out: IncomingCommit[] = [];
  for (const raw of text.split("\x1e")) {
    const rec = raw.replace(/^\r?\n/, "");
    if (rec.trim() === "") continue;
    const f = rec.split("\x1f");
    const sha = (f[0] ?? "").trim();
    if (sha === "") continue;
    out.push({
      sha,
      author: (f[1] ?? "").trim(),
      date: (f[2] ?? "").trim(),
      subject: (f[3] ?? "").trim(),
      body: (f[4] ?? "").trim(),
    });
  }
  return out;
}

/** git porcelain v1 的变更码字符集 */
const CHANGE_CODES = new Set(["M", "A", "D", "R", "C", "U"]);

/**
 * 把 porcelain -z 记录分类成脏文件清单。
 *
 * 用显式白名单（CHANGE_CODES）而不是"不等于空格"取反：
 * 后者会把 "!!"（被忽略项）误判成已暂存 —— 自测已捕获该缺陷。
 */
export function classifyDirty(records: { xy: string; path: string }[]): DirtyFile[] {
  const out: DirtyFile[] = [];
  for (const { xy, path } of records) {
    if (xy === "??") {
      out.push({ kind: "untracked", path });
      continue;
    }
    if (xy === "!!") continue; // 被忽略项，不计入

    const x = xy[0] ?? " ";
    const y = xy[1] ?? " ";
    if (CHANGE_CODES.has(x)) {
      out.push({ kind: "staged", path });
    } else if (CHANGE_CODES.has(y)) {
      out.push({ kind: "modified", path });
    }
    // 其余未知编码：不猜测，直接忽略（宁可漏计也不误判）
  }
  return out;
}

/**
 * 求未跟踪碰撞：本地未跟踪条目 vs 远端新增文件。
 * 本地未跟踪条目可能是目录（以 / 结尾），需要用前缀匹配。
 */
export function untrackedCollisions(
  untrackedEntries: string[],
  remoteAdded: string[],
): string[] {
  const addedSet = new Set(remoteAdded);
  const hits: string[] = [];
  for (const entry of untrackedEntries) {
    if (entry.endsWith("/")) {
      for (const a of addedSet) {
        if (a.startsWith(entry)) hits.push(a);
      }
    } else if (addedSet.has(entry)) {
      hits.push(entry);
    }
  }
  return [...new Set(hits)].sort();
}

// ---------------------------------------------------------------- 主流程

export interface ProbeOptions {
  /** 是否执行 fetch。false 时只用已有引用（离线模式） */
  doFetch: boolean;
}

export async function probeRepo(
  repo: RepoInfo,
  git: Git,
  opts: ProbeOptions,
): Promise<RepoAnalysis> {
  const notes: string[] = [];

  const base: RepoAnalysis = {
    repo,
    outcome: "no-new-commits",
    remoteSha: null,
    ahead: 0,
    behind: 0,
    preflight: { repo, ok: true, issues: [], stashCount: 0 },
    dirty: [],
    dirtyTrackedCount: 0,
    dirtyUntrackedCount: 0,
    remoteChanges: [],
    incomingCommits: [],
    collision: { tracked: [], untracked: [] },
    notes,
  };

  // --- M3 前置体检
  const pf = await preflight(repo, git);
  base.preflight = pf;
  if (pf.stashCount > 0) {
    notes.push(`存在 ${pf.stashCount} 条 stash 残留（不影响本次，仅提示）`);
  }
  if (!pf.ok) {
    base.outcome = "skipped-preflight";
    for (const issue of pf.issues.filter((i) => i.blocking)) {
      notes.push(`跳过原因：${issue.detail}`);
    }
    return base;
  }

  const branch = repo.branch as string; // preflight 已确保非 null

  // --- 本地脏文件（先采集，无论是否落后都有价值）
  const statusRecords = await git.statusPorcelainZ(repo.path);
  base.dirty = classifyDirty(statusRecords);
  base.dirtyTrackedCount = base.dirty.filter((d) => d.kind !== "untracked").length;
  base.dirtyUntrackedCount = base.dirty.filter((d) => d.kind === "untracked").length;

  // --- fetch（只更新引用）
  if (opts.doFetch) {
    const f = await git.fetch(repo.path);
    if (!f.ok) {
      base.outcome = "fetch-failed";
      base.error = f.stderr.trim().split(/\r?\n/).slice(-3).join(" | ") || "fetch 失败";
      notes.push("fetch 失败，未做任何工作区改动");
      return base;
    }
  }

  const remoteRef = `refs/remotes/origin/${branch}`;
  base.remoteSha = await git.remoteRefSha(repo.path, remoteRef);
  if (base.remoteSha === null) {
    base.outcome = "fetch-failed";
    base.error = `远端引用不存在: ${remoteRef}`;
    return base;
  }

  const ab = await git.aheadBehind(repo.path, `origin/${branch}`);
  base.ahead = ab.ahead;
  base.behind = ab.behind;

  if (base.behind === 0) {
    base.outcome = "no-new-commits";
    if (base.ahead > 0) {
      notes.push(`本地领先远端 ${base.ahead} 个提交（不会自动 push）`);
    }
    return base;
  }

  // --- 远端本次带来的变化
  const numstat = await git.diffNumstat(repo.path, `origin/${branch}`);
  const remoteAddedList = await git.diffAddedFiles(repo.path, `origin/${branch}`);
  const addedSet = new Set(remoteAddedList);
  base.remoteChanges = parseNumstatZ(numstat).map<RemoteChange>((c) => ({
    path: c.path,
    added: c.added,
    deleted: c.deleted,
    isAdd: addedSet.has(c.path),
  }));

  // --- 拉入的提交（报告用）
  base.incomingCommits = parseCommits(await git.incomingCommits(repo.path, `origin/${branch}`));

  // --- 求交集：这才是冲突风险的判据
  const dirtyTrackedPaths = new Set(
    base.dirty.filter((d) => d.kind !== "untracked").map((d) => d.path),
  );
  const remoteChangedPaths = base.remoteChanges.map((c) => c.path);
  const trackedOverlap = remoteChangedPaths.filter((p) => dirtyTrackedPaths.has(p)).sort();

  const untrackedEntries = base.dirty
    .filter((d) => d.kind === "untracked")
    .map((d) => d.path);
  const untrackedOverlap = untrackedCollisions(untrackedEntries, remoteAddedList);

  const collision: CollisionInfo = {
    tracked: trackedOverlap,
    untracked: untrackedOverlap,
  };
  base.collision = collision;

  // --- 定级
  if (collision.untracked.length > 0) {
    base.outcome = "would-block-untracked";
    notes.push(
      `${collision.untracked.length} 个本地未跟踪文件会被远端同名新增文件覆盖，` +
        `merge 会直接拒绝（untracked working tree files would be overwritten）`,
    );
  } else if (collision.tracked.length > 0) {
    base.outcome = "would-conflict";
    notes.push(
      `${collision.tracked.length} 个文件双方都改过 —— 预判有冲突风险，` +
        `实际是否真冲突需 merge 时才能确定`,
    );
  } else {
    base.outcome = "would-update";
    notes.push("远端变更与本地改动无重叠，预计可干净合并");
  }

  return base;
}
