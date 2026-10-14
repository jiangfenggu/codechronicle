import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import type { ConflictSides } from "../types";

export interface MergeTreeCapability {
  available: boolean;
  version: string;
  detail: string;
}

export interface IsolatedMergeResult {
  ok: boolean;
  /** 隔离合并是否干净（无冲突文件） */
  clean: boolean;
  conflicts: ConflictSides[];
  workspace: string;
  /** 干净时：相对本地状态的合并补丁（供人工审查，不自动落盘） */
  mergedPatchFile: string | null;
  diagnostics: string[];
  error?: string;
}

async function git(
  exe: string,
  repo: string,
  args: string[],
  accept: number[] = [0],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await run(exe, ["-C", repo, ...args], { timeoutMs: 300_000 });
  if (!accept.includes(r.code)) {
    throw new Error(`git ${args.join(" ")} 退出码 ${r.code}：${r.stderr.trim().slice(0, 300)}`);
  }
  return r;
}

/**
 * 探测现代 merge-tree（--write-tree）。
 *
 * ★ 只作能力增强，不作前置条件：
 *   固定使用的 Windows Git 版本可能较旧，探测失败必须回退到 worktree 方案。
 */
export async function probeMergeTree(gitExe: string, repoPath: string): Promise<MergeTreeCapability> {
  try {
    const version = (await run(gitExe, ["--version"], { timeoutMs: 15_000 })).stdout.trim();
    const r = await run(gitExe, ["-C", repoPath, "merge-tree", "-h"], { timeoutMs: 15_000 });
    const text = `${r.stdout}\n${r.stderr}`;
    const available = text.includes("--write-tree");
    return {
      available,
      version,
      detail: available ? "支持 merge-tree --write-tree" : "Git 可用但不支持现代 --write-tree，使用 worktree 方案",
    };
  } catch (err) {
    return { available: false, version: "unknown", detail: (err as Error).message };
  }
}

/**
 * 在临时 worktree 里复现「本地未提交状态 + 远端引用」的真实三方合并。
 *
 * 为什么用临时快照提交而不是 autostash：
 *   · 真实仓库上直接 merge 会因本地改动与远端重叠而拒绝，或产生 autostash 陷阱；
 *   · 隔离目录里把本地状态提交成临时快照后做普通三方合并，
 *     stage 语义回到标准形态：stage1=base、stage2=local、stage3=remote。
 *
 * ★ 业务仓库只被读取（rev-parse / diff / worktree add），
 *   冲突内容、index、临时补丁全部留在系统临时目录，合并后立即清理 worktree。
 */
