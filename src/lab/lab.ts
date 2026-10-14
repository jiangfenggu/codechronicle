/**
 * 隔离合并测试场（B1）。
 *
 * ★ 设计原则（来自评审结论）：
 *   绝不在 35 个真实仓库上做破坏性试验。
 *   测试场用真实 git 在系统临时目录里造仓库，覆盖「丢代码」的各类边界。
 *
 * 本文件只提供造场景的工具函数，具体场景在 lab.test.ts 里断言。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";

/** 测试场使用的 git：优先环境变量，便于在 WSL / Windows 之间切换 */
export const LAB_GIT = process.env["GITPULL_LAB_GIT"] ?? "git";

export interface LabRepo {
  /** 工作仓库路径（正斜杠） */
  path: string;
  /** 裸仓库（充当 origin） */
  origin: string;
  /** 用于制造"远端提交"的第二个克隆 */
  peer: string;
  branch: string;
}

export async function gitRun(
  cwd: string,
  args: string[],
  accept: number[] = [0],
): Promise<{ code: number; stdout: string; stderr: string }> {
  const r = await run(LAB_GIT, args, { timeoutMs: 120_000, cwd });
  if (!accept.includes(r.code)) {
    throw new Error(`git ${args.join(" ")} 失败(${r.code})：${r.stderr.trim().slice(0, 300)}`);
  }
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

function write(dir: string, rel: string, content: string): void {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

export function labRoot(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-lab-"));
  return root.replace(/\\/g, "/");
}

/** 造一个「裸仓 + 工作仓 + 同伴仓」三件套 */
export async function makeLabRepo(name: string, branch = "master"): Promise<LabRepo> {
  const root = labRoot();
  const origin = `${root}/${name}.git`;
  const seed = `${root}/${name}-seed`;
  const work = `${root}/${name}-work`;
  const peer = `${root}/${name}-peer`;

  // 先建裸仓，再用种子仓推一个初始提交；
  // 否则空裸仓没有分支，clone -b 会直接失败。
  await gitRun(root, ["init", "--bare", "-b", branch, origin]);
  await gitRun(root, ["init", "-b", branch, seed]);
  await gitRun(seed, ["config", "user.name", "seed"]);
  await gitRun(seed, ["config", "user.email", "seed@local"]);
  write(seed, "README.md", "seed\n");
  await gitRun(seed, ["add", "-A"]);
  await gitRun(seed, ["commit", "-q", "-m", "init"]);
  await gitRun(seed, ["remote", "add", "origin", origin]);
  await gitRun(seed, ["push", "-q", "origin", branch]);

  await gitRun(root, ["clone", "-q", "-b", branch, origin, work]);
  await gitRun(work, ["config", "user.name", "lab"]);
  await gitRun(work, ["config", "user.email", "lab@local"]);

  await gitRun(root, ["clone", "-q", "-b", branch, origin, peer]);
  await gitRun(peer, ["config", "user.name", "peer"]);
  await gitRun(peer, ["config", "user.email", "peer@local"]);

  return { path: work.replace(/\\/g, "/"), origin, peer, branch };
}

/** 在工作仓写文件并提交（本地历史） */
export async function commitIn(repo: string, files: Record<string, string>, message: string): Promise<void> {
  for (const [rel, content] of Object.entries(files)) write(repo, rel, content);
  await gitRun(repo, ["add", "-A"]);
  await gitRun(repo, ["commit", "-q", "-m", message]);
}

/** 在同伴仓提交并推送（制造远端前进），随后在工作仓 fetch */
export async function advanceRemote(
  lab: LabRepo,
  files: Record<string, string>,
  message: string,
): Promise<void> {
  for (const [rel, content] of Object.entries(files)) write(lab.peer, rel, content);
  await gitRun(lab.peer, ["add", "-A"]);
  await gitRun(lab.peer, ["commit", "-q", "-m", message]);
  await gitRun(lab.peer, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.path, ["fetch", "-q", "origin"]);
}

/** 写工作区文件（不提交，制造本地未提交改动） */
export function dirtyWrite(repo: string, rel: string, content: string): void {
  write(repo, rel, content);
}

export function readFile(repo: string, rel: string): string {
  return fs.readFileSync(path.join(repo, rel), "utf8");
}

export async function stashList(repo: string): Promise<{ ref: string; sha: string }[]> {
  const r = await gitRun(repo, ["stash", "list", "--format=%gd%x09%H"]);
  return r.stdout
    .split(/\r?\n/)
    .filter((x) => x.trim() !== "")
    .map((line) => {
      const [ref = "", sha = ""] = line.split("\t");
      return { ref, sha };
    });
}

export async function stagedFiles(repo: string): Promise<string[]> {
  const r = await gitRun(repo, ["diff", "--cached", "--name-only"]);
  return r.stdout.split(/\r?\n/).filter((x) => x !== "").sort();
}

/** 造一条"用户原有 stash"（模拟真实场景里的历史残留） */
export async function seedUserStash(repo: string, rel: string, content: string): Promise<string> {
  write(repo, rel, content);
  await gitRun(repo, ["stash", "push", "-q", "-m", "user-existing-stash"]);
  const list = await stashList(repo);
  return list[0]?.sha ?? "";
}
