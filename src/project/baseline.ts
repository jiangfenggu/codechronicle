import * as fs from "node:fs";
import * as path from "node:path";
import { Git } from "../git";
import { hash, safeJoin } from "./paths";
import { discoverProject, sourceInventory, sourcePolicy } from "./scan";
import type { ProjectConfig, ProjectIndex, BaselineReadControl } from "./types";
import { projectIdentity } from "./identity";

export class BaselineError extends Error {}

export function fingerprint(index: ProjectIndex): string {
  return hash(JSON.stringify({ root: index.root, projectId: index.projectId, sourcePolicy: index.sourcePolicy, inventory: index.inventory,
    repos: index.repositories.map((r) => [r.id, r.root, r.git, r.head]),
    files: index.files.map((f) => [f.id, f.hash, f.mode]), historyPolicy: index.historyPolicy,
    history: Object.entries(index.history).map(([repo, h]) => [repo, h.complete, h.shallow,
      h.entries.map((c) => [c.sha, c.parents, hash(c.diff), c.truncated])]) }));
}

export function curatedFingerprint(cfg: ProjectConfig): string {
  try { return hash(fs.readFileSync(path.join(cfg.output, "curated.md"))); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return hash(""); throw e; }
}

/**
 * 比较仓库集合、HEAD、文件清单和正文，包括未提交仓库与无 Git 目录间的变化。
 * @param index 待核对的原生索引。
 * @param cfg 固定源码/输出和扫描策略。
 * @param git 所有 Git 读取统一经过封装，不执行目标业务代码。
 * @param control 内部可选的有界 reader；只替换文件读取，不放宽任何基线条件。
 * @throws 任一集合或内容不一致时拒绝。普通调用不传 control 保留原行为。
 */
export async function assertLiveBaseline(index: ProjectIndex, cfg: ProjectConfig, git = new Git(cfg.gitExe, 120000), control?: BaselineReadControl): Promise<void> {
  if (index.projectId !== undefined && index.projectId !== projectIdentity(cfg)) throw new BaselineError("项目身份已变化，请核对原生身份记录并重新索引");
  if (!index.inventory || index.sourcePolicy !== sourcePolicy(cfg)) throw new BaselineError("扫描策略已变化或基线缺失，请重新索引");
  const repositories = await discoverProject(cfg.root, git);
  if (JSON.stringify(repositories) !== JSON.stringify(index.repositories)) throw new BaselineError("仓库集合或 HEAD 已变化，请重新索引");
  for (const repo of repositories) {
    if (JSON.stringify(await sourceInventory(repo, git, cfg)) !== JSON.stringify(index.inventory[repo.id])) {
      throw new BaselineError(`源码文件清单已变化: ${repo.id}，请重新索引`);
    }
  }
  for (const file of index.files) {
    const repo = repositories.find((r) => r.id === file.repo)!;
    try {
      const target = safeJoin(repo.root, file.path);
      const bytes = control ? control.readFile(repo.root, file.path, cfg.maxFileBytes) : fs.readFileSync(target);
      if (hash(bytes) === file.hash &&
        (file.mode === undefined || (fs.statSync(target).mode & 0o777) === file.mode)) continue;
    } catch { /* Missing/unreadable/symlink sources invalidate the baseline too. */ }
    throw new BaselineError(`源码已变化: ${file.id}，请重新索引`);
  }
}

/** 同时核对磁盘保存索引和实时来源；只读执行器可提供计量 reader，调用方负责响应前再次核对。 */
export async function assertIndexedBaseline(index: ProjectIndex, cfg: ProjectConfig, control?: BaselineReadControl): Promise<void> {
  try {
    const bytes = control ? control.readFile(cfg.output, "index.json", Math.min(cfg.maxIndexBytes,64000000)) : fs.readFileSync(path.join(cfg.output, "index.json"));
    const saved = JSON.parse(bytes.toString("utf8")) as ProjectIndex;
    if (fingerprint(saved) !== fingerprint(index)) throw new Error("mismatch");
  } catch { throw new BaselineError("当前索引已变化或损坏，请重新索引后重试"); }
  await assertLiveBaseline(index, cfg, undefined, control);
}
