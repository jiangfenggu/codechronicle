/**
 * P3c / P3d 落盘 —— 把消解结果写回工作区。
 *
 * ★ 这是整个项目风险最高的操作，因此：
 *
 *   1. 每个文件落盘前必须经过 SwitchGuard 判定（见 switches.ts）
 *   2. 落盘前必须已确认通过四道门禁
 *   3. 落盘前必须备份原文件（万一门禁有漏洞，还能回滚）
 *   4. 落盘后重新校验工作区状态（unmerged / markers 必须归零）
 *
 * ★ 两种落盘模式（由开关决定）：
 *      writeSuggested=true 且 apply.enabled=false  → 写 <file>.suggested（不动原文件）
 *      apply.enabled=true                          → 直接写 <file>（真正落盘）
 *
 *   .suggested 是刻意设计的"过渡态"：即使不开落盘，
 *   你也能拿到建议结果，自己复制过去或做对比。
 *
 * ★ 落盘方式说明：
 *   使用 `git add <file>` 把结果标记为已解决（而不是直接写文件了事）。
 *   这会让 git 的索引与工作区一致，`git status` 不再显示 UU。
 *   若只写文件不 add，仓库会一直处于"未解决"状态。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "../git";
import type { Logger } from "../logger";
import type { FileResolution, ResolveDecision } from "../types";
import type { SwitchGuard } from "../switches";

export interface ApplyOutcome {
  file: string;
  /** 实际做了什么 */
  action: "written" | "suggested" | "skipped" | "failed";
  /** 说明为什么（拒绝原因 / 成功细节） */
  reason: string;
  /** 决策链（来自 SwitchGuard，便于审计） */
  chain: string[];
  /** 备份文件路径（落盘时） */
  backupPath: string | null;
  /** 落盘后是否通过复检 */
  verified: boolean | null;
}

export interface RepoApplyResult {
  repo: string;
  outcomes: ApplyOutcome[];
  written: number;
  suggested: number;
  skipped: number;
  failed: number;
  /** 落盘后仓库是否已无未合并文件 */
  cleanAfterApply: boolean | null;
  /** 编译/测试验证结果（未启用时为 null） */
  verify: { outcome: string; detail: string; rolledBack: boolean } | null;
}

export interface ApplyOptions {
  /** 开关判定器 */
  guard: SwitchGuard;
  /** 仓库根 */
  repoRoot: string;
  /** 本次运行标识 */
  runId: string;
  /** 备份根目录（放原文件副本） */
  backupRoot: string;
  logger: Logger;
  /**
   * 编译/测试验证回调（由主控注入，默认不启用）。
   * 返回 block=true 时，applyRepo 会把本次已写入的文件全部恢复。
   */
  verify?: () => Promise<{ block: boolean; detail: string; outcome: string }>;
}

/**
 * 落盘一个文件。
 *
 * 判定顺序（任一不满足即不落盘，转 .suggested）：
 *   1. 有可用结果（finalContent 非空）
 *   2. 四道门禁全过
 *   3. 开关允许（确定性层 / AI 层分别判）
 *   4. 备份成功
 *   5. 写入 + git add
 *   6. 复检
 */
