/**
 * M11 报告生成 —— dry-run 的最终产出。
 *
 * 三来源标注（对应方案里的"权威 + 推测"）：
 *   事实        commit 首行
 *   [作者备注]  commit body（你说会写简略的）
 *   [推测]      AI 从 diff 反推 —— P3 才有，P1 明确标注"待补"
 *
 * 关键：按需求聚合，不按仓库罗列。
 * 关键：预判口径如实标注，不把"可能冲突"说成"必然冲突"。
 */

import type { RepoAnalysis, Requirement, RunSummary } from "./types";
import { EXIT_OK } from "./types";

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function fmtTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return m > 0 ? `${m}分${pad(s % 60)}秒` : `${s}秒`;
}

function renderRequirement(req: Requirement, index: number): string[] {
  return renderRequirementBody(req, index);
}

/** 需求条目的正文渲染（dry-run 与 apply 报告共用） */
export function renderRequirementBody(req: Requirement, index: number): string[] {
  const out: string[] = [];
  out.push(`### 需求 ${index}: ${req.title}`);
  out.push("");
  out.push(`- **仓库**: ${req.repos.join(", ")}`);
  out.push(`- **提交数**: ${req.commits.length}`);

  if (req.files.length > 0) {
    out.push(`- **改了什么**:`);
    for (const f of req.files.slice(0, 25)) {
      out.push(`  - \`${f.repo}/${f.path}\` +${f.added}/-${f.deleted}`);
    }
    if (req.files.length > 25) out.push(`  - …另有 ${req.files.length - 25} 个文件`);
  } else {
    out.push(`- **改了什么**: （未采集到文件明细）`);
  }

  out.push(`- **提交明细**:`);
  for (const c of req.commits.slice(0, 10)) {
    out.push(`  - \`${c.sha}\` ${c.author} ${c.date.slice(0, 10)} — ${c.subject}`);
  }
  if (req.commits.length > 10) out.push(`  - …另有 ${req.commits.length - 10} 条`);

  // 为什么：优先作者备注，缺失则明确标注待补
  const withBody = req.commits.filter((c) => c.body.trim() !== "");
  if (withBody.length > 0) {
    out.push(`- **为什么**:`);
    for (const c of withBody.slice(0, 5)) {
      const bodyOneLine = c.body.trim().split(/\r?\n/).join(" / ");
      out.push(`  - [作者备注] ${bodyOneLine}`);
    }
    const missing = req.commits.length - withBody.length;
    if (missing > 0) {
      out.push(
        `  - [推测] ${missing} 条提交无作者备注 —— 待 P3 由 AI 从 diff 反推（届时会标注置信度与依据）`,
      );
    }
  } else {
    out.push(
      `- **为什么**: 全部 ${req.commits.length} 条提交均无作者备注 —— 待 P3 由 AI 从 diff 反推`,
    );
  }
  out.push("");
  return out;
}

