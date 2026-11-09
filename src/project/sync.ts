import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Git } from "../git";
import { run } from "../exec";
import { discoverProject } from "./scan";
import { atomicWrite, realLocation, withProjectLock, validateOutput } from "./paths";
import { buildProjectIndexLocked } from "./index";
import { assertIndexedBaseline, fingerprint } from "./baseline";
import { sourceChunks } from "./chunks";
import { searchVectors } from "./vector-store";
import type { ProjectConfig, Repository } from "./types";
import { acquireLock } from "./lock";

export interface RepoSyncResult {
  repo: string;
  status: "updated" | "unchanged" | "blocked" | "failed";
  reason: string;
  before?: string;
  after?: string;
}
export interface SyncReport {
  version: 1;
  id: string;
  startedAt: string;
  finishedAt: string;
  status: "running" | "complete" | "partial" | "failed";
  repositories: RepoSyncResult[];
  notSelected: string[];
  index: { status: "skipped" | "complete" | "failed"; basis?: string; files?: number; omissions?: number; historyIncomplete?: string[] };
  vectors: { status: "disabled" | "skipped" | "complete" | "failed"; indexedChunks?: number };
  failure?: string;
}

function gitEnvironment(cfg: ProjectConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", SSH_ASKPASS_REQUIRE: "never" };
  if (cfg.sync!.proxyEnv) {
    const value = process.env[cfg.sync!.proxyEnv!];
    if (!value?.trim()) throw new Error("sync代理环境变量未设置或为空");
    let proxy: URL;
    try { proxy = new URL(value); } catch { throw new Error("sync代理环境变量格式无效"); }
    if (!["http:", "https:"].includes(proxy.protocol) || proxy.search || proxy.hash || proxy.pathname !== "/") throw new Error("sync代理必须为HTTP/HTTPS代理URL");
    const count = Number(process.env.GIT_CONFIG_COUNT ?? "0");
    if (!Number.isInteger(count) || count < 0 || count > 100) throw new Error("Git环境配置数量无效");
    env.GIT_CONFIG_COUNT = String(count + 1); env[`GIT_CONFIG_KEY_${count}`] = "http.proxy"; env[`GIT_CONFIG_VALUE_${count}`] = proxy.href;
  }
  return env;
}

/** All failure reasons are application codes, never raw Git output or remote URLs. */
async function syncRepository(repo: Repository, cfg: ProjectConfig, hooks: string, env: NodeJS.ProcessEnv): Promise<RepoSyncResult> {
  const result: RepoSyncResult = { repo: repo.id, status: "blocked", reason: "not-a-git-repository" };
  if (!repo.git) return result;
  let release: (() => void) | undefined; let phase = "preflight-failed";
  const command = async (args: string[], accept = [0]) => {
    const value = await run(cfg.gitExe, ["-c", `core.hooksPath=${hooks}`, "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false",
      "-c", "protocol.ext.allow=never", "-C", repo.root, ...args], { timeoutMs: cfg.sync!.timeoutMs, env });
    if (!accept.includes(value.code)) throw new Error("git-command-failed");
    return value;
  };
  const raw = async (args: string[]) => (await command(args)).stdout.trim();
  const blocked = (reason: string): RepoSyncResult => ({ ...result, status: "blocked", reason });
  try {
    if (realLocation(await raw(["rev-parse", "--show-toplevel"])) !== realLocation(repo.root)) return blocked("repository-root-mismatch");
    const common = path.resolve(repo.root, await raw(["rev-parse", "--git-common-dir"]));
    try { release = acquireLock(path.join(common, "codechronicle-sync.lock")); } catch { return blocked("repository-busy"); }
    const gitDir = path.resolve(repo.root, await raw(["rev-parse", "--absolute-git-dir"]));
    const busy = () => ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer", "index.lock"]
      .some((name) => fs.existsSync(path.join(gitDir, name)));
    if (busy()) return blocked("git-operation-in-progress");
    const status = () => raw(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"]);
    if (await status()) return blocked("dirty-worktree");
    const branchResult = await command(["symbolic-ref", "--quiet", "HEAD"], [0, 1]);
    if (branchResult.code !== 0) return blocked("detached-head");
    const branch = branchResult.stdout.trim();
    if (!repo.head) return blocked("unborn-head");
    if (await raw(["rev-parse", "--is-shallow-repository"]) === "true") return blocked("shallow-history");
    result.before = await raw(["rev-parse", "--verify", "HEAD^{commit}"]); result.after = result.before;
    const tracking = await raw(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", branch]);
    const [remote, remoteRef, upstream] = tracking.split("\0");
    if (!remote || !remoteRef || !upstream) return blocked("missing-upstream");
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,100}$/.test(remote) || !remoteRef.startsWith("refs/heads/") ||
      !upstream.startsWith(`refs/remotes/${remote}/`)) return blocked("unsupported-upstream");
    await command(["check-ref-format", remoteRef]); await command(["check-ref-format", upstream]);
    phase = "fetch-failed";
    await command(["fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", remote, `+${remoteRef}:${upstream}`]);
    const target = await raw(["rev-parse", "--verify", "--end-of-options", `${upstream}^{commit}`]);
    if (!/^[a-f0-9]{40,64}$/.test(target)) throw new Error("bad-target");
    phase = "recheck-failed";
    if (busy() || await status() || await raw(["rev-parse", "HEAD"]) !== result.before ||
      await raw(["symbolic-ref", "HEAD"]) !== branch ||
      await raw(["for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", branch]) !== tracking) return blocked("source-changed-during-fetch");
    if (target === result.before) return { ...result, status: "unchanged", reason: "already-current" };
    const ancestor = await command(["merge-base", "--is-ancestor", result.before, target], [0, 1]);
    if (ancestor.code !== 0) {
      const ahead = await command(["merge-base", "--is-ancestor", target, result.before], [0, 1]);
      return blocked(ahead.code === 0 ? "local-ahead" : "diverged-history");
    }
    phase = "fast-forward-failed";
    await command(["-c", "merge.autoStash=false", "merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", "--no-stat", target]);
    result.after = await raw(["rev-parse", "HEAD"]);
    if (result.after !== target || await status()) return { ...result, status: "failed", reason: "post-update-changed" };
    return { ...result, status: "updated", reason: "fast-forward" };
  } catch { return { ...result, status: "failed", reason: phase }; }
  finally { release?.(); }
}