export async function runIsolatedMerge(opts: {
  gitExe: string;
  repoPath: string;
  repoName: string;
  remoteRef: string;
  runId: string;
  artifactRoot: string;
  labRoot?: string;
}): Promise<IsolatedMergeResult> {
  const diagnostics: string[] = [];
  const root = opts.labRoot ?? path.join(os.tmpdir(), "gitpull-lab");
  const safe = opts.repoName.replace(/[^\w.-]/g, "_");
  const workspace = path.join(root, `${opts.runId}-${safe}`);
  const patchDir = path.join(root, `${opts.runId}-${safe}-patches`);
  const mergedPatchFile = path.posix.join(
    opts.artifactRoot.replace(/\\/g, "/"),
    opts.runId,
    "isolated",
    `${safe}.merged.patch`,
  );

  fs.mkdirSync(patchDir, { recursive: true });

  let added = false;
  try {
    fs.rmSync(workspace, { recursive: true, force: true });

    const head = (await git(opts.gitExe, opts.repoPath, ["rev-parse", "HEAD"])).stdout.trim();
    const staged = (await git(opts.gitExe, opts.repoPath, ["diff", "--cached", "--binary"])).stdout;
    const unstaged = (await git(opts.gitExe, opts.repoPath, ["diff", "--binary"])).stdout;
    const stagedFile = path.join(patchDir, "staged.patch");
    const unstagedFile = path.join(patchDir, "unstaged.patch");
    fs.writeFileSync(stagedFile, staged, "utf8");
    fs.writeFileSync(unstagedFile, unstaged, "utf8");

    await git(opts.gitExe, opts.repoPath, ["worktree", "add", "--detach", workspace, head]);
    added = true;
    diagnostics.push(`隔离 worktree ${workspace}`);

    if (staged.trim() !== "") await git(opts.gitExe, workspace, ["apply", "--index", stagedFile]);
    if (unstaged.trim() !== "") await git(opts.gitExe, workspace, ["apply", unstagedFile]);

    // 本地未提交状态 → 临时快照提交（仅已跟踪文件；未跟踪文件只影响 merge 能否进行）
    await git(opts.gitExe, workspace, ["add", "-u"]);
    const snapshot = await git(opts.gitExe, workspace, [
      "-c", "user.name=gitpull", "-c", "user.email=gitpull@local",
      "commit", "--no-verify", "--allow-empty", "-q", "-m", "gitpull isolated local snapshot",
    ]);
    diagnostics.push(`本地快照提交 ${snapshot.stdout.trim().slice(0, 40) || "(empty)"}`);

    const merge = await git(
      opts.gitExe,
      workspace,
      ["-c", "user.name=gitpull", "-c", "user.email=gitpull@local",
        "merge", "--no-commit", "--no-ff", "-m", "isolated merge", opts.remoteRef],
      [0, 1],
    );

    const unmerged = (await git(opts.gitExe, workspace, ["diff", "--name-only", "-z", "--diff-filter=U"]))
      .stdout.split("\0").filter(Boolean).map((x) => x.replace(/\\/g, "/"));

    const conflicts: ConflictSides[] = [];
    for (const file of unmerged) {
      const stages: string[] = [];
      let complete = true;
      for (const stage of [1, 2, 3]) {
        const shown = await git(opts.gitExe, workspace, ["show", `:${stage}:${file}`], [0, 128]);
        if (shown.code !== 0) {
          complete = false;
          break;
        }
        stages.push(shown.stdout);
      }
      if (!complete) {
        diagnostics.push(`${file}: 缺少三方 stage，跳过（可能是新增/删除文件）`);
        continue;
      }
      conflicts.push({
        file,
        base: stages[0] ?? "",
        local: stages[1] ?? "",
        remote: stages[2] ?? "",
        source: "isolated-worktree",
      });
    }

    let patch: string | null = null;
    if (merge.code === 0 && conflicts.length === 0) {
      const diff = await git(opts.gitExe, workspace, ["diff", "HEAD", "--binary"]);
      if (diff.stdout.trim() !== "") {
        fs.mkdirSync(path.dirname(mergedPatchFile), { recursive: true });
        fs.writeFileSync(mergedPatchFile, diff.stdout, "utf8");
        patch = mergedPatchFile;
        diagnostics.push(`干净合并补丁（待人工审查）：${mergedPatchFile}`);
      } else {
        diagnostics.push("干净合并但无内容差异");
      }
    }

    diagnostics.push(`merge exit=${merge.code} 冲突文件=${conflicts.length}`);
    return {
      ok: true,
      clean: merge.code === 0 && conflicts.length === 0,
      conflicts,
      workspace,
      mergedPatchFile: patch,
      diagnostics,
    };
  } catch (err) {
    return {
      ok: false,
      clean: false,
      conflicts: [],
      workspace,
      mergedPatchFile: null,
      diagnostics,
      error: (err as Error).message,
    };
  } finally {
    if (added) {
      try {
        await git(opts.gitExe, opts.repoPath, ["worktree", "remove", "--force", workspace]);
      } catch {
        diagnostics.push(`临时 worktree 清理失败，需人工删除：${workspace}`);
      }
    }
    try {
      fs.rmSync(patchDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}