export function renderReport(summary: RunSummary): string {
  const L: string[] = [];
  const modeLabel =
    summary.mode === "dry-run"
      ? "DRY-RUN（未改动任何文件）"
      : "APPLY（注意：该模式会写入工作区）";

  L.push(`# 拉取报告 ${fmtTime(summary.startedAt)}`);
  L.push("");
  L.push(`> **模式: ${modeLabel}** · 耗时 ${fmtDuration(summary.durationMs)} · 仓库 ${summary.totals.repos} 个`);
  L.push(`> 仓库根: \`${summary.repoRoot}\``);
  L.push("");

  if (summary.mode === "dry-run") {
    L.push(
      "> 本报告为**预判**：只执行了 `git fetch`（仅更新远端引用）与只读查询，**未做任何工作区改动**，" +
        "也未执行 `merge`。因此「预判有重叠」不等于「一定冲突」—— 是否真冲突需 merge 时才能确定。",
    );
    L.push("");
  }

  // ---------------- 总览
  const t = summary.totals;
  L.push("## 总览");
  L.push("");
  L.push("| 结果 | 数量 | 仓库 |");
  L.push("|---|---:|---|");
  const groupOf = (o: RepoAnalysis["outcome"]): string[] =>
    summary.analyses.filter((a) => a.outcome === o).map((a) => a.repo.name);

  const rows: [string, number, string[]][] = [
    ["✅ 可更新", t.wouldUpdate, groupOf("would-update")],
    ["⚠️ 预判有重叠", t.wouldConflict, groupOf("would-conflict")],
    ["⛔ 未跟踪文件会挡住", t.wouldBlockUntracked, groupOf("would-block-untracked")],
    ["⏭️ 无新提交", t.noNewCommits, groupOf("no-new-commits")],
    ["🔒 已跳过(体检)", t.skippedPreflight, groupOf("skipped-preflight")],
    ["❌ 拉取失败", t.fetchFailed, groupOf("fetch-failed")],
  ];
  for (const [label, count, repos] of rows) {
    const list = repos.length === 0 ? "—" : repos.length > 12 ? `${repos.slice(0, 12).join(", ")} 等 ${repos.length} 个` : repos.join(", ");
    L.push(`| ${label} | ${count} | ${list} |`);
  }
  L.push("");
  L.push(`> 其中 **${t.reposWithDirty}** 个仓库存在本地未提交改动（你的 WIP，全程未被触碰）。`);
  L.push("");

  // ---------------- 需求
  L.push(`## 需求变更（按需求聚合，共 ${summary.requirements.length} 项）`);
  L.push("");
  if (summary.requirements.length === 0) {
    L.push("本次拉取没有新的需求变更。");
    L.push("");
  } else {
    summary.requirements.forEach((r, i) => {
      L.push(...renderRequirement(r, i + 1));
    });
  }

  // ---------------- 你的 WIP
  const dirtyRepos = summary.analyses.filter((a) => a.dirty.length > 0);
  L.push(`## 本地未提交改动（${dirtyRepos.length} 个仓库）`);
  L.push("");
  if (dirtyRepos.length === 0) {
    L.push("无。");
    L.push("");
  } else {
    L.push("| 仓库 | 已修改/已暂存 | 未跟踪 |");
    L.push("|---|---:|---:|");
    for (const a of dirtyRepos) {
      L.push(`| ${a.repo.name} | ${a.dirtyTrackedCount} | ${a.dirtyUntrackedCount} |`);
    }
    L.push("");
  }

  // ---------------- 需要人工
  const human = summary.analyses.filter(
    (a) => a.outcome === "would-conflict" || a.outcome === "would-block-untracked",
  );
  L.push("## 需要人工关注");
  L.push("");
  if (human.length === 0) {
    L.push("无。");
    L.push("");
  } else {
    for (const a of human) {
      L.push(`### ${a.repo.name}`);
      L.push("");
      for (const n of a.notes) L.push(`- ${n}`);
      if (a.collision.tracked.length > 0) {
        L.push(`- 双方都改过的文件（${a.collision.tracked.length} 个）:`);
        for (const p of a.collision.tracked.slice(0, 30)) L.push(`  - \`${p}\``);
        if (a.collision.tracked.length > 30) {
          L.push(`  - …另有 ${a.collision.tracked.length - 30} 个`);
        }
      }
      if (a.collision.untracked.length > 0) {
        L.push(`- 会被覆盖的本地未跟踪文件（${a.collision.untracked.length} 个）:`);
        for (const p of a.collision.untracked.slice(0, 30)) L.push(`  - \`${p}\``);
      }
      L.push(
        `- 你的改动**全程未被触碰**（dry-run 未执行 merge / stash / checkout / clean 中的任何一项）`,
      );
      L.push("");
    }
  }

  // ---------------- 跳过与失败
  const skipped = summary.analyses.filter((a) => a.outcome === "skipped-preflight");
  if (skipped.length > 0) {
    L.push("## 已跳过的仓库（前置体检）");
    L.push("");
    for (const a of skipped) {
      L.push(`### ${a.repo.name}`);
      L.push("");
      for (const i of a.preflight.issues) {
        L.push(`- ${i.blocking ? "⛔" : "ℹ️"} [${i.kind}] ${i.detail}`);
      }
      L.push("");
    }
  }

  const failed = summary.analyses.filter((a) => a.outcome === "fetch-failed");
  if (failed.length > 0) {
    L.push("## 拉取失败");
    L.push("");
    for (const a of failed) {
      L.push(`- **${a.repo.name}**: ${a.error ?? "未知错误"}（工作区零变化）`);
    }
    L.push("");
  }

  // ---------------- 页脚
  L.push("---");
  L.push("");
  L.push(`- 生成时间: ${fmtTime(summary.finishedAt)}`);
  L.push(`- 模式: ${summary.mode}`);
  L.push(`- 退出码语义: 0=正常, 1=有需人工, 2=致命`);
  L.push(`- 本次退出码: ${summary.hasProblem ? 1 : EXIT_OK}`);
  L.push("");
  L.push(
    "> P1 阶段说明：本阶段只做探测与报告，不执行 merge、不写 state.json、不备份、不调用 AI。" +
      "连续的 dry-run 报告将形成你自己的冲突画像，用于决定 P3 的 AI 合并权限范围。",
  );
  L.push("");

  return L.join("\n");
}
