/**
 * Git 封装 —— 所有 git 调用的唯一入口。
 *
 * 约束：
 *  - 一律 spawn 参数数组，不过 shell（中文路径、空格安全）。
 *  - 只接受预期退出码（runExpect）；遇到未预期的退出码抛错。
 *  - 本文件在 P1 阶段只包含只读命令。写入类命令（merge/stash/abort）
 *    留到 P2，并在实现时受"三层防线"约束。
 */

import * as fs from "node:fs";
import { runExpect, lines, GIT_OK, GIT_CONFLICT, GIT_FATAL } from "./exec";
import type { ExecResult } from "./types";

export class Git {
  /**
   * 提交触发器专用的有界只读命令。禁用 lazy fetch、可替换历史、fsmonitor 和外部 diff。
   * Java 对照：ProcessBuilder 参数数组；maxBytes 是进程输出硬上限，越界不消费半份协议。
   */
  async triggerRead(repoPath: string, args: string[], maxBytes = 1000000, accept = [0]): Promise<ExecResult> {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 64000000) throw new Error("trigger-git-budget");
    return runExpect(this.exe, ["--no-optional-locks", "--no-replace-objects", "--literal-pathspecs", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "diff.external=", "-c", "submodule.recurse=false", "-C", repoPath, ...args], accept, {
      timeoutMs: this.timeoutMs, maxBuffer: maxBytes, maxStderrBytes: 4096, strictUtf8: true,
      env: { GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GIT_NO_REPLACE_OBJECTS: "1" },
    });
  }
  constructor(
    private readonly exe: string,
    private readonly timeoutMs: number,
  ) {}

  /**
   * 显式只读工具探测，不指定 -C、不扫描仓库、不运行 hook 或任意 Git 子命令。
   * @returns 经过固定格式验证的版本文本，不能把任意工具 stdout 当诊断正文回显。
   */
  async version(): Promise<string> {
    const env: NodeJS.ProcessEnv = {};
    for (const name of ["PATH", "Path", "PATHEXT", "SystemRoot", "WINDIR"]) if (process.env[name] !== undefined) env[name] = process.env[name];
    const result = await runExpect(this.exe, ["--version"], [GIT_OK], {
      timeoutMs: this.timeoutMs, maxBuffer: 4096, maxStderrBytes: 4096, strictUtf8: true, env, envMode: "replace",
    });
    const value = result.stdout.trim();
    if (!/^git version [0-9]+\.[0-9]+\.[0-9]+[a-zA-Z0-9.+_-]{0,64}$/.test(value)) throw new Error("Git 版本探测响应无效");
    return value;
  }

  /** 只读命令：接受 0；128 视为致命错误抛出 */
  private async read(repoPath: string, args: string[]): Promise<ExecResult> {
    return runExpect(this.exe, ["-C", repoPath, ...args], [GIT_OK], {
      timeoutMs: this.timeoutMs,
    });
  }

  /** 允许指定额外可接受退出码的只读命令（例如 rev-list 遇未知引用） */
  private async readAllow(
    repoPath: string,
    args: string[],
    alsoAccept: number[],
  ): Promise<ExecResult> {
    return runExpect(this.exe, ["-C", repoPath, ...args], [GIT_OK, ...alsoAccept], {
      timeoutMs: this.timeoutMs,
    });
  }

  /** git 目录的绝对路径（处理 .git 为文件的情况） */
  async gitDirAbs(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["rev-parse", "--absolute-git-dir"]);
    return r.stdout.trim().replace(/\\/g, "/");
  }

  // ================================================================
  //  以下为写入类命令（P2）
  //  规则：全部经过 runExpect，显式声明预期退出码。
  //  红线：不使用 checkout -f / clean -fd / pull -X theirs。
  // ================================================================

  /**
   * git merge --autostash。
   *
   * 接受退出码 0 和 1：
   *   0 = 成功（但注意：实测 FF + stash pop 冲突时也是 0，不能只看退出码！）
   *   1 = 冲突或未跟踪碰撞，两者都靠 stderr 区分
   */
  async mergeAutostash(repoPath: string, ref: string): Promise<ExecResult> {
    return runExpect(
      this.exe,
      ["-C", repoPath, "merge", "--autostash", "--no-edit", ref],
      [GIT_OK, GIT_CONFLICT],
      { timeoutMs: this.timeoutMs },
    );
  }

  /**
   * 取索引 stage 内容（P3 用）。
   *
   * ★ 语义（容易搞反，实测确认）：
   *     :1: = base（共同祖先）
   *     :2: = remote（远端）      ← 不是"我的"！
   *     :3: = local（本地 WIP）   ← 才是"我的"
   *   实测 autostash 冲突时文件内标记为 `<<<<<<< Updated upstream` /
   *   `>>>>>>> Stashed changes`，与普通 merge 的 ours/theirs 相反。
   *
   * 不存在该 stage 时返回 null（如新增/删除文件场景）。
   */
  async showStage(repoPath: string, stage: 1 | 2 | 3, file: string): Promise<string | null> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "show", `:${stage}:${file}`],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return r.stdout;
    } catch {
      return null;
    }
  }

  /**
   * 取冲突三方内容。优先用索引 stage（P3 实测可用）；
   * stage 不可用时回退到解析冲突标记。
   */
  async conflictSides(
    repoPath: string,
    file: string,
  ): Promise<{ base: string; remote: string; local: string; source: "index-stage" | "conflict-markers" } | null> {
    const b = await this.showStage(repoPath, 1, file);
    const r = await this.showStage(repoPath, 2, file);
    const l = await this.showStage(repoPath, 3, file);
    if (b !== null && r !== null && l !== null) {
      return { base: b, remote: r, local: l, source: "index-stage" };
    }
    // 回退：从工作区文件的冲突标记解析
    return this.parseConflictMarkers(repoPath, file);
  }

  /**
   * 从工作区文件的冲突标记解析三方内容。
   * 标记形式（实测 autostash）：
   *     <<<<<<< Updated upstream
   *     远端内容
   *     =======
   *     本地内容
   *     >>>>>>> Stashed changes
   *
   * 注意：这种形式只能得到 remote 与 local，【拿不到 base】。
   * 因此 base 为空字符串，上层应当把分类降级（无法可靠判定纯新增）。
   */
  async parseConflictMarkers(
    repoPath: string,
    file: string,
  ): Promise<{ base: string; remote: string; local: string; source: "conflict-markers" } | null> {
    let text: string;
    try {
      text = fs.readFileSync(`${repoPath}/${file}`, "utf8");
    } catch {
      return null;
    }
    if (!/^(<<<<<<<)/m.test(text)) return null;

    const out: string[] = [];
    const remoteParts: string[] = [];
    const localParts: string[] = [];
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    let mode: "none" | "remote" | "local" = "none";

    for (const ln of text.split(/\r?\n/)) {
      const t = ln.trim();
      if (/^<<<<<<</.test(t)) {
        mode = "remote";
        continue;
      }
      if (/^=======$/.test(t)) {
        mode = "local";
        continue;
      }
      if (/^>>>>>>>/.test(t)) {
        mode = "none";
        continue;
      }
      if (mode === "none") out.push(ln);
      else if (mode === "remote") remoteParts.push(ln);
      else localParts.push(ln);
    }

    return {
      // 无 base —— 上层应据此降级（参考 classify 的保守规则）
      base: "",
      remote: remoteParts.join(eol) + eol,
      local: localParts.join(eol) + eol,
      source: "conflict-markers",
    };
  }

  /**
   * 执行任意只读 git 命令并返回 stdout。
   *
   * ★ 用途受限：仅供知识库提取等需要自定义 --pretty 格式的场景。
   *   不接受写入类命令（调用方自行保证）。
   */
  async raw(repoPath: string, args: string[]): Promise<string> {
    const r = await this.read(repoPath, args);
    return r.stdout;
  }

  /**
   * git add 单个路径 —— 用于落盘后标记为已解决。
   *
   * ★ 为什么必须 add：
   *   只写文件不 add，git 仍认为该文件未合并（status 显示 UU），
   *   仓库会一直处于冲突状态，后续操作会被前置体检拦住。
   */
  async addPath(repoPath: string, file: string): Promise<void> {
    await runExpect(this.exe, ["-C", repoPath, "add", "--", file], [GIT_OK], {
      timeoutMs: this.timeoutMs,
    });
  }

  /** 未合并（冲突）的路径 —— ★ 这是判断是否真冲突的唯一可靠依据 */
  async unmergedPaths(repoPath: string): Promise<string[]> {
    const r = await this.read(repoPath, [
      "diff",
      "--name-only",
      "-z",
      "--diff-filter=U",
    ]);
    return r.stdout
      .split("\0")
      .filter((s) => s.length > 0)
      .map((s) => s.replace(/\\/g, "/"));
  }

  /** 扫描指定文件中是否残留冲突标记 */
  async filesWithConflictMarkers(repoPath: string, paths: string[]): Promise<string[]> {
    const hits: string[] = [];
    for (const p of paths) {
      const full = `${repoPath}/${p}`;
      try {
        const text = fs.readFileSync(full, "utf8");
        if (/^(?:<<<<<<<|>>>>>>>)/m.test(text)) hits.push(p);
      } catch {
        // 文件可能已被删除，忽略
      }
    }
    return hits;
  }

  /** 撤销未完成的合并。无 MERGE_HEAD 时返回 false（陷阱场景） */
  async mergeAbort(repoPath: string): Promise<boolean> {
    const hasMerge = await this.readAllow(repoPath, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], [
      GIT_FATAL,
    ]);
    if (hasMerge.code !== GIT_OK) return false;
    const r = await runExpect(this.exe, ["-C", repoPath, "merge", "--abort"], [GIT_OK], {
      timeoutMs: this.timeoutMs,
    });
    return r.code === GIT_OK;
  }

  /**
   * 硬重置到指定提交。
   * ★ 危险操作：仅在【已验证 patch 备份可用】后使用。
   * 调用方必须先确保备份存在，否则不得使用。
   */
  async resetHard(repoPath: string, sha: string): Promise<void> {
    await runExpect(this.exe, ["-C", repoPath, "reset", "--hard", sha], [GIT_OK], {
      timeoutMs: this.timeoutMs,
    });
  }

  /** 生成 patch（已修改 + 已暂存），用于备份。二进制安全 */
  async diffPatch(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["diff", "HEAD", "--binary"]);
    return r.stdout;
  }

  /** HEAD → index 的二进制 patch，用于恢复“已暂存”边界 */
  async diffStagedPatch(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["diff", "--cached", "--binary"]);
    return r.stdout;
  }

  /** index → worktree 的二进制 patch，用于恢复“未暂存”边界 */
  async diffUnstagedPatch(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["diff", "--binary"]);
    return r.stdout;
  }

  /** 把 patch 同时应用到 index 和 worktree */
  async applyPatchToIndex(repoPath: string, patchFileAbs: string): Promise<{ ok: boolean; stderr: string }> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "apply", "--index", patchFileAbs],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return { ok: true, stderr: r.stderr };
    } catch (err) {
      const e = err as { result?: ExecResult; message: string };
      return { ok: false, stderr: e.result?.stderr ?? e.message };
    }
  }

  /** 校验 patch 是否准确描述当前工作区。
   *
   * ★ 必须用 --reverse，不能用正向！
   *
   * 原因（本项已用 tools/verify-p2.sh 实测确认）：
   *   patch = "从 HEAD 到工作区" 的差异，而工作区【已经是 patch 应用之后】的状态。
   *   正向 --check 等于问"这个补丁能不能再打一遍" → 永远失败。
   *   反向 --check 问"能不能从当前工作区撤销回 HEAD" → 成功才说明 patch 可信。
   *
   * 初期写成正向，会导致【所有有本地改动的仓库】备份校验失败、
   * 全部拒绝拉取（实测 28/35 个仓库会中招）。
   */
  async applyReverseCheck(
    repoPath: string,
    patchFileAbs: string,
  ): Promise<{ ok: boolean; stderr: string }> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "apply", "--reverse", "--check", patchFileAbs],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return { ok: r.code === GIT_OK, stderr: r.stderr };
    } catch (err) {
      const e = err as { result?: ExecResult; message: string };
      return { ok: false, stderr: e.result?.stderr ?? e.message };
    }
  }

  /** 校验 patch 能否干净应用（用于还原前确认工作区处于 HEAD 状态） */
  async applyCheck(repoPath: string, patchFileAbs: string): Promise<{ ok: boolean; stderr: string }> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "apply", "--check", patchFileAbs],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return { ok: r.code === GIT_OK, stderr: r.stderr };
    } catch (err) {
      const e = err as { result?: ExecResult; message: string };
      return { ok: false, stderr: e.result?.stderr ?? e.message };
    }
  }

  /** 应用 patch 还原改动 */
  async applyPatch(repoPath: string, patchFileAbs: string): Promise<{ ok: boolean; stderr: string }> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "apply", patchFileAbs],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return { ok: r.code === GIT_OK, stderr: r.stderr };
    } catch (err) {
      const e = err as { result?: ExecResult; message: string };
      return { ok: false, stderr: e.result?.stderr ?? e.message };
    }
  }

  /** 返回 stash 条目（新到旧）。SHA 稳定，ref 会随栈变化重新编号。 */
  async stashEntries(repoPath: string): Promise<{ ref: string; sha: string }[]> {
    const r = await this.read(repoPath, ["stash", "list", "--format=%gd%x09%H"]);
    return lines(r.stdout).map((line) => {
      const [ref = "", sha = ""] = line.split("\t");
      return { ref, sha };
    }).filter((x) => x.ref !== "" && x.sha !== "");
  }

  async stashRefs(repoPath: string): Promise<string[]> {
    return (await this.stashEntries(repoPath)).map((x) => x.ref);
  }

  /** 恢复指定 stash。成功时 drop；冲突时保留该 stash 供人工恢复。 */
  async stashPopRef(repoPath: string, ref: string): Promise<boolean> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "stash", "pop", ref],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return r.code === GIT_OK;
    } catch {
      return false;
    }
  }

  /** 删除已确认由本次运行创建且已由外部备份恢复的 stash。 */
  async stashDropRef(repoPath: string, ref: string): Promise<boolean> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "stash", "drop", ref],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return r.code === GIT_OK;
    } catch {
      return false;
    }
  }

  /** 单个提交的文件变更统计（报告里把文件挂到具体需求上用） */
  async commitNumstat(repoPath: string, sha: string): Promise<string> {
    const r = await this.readAllow(
      repoPath,
      ["show", "--numstat", "-z", "--format=", sha],
      [GIT_FATAL],
    );
    return r.code === GIT_OK ? r.stdout : "";
  }

  /** 仓库根（正斜杠） */
  async revParseToplevel(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["rev-parse", "--show-toplevel"]);
    return r.stdout.trim().replace(/\\/g, "/");
  }

  /** 当前分支；detached HEAD 时返回 null */
  async currentBranch(repoPath: string): Promise<string | null> {
    const r = await this.read(repoPath, ["branch", "--show-current"]);
    const b = r.stdout.trim();
    return b === "" ? null : b;
  }

  /** HEAD SHA */
  async headSha(repoPath: string): Promise<string> {
    const r = await this.read(repoPath, ["rev-parse", "HEAD"]);
    return r.stdout.trim();
  }

  /** 远端引用 SHA；不存在返回 null */
  async remoteRefSha(repoPath: string, ref: string): Promise<string | null> {
    const r = await this.readAllow(repoPath, ["rev-parse", "--verify", "--quiet", ref], [GIT_FATAL]);
    const s = r.stdout.trim();
    return s === "" || r.code !== GIT_OK ? null : s;
  }

  /**
   * fetch：只更新远端引用，不碰工作区。
   * 网络失败返回 false（由调用方记为 fetch-failed），不抛错。
   */
  async fetch(repoPath: string): Promise<{ ok: boolean; stderr: string }> {
    try {
      const r = await runExpect(
        this.exe,
        ["-C", repoPath, "fetch", "--no-tags", "--prune", "origin"],
        [GIT_OK],
        { timeoutMs: this.timeoutMs },
      );
      return { ok: true, stderr: r.stderr };
    } catch (err) {
      const e = err as { result?: ExecResult; message: string };
      return { ok: false, stderr: e.result ? e.result.stderr || e.message : e.message };
    }
  }

  /** ahead/behind：HEAD 相对给定 ref */
  async aheadBehind(repoPath: string, ref: string): Promise<{ ahead: number; behind: number }> {
    const r = await this.readAllow(
      repoPath,
      ["rev-list", "--left-right", "--count", `HEAD...${ref}`],
      [GIT_FATAL],
    );
    if (r.code !== GIT_OK) return { ahead: 0, behind: 0 };
    const [a, b] = lines(r.stdout)[0]?.split(/\s+/) ?? [];
    return { ahead: Number(a ?? 0) || 0, behind: Number(b ?? 0) || 0 };
  }

  /**
   * 工作区状态（porcelain v1，-z 以 NUL 分隔，避免中文/空格文件名歧义）。
   * 返回 { xy, path } 原始记录，由上层分类。
   *
   * untracked-files=normal：未跟踪目录折叠成单条 "dir/"，
   * 避免在大型未跟踪目录（如 pm/智能建造/）上产生海量条目。
   */
  async statusPorcelainZ(repoPath: string): Promise<{ xy: string; path: string }[]> {
    const r = await this.read(repoPath, ["status", "--porcelain", "-z", "--untracked-files=normal"]);
    const parts = r.stdout.split("\0");
    const out: { xy: string; path: string }[] = [];
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i];
      if (!rec || rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      const p = rec.slice(3).replace(/\\/g, "/");
      out.push({ xy, path: p });
      // rename/copy 的 -z 形式会紧跟一条原路径记录，跳过它
      if (xy[0] === "R" || xy[0] === "C") i++;
    }
    return out;
  }

  /** HEAD..ref 之间的提交（含 body）。用 US/RS 分隔以容纳多行 body。 */
  async incomingCommits(repoPath: string, ref: string): Promise<string> {
    const fmt = "%h%x1f%an%x1f%aI%x1f%s%x1f%b%x1e";
    const r = await this.readAllow(
      repoPath,
      ["log", `--format=${fmt}`, `HEAD..${ref}`],
      [GIT_FATAL],
    );
    return r.code === GIT_OK ? r.stdout : "";
  }

  /** HEAD..ref 的文件变更统计（numstat） */
  async diffNumstat(repoPath: string, ref: string): Promise<string> {
    const r = await this.readAllow(
      repoPath,
      ["diff", "--numstat", "-z", `HEAD..${ref}`],
      [GIT_FATAL],
    );
    return r.code === GIT_OK ? r.stdout : "";
  }

  /** HEAD..ref 中远端新增的文件（A） */
  async diffAddedFiles(repoPath: string, ref: string): Promise<string[]> {
    const r = await this.readAllow(
      repoPath,
      ["diff", "--name-only", "-z", "--diff-filter=A", `HEAD..${ref}`],
      [GIT_FATAL],
    );
    if (r.code !== GIT_OK) return [];
    return r.stdout
      .split("\0")
      .filter((s) => s.length > 0)
      .map((s) => s.replace(/\\/g, "/"));
  }

  /** stash 条数 */
  async stashCount(repoPath: string): Promise<number> {
    return (await this.stashRefs(repoPath)).length;
  }

  /** git 配置读取（非仓库级可选） */
  async configGet(repoPath: string, key: string): Promise<string | null> {
    const r = await this.readAllow(repoPath, ["config", "--get", key], [GIT_FATAL]);
    const v = r.stdout.trim();
    return r.code === GIT_OK && v !== "" ? v : null;
  }
}
