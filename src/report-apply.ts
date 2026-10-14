/**
 * M11 报告渲染（apply 模式）—— P2 阶段。
 *
 * 与 report.ts（dry-run）的关系：
 *   report.ts     → 预判报告（未改动任何文件）
 *   report-apply  → 执行报告（真的 merge 了，附四道防线结果）
 *
 * 两者共用需求聚合与"改了什么"的渲染，差异在于总览与结论部分。
 */

import type { ApplySummary, RepoMergeOutcome, Requirement } from "./types";
import { EXIT_NEEDS_ATTENTION, EXIT_OK } from "./types";
import { renderRequirementBody, fmtTime, fmtDuration } from "./report";

function attemptLabel(a: RepoMergeOutcome["attempt"]): string {
  switch (a) {
    case "merged":
      return "✅ 已拉取";
    case "skipped-overlap":
      return "⚠️ 跳过·有重叠";
    case "skipped-untracked":
      return "⛔ 跳过·未跟踪碰撞";
    case "skipped-not-behind":
      return "⏭️ 无新提交";
    case "skipped-locked":
      return "🔒 跳过·仓库被占用";
    case "skipped-idempotent":
      return "♻️ 跳过·已处理过";
    case "backup-failed":
      return "🛑 中止·备份不可靠";
    case "merge-failed":
      return "❌ 拉取失败";
    case "verify-failed-restored":
      return "↩️ 校验不过·已还原";
    case "verify-failed-unrestored":
      return "🚨 校验不过·还原不完整";
  }
}

export function renderApplyReport(s: ApplySummary): string {
  const L: string[] = [];
  const t = s.totals;

  L.push(`# 拉取报告 ${fmtTime(s.startedAt)}`);
  L.push("");
  L.push(
    `> **模式: APPLY（已执行拉取）** · 耗时 ${fmtDuration(s.durationMs)} · 仓库 ${t.repos} 个`,
  );
  L.push(`> 仓库根: \`${s.repoRoot}\``);
  L.push("");

  if (t.verifyFailedUnrestored > 0) {
    L.push(
      "> 🚨 **有仓库校验不过且还原不完整，请立即人工检查！见下方「需要关注」一节。**",
    );
    L.push("");
  }

  // ---------------- 总览
  L.push("## 总览");
  L.push("");
  L.push("| 结果 | 数量 | 仓库 |");
  L.push("|---|---:|---|");
  const groupOf = (a: RepoMergeOutcome["attempt"]): string[] =>
    s.merges.filter((m) => m.attempt === a).map((m) => m.repo);
  const rows: [string, number, string[]][] = [
    ["✅ 已拉取", t.merged, groupOf("merged")],
    ["⚠️ 跳过·有重叠", t.skippedOverlap, groupOf("skipped-overlap")],
    ["⛔ 跳过·未跟踪碰撞", t.skippedUntracked, groupOf("skipped-untracked")],
    ["⏭️ 无新提交", t.skippedNotBehind, groupOf("skipped-not-behind")],
    ["🔒 跳过·仓库被占用", t.skippedLocked, groupOf("skipped-locked")],
    ["♻️ 跳过·已处理过", t.skippedIdempotent, groupOf("skipped-idempotent")],
    ["🛑 中止·备份不可靠", t.backupFailed, groupOf("backup-failed")],
    ["❌ 拉取失败", t.mergeFailed, groupOf("merge-failed")],
    ["↩️ 校验不过·已还原", t.verifyFailedRestored, groupOf("verify-failed-restored")],
    ["🚨 校验不过·还原不完整", t.verifyFailedUnrestored, groupOf("verify-failed-unrestored")],
  ];
  for (const [label, count, repos] of rows) {
    if (count === 0 && repos.length === 0) continue;
    const list =
      repos.length === 0
        ? "—"
        : repos.length > 12
          ? `${repos.slice(0, 12).join(", ")} 等 ${repos.length} 个`
          : repos.join(", ");
    L.push(`| ${label} | ${count} | ${list} |`);
  }
  L.push("");

  // ---------------- 已拉取的仓库
  const merged = s.merges.filter((m) => m.attempt === "merged");
  L.push(`## 已拉取的仓库（${merged.length} 个）`);
  L.push("");
  if (merged.length === 0) {
    L.push("本次没有仓库需要拉取。");
    L.push("");
  } else {
    L.push("| 仓库 | 变化 | 备份 |");
    L.push("|---|---|---|");
    for (const m of merged) {
      const from = m.headBefore.slice(0, 8);
      const to = m.newHeadSha ? m.newHeadSha.slice(0, 8) : "?";
      L.push(`| ${m.repo} | \`${from}\` → \`${to}\` | ${m.backupPatchBytes} 字节 |`);
    }
    L.push("");
    L.push("> 你的每次拉取都先做了备份。回滚方式见每仓库的 `[还原]` 说明。");
    L.push("");
  }

  // ---------------- 需求
  L.push(`## 需求变更（按需求聚合，共 ${s.requirements.length} 项）`);
  L.push("");
  if (s.requirements.length === 0) {
    L.push("本次拉取没有新的需求变更。");
    L.push("");
  } else {
    s.requirements.forEach((r: Requirement, i: number) => {
      L.push(...renderRequirementBody(r, i + 1));
    });
  }

  // ---------------- 跳过与异常
  const problems = s.merges.filter(
    (m) =>
      m.attempt === "skipped-overlap" ||
      m.attempt === "skipped-untracked" ||
      m.attempt === "backup-failed" ||
      m.attempt === "merge-failed" ||
      m.attempt === "verify-failed-restored" ||
      m.attempt === "verify-failed-unrestored",
  );

  if (problems.length > 0) {
    L.push(`## 需要关注（${problems.length} 个仓库）`);
    L.push("");
    for (const m of problems) {
      L.push(`### ${m.repo} — ${attemptLabel(m.attempt)}`);
      L.push("");
      for (const n of m.notes) L.push(`- ${n}`);
      if (m.verify) {
        L.push(
          `- 校验：unmerged=${m.verify.unmergedPaths.length} ` +
            `markers=${m.verify.filesWithMarkers.length} ` +
            `stash=${m.verify.stashCount} merge退出码=${m.verify.exitCode}` +
            `（注：退出码不可单独作为判据，见 docs/08）`,
        );
      }
      if (m.attempt === "verify-failed-unrestored") {
        L.push("");
        L.push(`> 🚨 **该仓库还原不完整，请立即人工检查！**`);
        L.push(`> 备份位置：\`${m.backupDir ?? "(无)"}\``);
      }
      L.push("");
    }
  }

  // ---------------- 页脚
  L.push("---");
  L.push("");
  L.push(`- 生成时间: ${fmtTime(s.finishedAt)}`);
  L.push(`- 模式: apply`);
  L.push(`- 退出码: ${s.hasFatal ? 2 : s.hasProblem ? EXIT_NEEDS_ATTENTION : EXIT_OK}`);
  L.push("");
  L.push("### 本次执行的四道防线");
  L.push("");
  L.push("1. **仓库外快照**：拉取前备份 `HEAD` + `patch`（已用 `apply --reverse --check` 校验）");
  L.push("2. **隔离合并**：只对有重叠为 0 的仓库执行 merge，从源头避开已知陷阱");
  L.push("3. **事后校验**：独立检查 unmerged / 冲突标记 / stash，**不采信退出码**");
  L.push("4. **失败还原**：任何异常都回到操作前状态，并比对状态指纹");
  L.push("");
  L.push("> 本次**未执行任何 push**。所有合并结果只落在本地。");
  L.push("");

  return L.join("\n");
}
