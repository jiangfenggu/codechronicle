import { Git } from "../git";
import { ExecError } from "../exec";
import { excluded } from "./scan";
import { relativePath } from "./paths";
import type { HistoryEntry, HistoryIndex, ProjectConfig, Repository } from "./types";

export function parseNameStatus(raw: string): HistoryEntry["files"] {
  const fields = raw.split("\0");
  const files: HistoryEntry["files"] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    if (!status) continue;
    const first = fields[i++];
    if (!first) throw new Error("不完整的 Git name-status 输出");
    if (/^[RC]/.test(status)) {
      const second = fields[i++];
      if (!second) throw new Error("不完整的 Git 重命名记录");
      files.push({ status, previousPath: first, path: second });
    } else files.push({ status, path: first });
  }
  return files;
}

async function readEntry(git: Git, repo: Repository, sha: string, cfg: ProjectConfig): Promise<HistoryEntry> {
  const meta = (await git.raw(repo.root, ["show", "-s", "--format=%H%x00%P%x00%cI%x00%s%x00%b", sha])).split("\0");
  const parents = (meta[1] ?? "").trim().split(" ").filter(Boolean);
  const statusArgs = parents[0]
    ? ["diff", "--name-status", "-z", "--find-renames", parents[0], sha, "--"]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "--name-status", "-z", sha, "--"];
  const files = parseNameStatus(await git.raw(repo.root, statusArgs));
  const allowed = files.filter((f) => {
    try { relativePath(f.path); if (f.previousPath) relativePath(f.previousPath); }
    catch { return false; }
    return ![f.path, f.previousPath].filter((p): p is string => !!p)
      .some((p) => excluded(p, cfg.exclude) || excluded(`${repo.id}/${p}`, cfg.exclude));
  });
  let diff = "";
  let truncated = allowed.length !== files.length;
  if (cfg.maxDiffChars > 0 && allowed.length) {
    // Limit paths too, avoiding Windows command line limits on bulk commits.
    const selected: string[] = [];
    let argChars = 0;
    for (const f of allowed) {
      if (selected.length >= 30 || argChars + f.path.length > 4000) { truncated = true; break; }
      selected.push(f.path); argChars += f.path.length;
    }
    const args = parents[0]
      ? ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3", parents[0], sha, "--", ...selected]
      : ["show", "--format=", "--root", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3", sha, "--", ...selected];
    try {
      const raw = await git.raw(repo.root, ["--literal-pathspecs", ...args]);
      truncated ||= raw.length > cfg.maxDiffChars;
      diff = raw.slice(0, cfg.maxDiffChars);
    } catch (e) {
      if (!(e instanceof ExecError) || e.reason !== "output-limit") throw e;
      truncated = true; // Metadata remains useful; don't consume a partially parsed diff.
    }
  } else if (allowed.length) truncated = true;
  return { sha, parents, date: (meta[2] ?? "").trim(), subject: meta[3] ?? "", body: (meta[4] ?? "").trim(),
    files: allowed, diff, truncated };
}

/** Reconcile against the reachable DAG each run; pagination never skips a new commit. */
export async function updateHistory(git: Git, repo: Repository, cfg: ProjectConfig, old?: HistoryIndex): Promise<HistoryIndex> {
  if (!repo.git || !repo.head) return { head: repo.head, complete: true, shallow: false, entries: [], added: 0, reset: !!old?.head };
  const shallow = (await git.raw(repo.root, ["rev-parse", "--is-shallow-repository"])).trim() === "true";
  const reachable = (await git.raw(repo.root, ["rev-list", "--topo-order", `--max-count=${cfg.maxHistory + 1}`, repo.head]))
    .split(/\r?\n/).filter(Boolean);
  const bounded = reachable.slice(0, cfg.maxHistory);
  const wanted = new Set(bounded);
  const oldEntries = old?.entries ?? [];
  // A shallow boundary is rendered as a root by Git. Deepening can reveal its
  // parents even while the repository remains shallow; refresh those entries.
  const cached = new Map(oldEntries.filter((e) => wanted.has(e.sha) &&
    !(old?.shallow && e.parents.length === 0)).map((e) => [e.sha, e]));
  const missing = bounded.filter((sha) => !cached.has(sha));
  const batch = missing.slice(0, cfg.historyBatch);
  for (const sha of batch) cached.set(sha, await readEntry(git, repo, sha, cfg));
  return { head: repo.head, complete: !shallow && reachable.length <= cfg.maxHistory && batch.length === missing.length,
    shallow, entries: bounded.filter((sha) => cached.has(sha)).reverse().map((sha) => cached.get(sha)!),
    added: batch.length, reset: oldEntries.some((e) => !wanted.has(e.sha)) };
}