async function applyOne(
  repoPath: string,
  res: FileResolution,
  opts: ApplyOptions,
  gitAdd: (repoPath: string, file: string) => Promise<void>,
  gitUnmerged: (repoPath: string) => Promise<string[]>,
): Promise<ApplyOutcome> {
  const { guard, logger } = opts;
  const file = res.file;
  const abs = path.posix.join(repoPath, file);
  const base: ApplyOutcome = {
    file,
    action: "skipped",
    reason: "",
    chain: [],
    backupPath: null,
    verified: null,
  };

  // ---- 1) 必须有结果
  if (res.finalContent === null || res.finalContent.trim() === "") {
    return { ...base, reason: "无可用合并结果" };
  }

  // ★ 落盘前提：仓库必须处于真实 merge 状态（写入 + git add 才有意义）。
  //
  //   只读预览与隔离 worktree 都【不是】业务仓库的真实合并状态：
  //   直接写文件 + git add 会产生“没有 MERGE_HEAD 的暂存内容”——
  //   用户随后 git pull 时 git 仍会报本地改动会被覆盖，状态难以收拾。
  //   因此这两类来源一律只出仓库外建议/补丁，绝不写业务仓库。
  if (res.source !== "index-stage" && res.source !== "conflict-markers") {
    const isPreview = res.source === "worktree-preview";
    try {
      const sugDir = path.posix.join(
        opts.backupRoot,
        opts.runId,
        isPreview ? "suggestions" : "isolated-suggestions",
        res.repo,
      );
      const sugPath = path.posix.join(sugDir, `${file}.suggested`);
      fs.mkdirSync(path.posix.dirname(sugPath), { recursive: true });
      fs.writeFileSync(sugPath, res.finalContent, "utf8");
      return {
        ...base,
        action: "suggested",
        reason:
          `来源 ${res.source} 没有真实 merge 状态，落盘会产生无归属暂存内容；` +
          `已写建议文件：${sugPath}`,
        chain: [`source=${res.source}`, "apply=denied", "reason=no-merge-state"],
      };
    } catch (err) {
      return {
        ...base,
        action: "failed",
        reason: `写外部建议文件失败：${(err as Error).message}`,
        chain: [`source=${res.source}`, "apply=denied"],
      };
    }
  }

  // ---- 2) 门禁必须全过
  if (!res.gates || !res.gates.pass) {
    return {
      ...base,
      reason: "四道门禁未全过，不落盘",
      chain: res.gates
        ? [
            `门禁1=${res.gates.g1NoMarkers.pass}`,
            `门禁2=${res.gates.g2BothSidesPresent.pass}`,
            `门禁3=${res.gates.g3Structure.pass}`,
            `门禁4=${res.gates.g4Confidence.pass}`,
          ]
        : ["门禁未执行"],
    };
  }

  // ---- 3) 开关判定：区分确定性层与 AI 层
  const isAiLayer = res.finalLayer === 4;
  const decision: ResolveDecision | null = res.finalDecision;
  const conf = res.attempts.find((a) => a.layer === res.finalLayer)?.confidence ?? null;

  const sw = isAiLayer ? guard.canApplyAi(conf) : guard.canApplyDeterministic();

  if (!sw.allowed) {
    // 不落盘 —— 但若允许，写 .suggested 供参考
    if (guard.shouldWriteSuggested()) {
      try {
        const sugPath = `${abs}.suggested`;
        fs.writeFileSync(sugPath, res.finalContent, "utf8");
        return {
          ...base,
          action: "suggested",
          reason: `未落盘（${sw.reason}）；已写建议文件 ${path.posix.basename(sugPath)}`,
          chain: sw.chain,
        };
      } catch (err) {
        return {
          ...base,
          action: "failed",
          reason: `写建议文件失败：${(err as Error).message}`,
          chain: sw.chain,
        };
      }
    }
    return { ...base, reason: sw.reason, chain: sw.chain };
  }

  // 决策必须明确允许自动合并
  if (decision !== "auto-merge") {
    return {
      ...base,
      reason: `决策为 ${decision ?? "未定"}，不落盘`,
      chain: [...sw.chain, `decision=${decision}`],
    };
  }

  const chain = [...sw.chain, `层=${res.finalLayer}`, `置信度=${conf ?? "-"}`];

  // ---- 4) 备份原文件（万一门禁有漏洞，还能回滚）
  let backupPath: string | null = null;
  try {
    const bkDir = path.posix.join(opts.backupRoot, opts.runId, "resolved-originals", res.repo);
    fs.mkdirSync(bkDir, { recursive: true });
    const safe = file.replace(/[\\/]/g, "__");
    backupPath = path.posix.join(bkDir, `${safe}.orig`);
    fs.copyFileSync(abs, backupPath);
  } catch (err) {
    return {
      ...base,
      action: "failed",
      reason: `原文件备份失败，拒绝落盘：${(err as Error).message}`,
      chain,
    };
  }

  // ---- 5) 写入
  try {
    // 保留原有行尾风格（避免把 CRLF 文件写成 LF 造成满屏 diff）
    const orig = fs.readFileSync(abs, "utf8");
    const useCrlf = orig.includes("\r\n") && !res.finalContent.includes("\r\n");
    const content = useCrlf ? res.finalContent.replace(/\n/g, "\r\n") : res.finalContent;
    fs.writeFileSync(abs, content, "utf8");
  } catch (err) {
    return {
      ...base,
      action: "failed",
      reason: `写入失败：${(err as Error).message}`,
      chain,
      backupPath,
    };
  }

  // ---- 6) git add（标记为已解决，否则仓库一直处于 UU 状态）
  try {
    await gitAdd(repoPath, file);
  } catch (err) {
    // 写入成功但 add 失败 → 尽力回滚文件
    try {
      if (backupPath) fs.copyFileSync(backupPath, abs);
    } catch {
      /* 回滚失败也不掩盖原始错误 */
    }
    return {
      ...base,
      action: "failed",
      reason: `git add 失败（文件已回滚）：${(err as Error).message}`,
      chain,
      backupPath,
    };
  }

  // ---- 7) 独立复检当前文件：不得仍为 unmerged，也不得残留冲突标记。
  try {
    const still = await gitUnmerged(repoPath);
    const text = fs.readFileSync(abs, "utf8");
    if (still.includes(file) || /^(?:<<<<<<<|=======|>>>>>>>)/m.test(text)) {
      if (backupPath) fs.copyFileSync(backupPath, abs);
      try {
        await gitAdd(repoPath, file);
      } catch {
        // 保留原始失败原因；仓库级复检仍会报告异常
      }
      return {
        ...base,
        action: "failed",
        reason: "落盘复检失败，已恢复原文件",
        chain,
        backupPath,
        verified: false,
      };
    }
  } catch (err) {
    if (backupPath) fs.copyFileSync(backupPath, abs);
    return {
      ...base,
      action: "failed",
      reason: `落盘复检异常，已恢复原文件：${(err as Error).message}`,
      chain,
      backupPath,
      verified: false,
    };
  }

  logger.info(`[apply] ${file}: 已落盘（层 ${res.finalLayer}，置信度 ${conf ?? "-"}）`);
  return {
    ...base,
    action: "written",
    reason: `已落盘（层 ${res.finalLayer}，置信度 ${conf ?? "-"}）`,
    chain,
    backupPath,
    verified: true,
  };
}

