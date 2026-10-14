/**
 * M12 审计 —— 每仓库一行 JSONL，便于日后 grep / 统计。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ApplySummary, RepoAnalysis, RunSummary } from "./types";

function toRecord(a: RepoAnalysis, durationMs: number): Record<string, unknown> {
  return {
    repo: a.repo.name,
    branch: a.repo.branch,
    headSha: a.repo.headSha,
    remoteSha: a.remoteSha,
    ahead: a.ahead,
    behind: a.behind,
    outcome: a.outcome,
    dirtyTracked: a.dirtyTrackedCount,
    dirtyUntracked: a.dirtyUntrackedCount,
    remoteChangedFiles: a.remoteChanges.length,
    collisionTracked: a.collision.tracked.length,
    collisionUntracked: a.collision.untracked.length,
    preflightIssues: a.preflight.issues.map((i) => i.kind),
    durationMs,
    ...(a.error ? { error: a.error } : {}),
  };
}

export function writeAudit(config: { paths: { audit: string } }, summary: RunSummary): string {
  fs.mkdirSync(config.paths.audit, { recursive: true });
  const day = summary.startedAt.slice(0, 10);
  const file = path.join(config.paths.audit, `${day}.jsonl`);

  const lines: string[] = [];
  const perRepo = Math.max(
    1,
    Math.round(summary.durationMs / Math.max(1, summary.analyses.length)),
  );
  for (const a of summary.analyses) {
    lines.push(
      JSON.stringify({
        ts: summary.startedAt,
        mode: summary.mode,
        ...toRecord(a, perRepo),
      }),
    );
  }
  lines.push(
    JSON.stringify({
      ts: summary.finishedAt,
      mode: summary.mode,
      kind: "run-summary",
      totals: summary.totals,
      durationMs: summary.durationMs,
      hasProblem: summary.hasProblem,
    }),
  );

  fs.appendFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}

/** apply 模式的审计：每仓库一行 merge 结果 + 一行汇总 */
export function writeApplyAudit(
  config: { paths: { audit: string } },
  summary: ApplySummary,
): string {
  fs.mkdirSync(config.paths.audit, { recursive: true });
  const day = summary.startedAt.slice(0, 10);
  const file = path.join(config.paths.audit, `${day}.jsonl`);

  const lines: string[] = [];
  for (const m of summary.merges) {
    lines.push(
      JSON.stringify({
        ts: summary.startedAt,
        mode: "apply",
        repo: m.repo,
        attempt: m.attempt,
        headBefore: m.headBefore,
        headAfter: m.newHeadSha,
        backupDir: m.backupDir,
        backupPatchBytes: m.backupPatchBytes,
        restored: m.restored,
        verify: m.verify,
        durationMs: m.durationMs,
        ...(m.error ? { error: m.error } : {}),
      }),
    );
  }
  lines.push(
    JSON.stringify({
      ts: summary.finishedAt,
      mode: "apply",
      kind: "apply-summary",
      totals: summary.totals,
      durationMs: summary.durationMs,
      hasProblem: summary.hasProblem,
      hasFatal: summary.hasFatal,
    }),
  );

  fs.appendFileSync(file, lines.join("\n") + "\n", "utf8");
  return file;
}