/** Explicitly opt-in write workflow; all ordinary knowledge commands stay read-only. */
export async function syncProject(cfg: ProjectConfig): Promise<{ report: SyncReport; directory: string }> {
  if (!cfg.sync?.enabled) throw new Error("sync需要显式设置sync.enabled=true和仓库白名单；建议使用独立知识采集克隆");
  if (cfg.sync.refreshVectors && !cfg.rag?.embedding) throw new Error("sync.refreshVectors需要rag.embedding配置");
  validateOutput(cfg.root, cfg.output);
  const env = gitEnvironment(cfg);
  return withProjectLock(cfg.output, async () => {
    const id = randomUUID(); const directory = path.join(cfg.output, "sync", id); fs.mkdirSync(directory, { recursive: true });
    const hooks = fs.mkdtempSync(path.join(directory, "disabled-hooks-"));
    const report: SyncReport = { version: 1, id, startedAt: new Date().toISOString(), finishedAt: "", status: "running", repositories: [], notSelected: [],
      index: { status: "skipped" }, vectors: { status: cfg.sync!.refreshVectors ? "skipped" : "disabled" } };
    const save = () => atomicWrite(path.join(directory, "report.json"), JSON.stringify(report, null, 2));
    save();
    atomicWrite(path.join(cfg.output, "latest-sync.json"), JSON.stringify({ version: 1, id, status: "running", finishedAt: "" }));
    try {
      const repositories = await discoverProject(cfg.root, new Git(cfg.gitExe, cfg.sync!.timeoutMs));
      if (cfg.sync!.repositories.some((id) => !repositories.some((r) => r.id === id))) throw new Error("unknown-repository");
      report.notSelected = repositories.filter((r) => !cfg.sync!.repositories.includes(r.id)).map((r) => r.id);
      for (const id of cfg.sync!.repositories) {
        report.repositories.push(await syncRepository(repositories.find((r) => r.id === id)!, cfg, hooks, env)); save();
      }
      if (report.repositories.some((r) => ["blocked", "failed"].includes(r.status))) report.status = "partial";
      else {
        report.index.status = "failed";
        const index = await buildProjectIndexLocked(cfg, { commitTriggers: true });
        report.index = { status: "complete", basis: fingerprint(index), files: index.files.length, omissions: index.omissions.length,
          historyIncomplete: Object.entries(index.history).filter(([, value]) => !value.complete).map(([id]) => id) }; save();
        if (cfg.sync!.refreshVectors) {
          report.vectors.status = "failed";
          const vectors = await searchVectors(cfg, sourceChunks(index).chunks, "Project code index", 1);
          await assertIndexedBaseline(index, cfg);
          report.vectors = { status: "complete", indexedChunks: vectors.stats.indexedChunks };
        }
        report.status = "complete";
      }
    } catch {
      report.status = "failed"; report.failure = report.index.status === "failed" ? "index-failed" : report.vectors.status === "failed" ? "vector-sync-failed" : "repository-discovery-failed";
    } finally { fs.rmdirSync(hooks); }
    report.finishedAt = new Date().toISOString(); save();
    const reference = JSON.stringify({ version: 1, id, status: report.status, finishedAt: report.finishedAt }, null, 2);
    atomicWrite(path.join(cfg.output, "latest-sync.json"), reference);
    if (report.status === "complete") atomicWrite(path.join(cfg.output, "latest-successful-sync.json"), reference);
    return { report, directory };
  });
}

export function syncStatus(cfg: ProjectConfig): { latest: SyncReport | null; lastSuccessful: { id: string; finishedAt: string } | null; lockPresent: boolean } {
  const read = (file: string) => {
    try {
      const ref = JSON.parse(fs.readFileSync(path.join(cfg.output, file), "utf8"));
      if (!/^[a-f0-9-]{36}$/.test(ref.id) || typeof ref.finishedAt !== "string") throw new Error("invalid");
      return ref as { id: string; finishedAt: string };
    } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw new Error("同步状态损坏，请检查本地运行记录"); }
  };
  const latest = read("latest-sync.json"); let report: SyncReport | null = null;
  if (latest) {
    try {
      report = JSON.parse(fs.readFileSync(path.join(cfg.output, "sync", latest.id, "report.json"), "utf8")) as SyncReport;
      if (report.id !== latest.id || report.version !== 1 || !["running", "complete", "partial", "failed"].includes(report.status)) throw new Error("invalid");
    } catch { throw new Error("同步报告损坏，请检查本地运行记录"); }
  }
  return { latest: report, lastSuccessful: read("latest-successful-sync.json"), lockPresent: fs.existsSync(path.join(cfg.output, ".project.lock")) };
}