/**
 * 落盘一个仓库的所有可落盘文件，并在最后复检仓库状态。
 */
export async function applyRepo(
  repoName: string,
  git: Git,
  resolutions: FileResolution[],
  opts: ApplyOptions,
): Promise<RepoApplyResult> {
  const repoPath = `${opts.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
  const out: RepoApplyResult = {
    repo: repoName,
    outcomes: [],
    written: 0,
    suggested: 0,
    skipped: 0,
    failed: 0,
    cleanAfterApply: null,
    verify: null,
  };

  if (resolutions.length === 0) return out;

  opts.logger.info(`[apply] ${repoName}: ${resolutions.length} 个文件待处理`);

  for (const res of resolutions) {
    // git add 走 git.ts（保持"git 调用唯一入口"的约定）
    const r = await applyOne(
      repoPath,
      res,
      opts,
      (p, f) => git.addPath(p, f),
      (p) => git.unmergedPaths(p),
    );

    out.outcomes.push({
      file: r.file,
      action: r.action,
      reason: r.reason,
      chain: r.chain,
      backupPath: r.backupPath,
      verified: r.verified,
    });

    if (r.action === "written") out.written++;
    else if (r.action === "suggested") out.suggested++;
    else if (r.action === "failed") out.failed++;
    else out.skipped++;
  }

  // ---- 门禁 6：编译/测试验证（可选）
  // 验证失败 → 把本次写入的文件全部恢复，不允许“编译不过还留在工作区”。
  if (opts.verify && out.written > 0) {
    try {
      const v = await opts.verify();
      out.verify = { outcome: v.outcome, detail: v.detail, rolledBack: v.block };
      if (v.block) {
        opts.logger.error(`[apply] ${repoName}: 验证未通过（${v.outcome}）：${v.detail}，回滚本次写入`);
        for (const o2 of out.outcomes) {
          if (o2.action !== "written" || !o2.backupPath) continue;
          try {
            fs.copyFileSync(o2.backupPath, path.posix.join(repoPath, o2.file));
            await git.addPath(repoPath, o2.file);
          } catch (err) {
            opts.logger.error(`[apply] ${repoName}/${o2.file}: 回滚失败 ${(err as Error).message}`);
            continue;
          }
          o2.action = "failed";
          o2.verified = false;
          o2.reason = `验证未通过（${v.outcome}）已回滚：${v.detail.slice(0, 160)}`;
          out.written--;
          out.failed++;
        }
      } else if (v.outcome === "pass") {
        opts.logger.info(`[apply] ${repoName}: 验证通过（${v.detail}）`);
      }
    } catch (err) {
      out.verify = { outcome: "inconclusive", detail: (err as Error).message, rolledBack: false };
      opts.logger.warn(`[apply] ${repoName}: 验证执行异常 ${(err as Error).message}`);
    }
  }

  // ---- 复检：落盘后仓库应无未合并文件
  if (out.written > 0) {
    try {
      const still = await git.unmergedPaths(repoPath);
      out.cleanAfterApply = still.length === 0;
      if (!out.cleanAfterApply) {
        opts.logger.warn(
          `[apply] ${repoName}: 落盘后仍有 ${still.length} 个未合并文件：${still.slice(0, 5).join(", ")}`,
        );
      }
    } catch (err) {
      opts.logger.warn(`[apply] ${repoName}: 复检失败 ${(err as Error).message}`);
    }
  }

  return out;
}
