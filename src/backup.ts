/**
 * M5 快照备份 —— 第 1 道防线。
 *
 * 为什么要备份：
 *   我们要操作的是你【未提交】的改动。没有 commit 就没有版本库保护，
 *   丢了就真丢了。
 *
 * 为什么必须放在仓库之外：
 *   如果备份在仓库内，任何"清理未跟踪文件"的操作会把备份一起删掉，
 *   备份就成了陪葬品。配置加载阶段已强制校验这一点。
 *
 * 为什么未跟踪文件按需备份而不是全备：
 *   实测 pm 有 24 个、jp-intelligent-evaluate 有 152 个未跟踪条目，
 *   全备代价大且无意义。只有"远端本次也会新增同名文件"时它才会被影响。
 *   按需备份把代价从几千个文件降到几十个，同时覆盖 100% 的真实风险。
 *
 * 为什么备份后必须校验 patch：
 *   一份"验证过能还原"的备份才是真备份。校验不过就中止，不硬来。
 *
 * ★ 校验必须用 --reverse --check（详见 git.ts 的 applyReverseCheck 注释）：
 *   patch 描述的是 "HEAD → 工作区" 的差异，而工作区已经是应用后的状态。
 *   正向 --check 永远失败，会让所有有本地改动的仓库都无法拉取。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "./git";
import type { Logger } from "./logger";

export interface BackupResult {
  ok: boolean;
  /** 备份目录绝对路径（正斜杠） */
  dir: string;
  headSha: string;
  /** 备份了哪些未跟踪文件 */
  untrackedBackedUp: string[];
  /** patch 文件绝对路径；无改动时为 null */
  patchFile: string | null;
  /** 精确恢复 index/worktree 分层所需的补丁 */
  stagedPatchFile: string | null;
  unstagedPatchFile: string | null;
  patchBytes: number;
  patchCheckOk: boolean;
  error?: string;
}

function ensureDir(p: string): void {
  fs.mkdirSync(p, { recursive: true });
}

/**
 * 备份一个仓库的未提交状态。
 *
 * @param repoPath   仓库绝对路径（正斜杠）
 * @param repoName   仓库名（用于目录名）
 * @param backupRoot 备份根目录（必须在仓库之外）
 * @param runId      本次运行标识，如 2026-10-10_0000
 * @param headSha    操作前的 HEAD
 * @param untrackedPaths 需要备份的未跟踪条目（相对路径；目录以 / 结尾）
 */
export async function backupRepo(
  git: Git,
  logger: Logger,
  opts: {
    repoPath: string;
    repoName: string;
    backupRoot: string;
    runId: string;
    headSha: string;
    untrackedPaths: string[];
  },
): Promise<BackupResult> {
  const dir = path.posix.join(opts.backupRoot, opts.runId, opts.repoName);
  const result: BackupResult = {
    ok: false,
    dir,
    headSha: opts.headSha,
    untrackedBackedUp: [],
    patchFile: null,
    stagedPatchFile: null,
    unstagedPatchFile: null,
    patchBytes: 0,
    patchCheckOk: false,
  };

  try {
    ensureDir(dir);

    // ---- 1. HEAD 锚点
    fs.writeFileSync(path.posix.join(dir, "HEAD.txt"), opts.headSha + "\n", "utf8");

    // ---- 2. 已修改 + 已暂存 → 总 patch（校验内容完整性）
    const patch = await git.diffPatch(opts.repoPath);
    if (patch.trim() !== "") {
      const patchFile = path.posix.join(dir, "tracked.patch");
      fs.writeFileSync(patchFile, patch, "utf8");
      result.patchFile = patchFile;
      result.patchBytes = Buffer.byteLength(patch, "utf8");

      const check = await git.applyReverseCheck(opts.repoPath, patchFile);
      result.patchCheckOk = check.ok;
      if (!check.ok) {
        result.error = `patch 备份校验失败（apply --reverse --check 未通过）：${check.stderr.trim()}`;
        logger.error(`[备份] ${opts.repoName}: ${result.error}`);
        return result;
      }
    } else {
      result.patchCheckOk = true;
    }

    // 单独保存 HEAD→index 与 index→worktree，失败回滚时才能恢复原始暂存边界。
    const [stagedPatch, unstagedPatch] = await Promise.all([
      git.diffStagedPatch(opts.repoPath),
      git.diffUnstagedPatch(opts.repoPath),
    ]);
    if (stagedPatch.trim() !== "") {
      result.stagedPatchFile = path.posix.join(dir, "staged.patch");
      fs.writeFileSync(result.stagedPatchFile, stagedPatch, "utf8");
    }
    if (unstagedPatch.trim() !== "") {
      result.unstagedPatchFile = path.posix.join(dir, "unstaged.patch");
      fs.writeFileSync(result.unstagedPatchFile, unstagedPatch, "utf8");
    }

    // ---- 3. 未跟踪文件（仅碰撞的那些）→ 复制
    if (opts.untrackedPaths.length > 0) {
      const dstRoot = path.posix.join(dir, "untracked");
      for (const rel of opts.untrackedPaths) {
        const isDir = rel.endsWith("/");
        const cleanRel = isDir ? rel.slice(0, -1) : rel;
        const src = `${opts.repoPath}/${cleanRel}`;
        const dst = path.posix.join(dstRoot, cleanRel);
        try {
          if (isDir) {
            copyDirRecursive(src, dst);
          } else {
            ensureDir(path.posix.dirname(dst));
            fs.copyFileSync(src, dst);
          }
          result.untrackedBackedUp.push(rel);
        } catch (err) {
          // 单个文件失败不中止整体，但要记录
          logger.warn(`[备份] ${opts.repoName}: 未跟踪条目 ${rel} 复制失败: ${(err as Error).message}`);
        }
      }
    }

    // ---- 4. 清单
    const manifest = [
      `repo=${opts.repoName}`,
      `headSha=${opts.headSha}`,
      `backupAt=${new Date().toISOString()}`,
      `patch=${result.patchFile ?? "(none)"}`,
      `stagedPatch=${result.stagedPatchFile ?? "(none)"}`,
      `unstagedPatch=${result.unstagedPatchFile ?? "(none)"}`,
      `patchBytes=${result.patchBytes}`,
      `patchCheckOk=${result.patchCheckOk}`,
      `untrackedCount=${result.untrackedBackedUp.length}`,
      ...result.untrackedBackedUp.map((u) => `untracked=${u}`),
    ].join("\n");
    fs.writeFileSync(path.posix.join(dir, "MANIFEST.txt"), manifest + "\n", "utf8");

    result.ok = true;
    return result;
  } catch (err) {
    result.error = (err as Error).message;
    logger.error(`[备份] ${opts.repoName}: 异常 ${result.error}`);
    return result;
  }
}

/** 递归复制目录（不删除源） */
function copyDirRecursive(src: string, dst: string): void {
  ensureDir(dst);
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.posix.join(src, e.name);
    const d = path.posix.join(dst, e.name);
    if (e.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (e.isFile()) {
      fs.copyFileSync(s, d);
    }
    // 符号链接等跳过
  }
}
