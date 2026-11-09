import { Git } from "../git";
import { ExecError } from "../exec";
import { parseNameStatus } from "./history";
import { hash, relativePath } from "./paths";
import { excluded } from "./scan";
import type { ReadRequest, SourceSpan } from "./retrieve";
import type { ProjectConfig, ProjectIndex } from "./types";

export interface ChangeSelection {
  mode: "base-to-worktree";
  repo: string;
  base: string;
  head: string | null;
  files: { file: string; status: string; indexed: boolean; reason?: string }[];
  excludedPaths: number;
  focusReads: ReadRequest[];
  unavailable: string[];
  fingerprint: string;
}

export function inScope(file: string, scope: string): boolean { return file === scope || file.startsWith(scope + "/"); }

/** Coverage of bounded current-side hunk hints, not a claim to have read every changed line. */
export function focusCoverage(selection: ChangeSelection, spans: SourceSpan[]) {
  return selection.focusReads.map((range) => {
    const startLine = range.startLine!; const endLine = range.endLine!;
    const overlaps = spans.filter((s) => s.file === range.id && s.endLine >= startLine && s.startLine <= endLine)
      .map((s) => [Math.max(startLine, s.startLine), Math.min(endLine, s.endLine)] as const).sort((a, b) => a[0] - b[0]);
    let readLines = 0; let previousEnd = startLine - 1;
    for (const [start, end] of overlaps) { readLines += Math.max(0, end - Math.max(start - 1, previousEnd)); previousEnd = Math.max(previousEnd, end); }
    return { file: range.id, startLine, endLine, readLines, fullyRead: readLines === endLine - startLine + 1 };
  });
}

/** Select current evidence, not old diff text: base content can contain removed private data. */
export async function selectChanges(index: ProjectIndex, cfg: ProjectConfig, scope: string, base: string): Promise<ChangeSelection> {
  relativePath(scope);
  if (!base.trim() || base.length > 500 || base.startsWith("-") || /[\x00-\x20]/.test(base)) throw new Error("--base 必须是本地提交引用，不允许选项或空白字符");
  const repo = index.repositories.find((r) => r.id === scope.split("/")[0]);
  if (!repo?.git || !repo.head) throw new Error("变更审查需要具有提交历史的指定Git仓库");
  const git = new Git(cfg.gitExe, 120000);
  let sha: string;
  try { sha = (await git.raw(repo.root, ["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`])).trim(); }
  catch { throw new Error("无法解析本地基准提交；请确认引用存在，程序不会自动fetch"); }
  if (!/^[a-f0-9]{40,64}$/.test(sha)) throw new Error("无效基准提交SHA");
  let tracked: string; let untracked: string;
  try {
    const conflicts = (await git.raw(repo.root, ["diff", "--no-ext-diff", "--no-textconv", "--diff-filter=U", "--name-only", "-z", "--"]))
      .split("\0").filter(Boolean);
    if (conflicts.some((rel) => inScope(`${repo.id}/${rel}`, scope))) throw new Error("unmerged");
    tracked = await git.raw(repo.root, ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-status", "-z", sha, "--"]);
    untracked = await git.raw(repo.root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  } catch (e) {
    if ((e as Error).message === "unmerged") throw new Error("指定范围含未解决的Git冲突，无法建立变更审查基线");
    throw new Error("无法读取Git变更清单（可能超出输出限制），请缩小项目范围或检查仓库");
  }
  const paths = new Map(parseNameStatus(tracked).map((f) => [f.path, f.status]));
  for (const file of untracked.split("\0").filter(Boolean)) if (!paths.has(file)) paths.set(file, "?");
  const selection: ChangeSelection = { mode: "base-to-worktree", repo: repo.id, base: sha, head: repo.head,
    files: [], excludedPaths: 0, focusReads: [], unavailable: [], fingerprint: "" };
  const byId = new Map(index.files.map((f) => [f.id, f]));
  let focusLimit = false;
  for (const [rel, status] of [...paths].sort(([a], [b]) => a.localeCompare(b))) {
    const id = `${repo.id}/${rel}`;
    if (!inScope(id, scope)) continue;
    try { relativePath(rel); }
    catch { selection.excludedPaths++; continue; }
    if (excluded(rel, cfg.exclude) || excluded(id, cfg.exclude)) { selection.excludedPaths++; continue; }
    const file = byId.get(id);
    if (status === "U") throw new Error("指定范围含未解决的Git冲突，无法建立变更审查基线");
    selection.files.push({ file: id, status, indexed: !!file,
      ...(!file ? { reason: status === "D" ? "deleted-current-source-unavailable" : "not-indexed" } : {}) });
    if (!file || status === "D") continue;
    if (selection.focusReads.length >= cfg.maxReadFiles) { focusLimit = true; continue; }
    if (status === "?" || status === "A") {
      selection.focusReads.push({ id, startLine: 1, endLine: Math.min(80, file.text.split(/\r?\n/).length) });
      continue;
    }
    let diff: string;
    try {
      diff = await git.raw(repo.root, ["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3", "--no-color", sha, "--", rel]);
    } catch (e) {
      if (!(e instanceof ExecError) || e.reason !== "output-limit") throw new Error("无法读取变化行范围");
      selection.unavailable.push(`change ranges exceed output limit: ${id}`); continue;
    }
    for (const match of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
      if (selection.focusReads.length >= cfg.maxReadFiles) { focusLimit = true; break; }
      const start = Math.min(file.text.split(/\r?\n/).length, Math.max(1, Number(match[1]))); const count = match[2] === undefined ? 1 : Number(match[2]);
      selection.focusReads.push({ id, startLine: start, endLine: Math.min(file.text.split(/\r?\n/).length, start + Math.max(1, count) - 1) });
    }
  }
  if (focusLimit) selection.unavailable.push("changed-line read hints exceed maxReadFiles; not all hunks were prioritized");
  const data = { ...selection, fingerprint: undefined };
  selection.fingerprint = hash(JSON.stringify(data));
  return selection;
}
