/**
 * B1：隔离合并测试场。
 *
 * 覆盖评审列出的高风险场景（全部在临时目录的真实 git 仓库上跑）：
 *   1. 真实三方冲突 → 隔离 worktree 能取到 base/local/remote
 *   2. 预判重叠但实际干净 → 隔离合并判 clean 并产出待审补丁
 *   3. 已存在用户 stash → 拉取不得碰它
 *   4. staged + unstaged 并存 → 内容不丢，暂存边界变化必须被如实提示
 *   5. 编译/测试门禁（通过 / 失败 / 未配置 / 命令不存在）
 *
 * 运行：node --test dist/lab/lab.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Logger } from "../logger";
import { Git } from "../git";
import { mergeRepo } from "../merge";
import { applyRepo } from "../resolve/apply";
import { SwitchGuard, defaultSwitches } from "../switches";
import { runAllGates } from "../resolve/gates";
import { classifyConflict } from "../resolve/classify";
import { runIsolatedMerge } from "../resolve/isolation";
import { verifyBlocks, verifyRepo, parseVerifyConfig } from "../resolve/verify";
import type { FileResolution, RepoAnalysis } from "../types";
import {
  LAB_GIT,
  advanceRemote,
  commitIn,
  dirtyWrite,
  gitRun,
  makeLabRepo,
  readFile,
  seedUserStash,
  stagedFiles,
  stashList,
} from "./lab";

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix)).replace(/\\/g, "/");
}

function loggerFor(name: string): Logger {
  return new Logger(`${tmpDir("gitpull-lab-logs-")}/logs`, name);
}

function analysisOf(repo: { name: string; path: string; branch: string }, headSha: string, tracked: string[]): RepoAnalysis {
  return {
    repo: { name: repo.name, path: repo.path, branch: repo.branch, headSha },
    outcome: "would-update",
    remoteSha: headSha,
    ahead: 0,
    behind: 1,
    preflight: { repo: { name: repo.name, path: repo.path, branch: repo.branch, headSha }, ok: true, issues: [], stashCount: 0 },
    dirty: [],
    dirtyTrackedCount: 0,
    dirtyUntrackedCount: 0,
    remoteChanges: [],
    incomingCommits: [],
    collision: { tracked, untracked: [] },
    notes: [],
  };
}

test("【隔离】真实三方冲突能取到 base/local/remote", async () => {
  const lab = await makeLabRepo("conflict");
  await commitIn(lab.path, { "a.txt": "line1\nline2\nline3\n" }, "base");
  await gitRun(lab.path, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.peer, ["pull", "-q", "origin", lab.branch]);

  await advanceRemote(lab, { "a.txt": "line1\nREMOTE\nline3\n" }, "remote change");
  dirtyWrite(lab.path, "a.txt", "line1\nLOCAL\nline3\n");

  const r = await runIsolatedMerge({
    gitExe: LAB_GIT,
    repoPath: lab.path,
    repoName: "conflict",
    remoteRef: `origin/${lab.branch}`,
    runId: "r1",
    artifactRoot: tmpDir("gitpull-lab-artifacts-"),
  });

  assert.equal(r.ok, true, r.error);
  assert.equal(r.conflicts.length, 1, JSON.stringify(r.diagnostics));
  const c = r.conflicts[0];
  assert.ok(c);
  assert.equal(c.file, "a.txt");
  assert.match(c.base, /line1/);
  assert.match(c.local, /LOCAL/);
  assert.match(c.remote, /REMOTE/);
  assert.equal(c.source, "isolated-worktree");

  // 隔离合并结束后必须清掉临时 worktree，业务仓库不允许残留 worktree 记录
  const wt = await gitRun(lab.path, ["worktree", "list", "--porcelain"]);
  assert.equal(wt.stdout.split(/\r?\n/).filter((x) => x.startsWith("worktree ")).length, 1);

  // 本地未提交改动必须原样保留（隔离过程只读业务仓库）
  assert.match(readFile(lab.path, "a.txt"), /LOCAL/);
});

test("【隔离】预判重叠但实际干净：判 clean 并产出待审补丁", async () => {
  const lab = await makeLabRepo("clean");
  await commitIn(lab.path, { "a.txt": "a1\na2\n", "b.txt": "b1\n" }, "base");
  await gitRun(lab.path, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.peer, ["pull", "-q", "origin", lab.branch]);

  // 远端改 a.txt 的尾部，本地改 a.txt 的头部；同文件但不同区域 → git 可自动合并
  await advanceRemote(lab, { "a.txt": "a1\na2\nREMOTE_TAIL\n" }, "remote tail");
  dirtyWrite(lab.path, "a.txt", "LOCAL_HEAD\na1\na2\n");

  const artifactRoot = tmpDir("gitpull-lab-artifacts-");
  const r = await runIsolatedMerge({
    gitExe: LAB_GIT,
    repoPath: lab.path,
    repoName: "clean",
    remoteRef: `origin/${lab.branch}`,
    runId: "r2",
    artifactRoot,
  });

  assert.equal(r.ok, true, r.error);
  assert.equal(r.clean, true, JSON.stringify(r.diagnostics));
  assert.equal(r.conflicts.length, 0);
  assert.ok(r.mergedPatchFile, "干净合并应产出待人工审查的补丁");
  const patch = fs.readFileSync(r.mergedPatchFile as string, "utf8");
  assert.match(patch, /^\+REMOTE_TAIL$/m);
  // 补丁相对「本地快照」，所以只应新增远端内容，不得把本地改动当成新增
  assert.doesNotMatch(patch, /^\+.*LOCAL_HEAD/m);
  // 并验证该补丁能干净应用到业务仓库当前工作区（人工审查后可直接 git apply）
  const check = await gitRun(lab.path, ["apply", "--check", r.mergedPatchFile as string], [0, 1]);
  assert.equal(check.code, 0, check.stderr);
});

test("【安全】用户已有 stash 不得被 pop，且本地改动保留", async () => {
  const lab = await makeLabRepo("stash");
  await commitIn(lab.path, { "x.txt": "x1\n", "y.txt": "y1\n", "z.txt": "z1\n" }, "base");
  await gitRun(lab.path, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.peer, ["pull", "-q", "origin", lab.branch]);

  const stashSha = await seedUserStash(lab.path, "x.txt", "x1\nUSER_STASHED\n");
  assert.notEqual(stashSha, "");
  const before = await stashList(lab.path);
  assert.equal(before.length, 1);

  await advanceRemote(lab, { "z.txt": "z1\nREMOTE_Z\n" }, "remote z");
  dirtyWrite(lab.path, "y.txt", "y1\nLOCAL_Y\n");

  const headSha = (await gitRun(lab.path, ["rev-parse", "HEAD"])).stdout.trim();
  const result = await mergeRepo(
    new Git(LAB_GIT, 120_000),
    loggerFor("stash"),
    analysisOf({ name: "stash", path: lab.path, branch: lab.branch }, headSha, []),
    { backupRoot: tmpDir("gitpull-lab-backup-"), runId: "r3", timeoutMs: 120_000 },
  );

  assert.equal(result.attempt, "merged", JSON.stringify(result.notes));
  const after = await stashList(lab.path);
  assert.equal(after.length, 1, "原有 stash 必须原样存在");
  assert.equal(after[0]?.sha, stashSha, "原有 stash 内容不得被改动");
  // 本地未提交改动必须还在
  assert.match(readFile(lab.path, "y.txt"), /LOCAL_Y/);
  // 远端改动必须已合入
  assert.match(readFile(lab.path, "z.txt"), /REMOTE_Z/);
});

test("【安全】staged 与 unstaged 并存：内容不丢，暂存边界变化必须提示", async () => {
  const lab = await makeLabRepo("index");
  await commitIn(lab.path, { "s1.txt": "s1\n", "s2.txt": "s2\n", "r.txt": "r1\n" }, "base");
  await gitRun(lab.path, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.peer, ["pull", "-q", "origin", lab.branch]);

  await advanceRemote(lab, { "r.txt": "r1\nREMOTE_R\n" }, "remote r");

  dirtyWrite(lab.path, "s1.txt", "s1\nSTAGED_CHANGE\n");
  await gitRun(lab.path, ["add", "s1.txt"]);
  dirtyWrite(lab.path, "s2.txt", "s2\nUNSTAGED_CHANGE\n");
  assert.deepEqual(await stagedFiles(lab.path), ["s1.txt"]);

  const headSha = (await gitRun(lab.path, ["rev-parse", "HEAD"])).stdout.trim();
  const result = await mergeRepo(
    new Git(LAB_GIT, 120_000),
    loggerFor("index"),
    analysisOf({ name: "index", path: lab.path, branch: lab.branch }, headSha, []),
    { backupRoot: tmpDir("gitpull-lab-backup-"), runId: "r4", timeoutMs: 120_000 },
  );

  assert.equal(result.attempt, "merged", JSON.stringify(result.notes));
  assert.match(readFile(lab.path, "s1.txt"), /STAGED_CHANGE/);
  assert.match(readFile(lab.path, "s2.txt"), /UNSTAGED_CHANGE/);
  assert.match(readFile(lab.path, "r.txt"), /REMOTE_R/);

  // autostash 的 pop 默认不还原 index —— 若边界丢失，必须有明确提示（不能静默）
  const stagedNow = await stagedFiles(lab.path);
  if (!stagedNow.includes("s1.txt")) {
    assert.ok(
      result.notes.some((n) => n.includes("暂存边界发生变化")),
      `暂存边界丢失时必须提示，实际 notes=${JSON.stringify(result.notes)}`,
    );
  }
});

test("【门禁】编译/测试验证：通过 / 失败 / 未配置 / 命令不存在", async () => {
  const root = tmpDir("gitpull-lab-verify-");
  fs.mkdirSync(path.join(root, "pm"), { recursive: true });

  const pass = await verifyRepo(root, "pm", {
    enabled: true,
    timeoutMs: 60_000,
    commands: { pm: [["node", "-e", "process.exit(0)"]] },
    blockOnInconclusive: true,
  });
  assert.equal(pass.outcome, "pass");

  const fail = await verifyRepo(root, "pm", {
    enabled: true,
    timeoutMs: 60_000,
    commands: { pm: [["node", "-e", "process.exit(3)"]] },
    blockOnInconclusive: true,
  });
  assert.equal(fail.outcome, "fail");
  assert.equal(verifyBlocks(fail, { enabled: true, timeoutMs: 1, commands: {}, blockOnInconclusive: true }), true);

  const missing = await verifyRepo(root, "pm", {
    enabled: true,
    timeoutMs: 30_000,
    commands: { pm: [["definitely-not-a-real-cmd-gitpull"]] },
    blockOnInconclusive: true,
  });
  assert.equal(missing.outcome, "inconclusive");
  // 环境问题默认也阻断（宁可不动，也不猜）
  assert.equal(verifyBlocks(missing, { enabled: true, timeoutMs: 1, commands: {}, blockOnInconclusive: true }), true);
  assert.equal(verifyBlocks(missing, { enabled: true, timeoutMs: 1, commands: {}, blockOnInconclusive: false }), false);

  const notConfigured = await verifyRepo(root, "common", {
    enabled: true,
    timeoutMs: 30_000,
    commands: { pm: [["node", "-e", "0"]] },
    blockOnInconclusive: true,
  });
  assert.equal(notConfigured.outcome, "not-configured");

  // 配置解析：支持数组命令与字符串命令两种写法
  const cfg = parseVerifyConfig({
    enabled: true,
    timeoutMs: 1000,
    commands: { pm: [["mvn", "-q", "test"], "npm run typecheck"], common: "not-an-array" },
  });
  assert.equal(cfg.enabled, true);
  assert.deepEqual(cfg.commands["pm"], [["mvn", "-q", "test"], ["npm", "run", "typecheck"]]);
  assert.equal(cfg.commands["common"], undefined);
});

// ---------------------------------------------------------------- 落盘与回滚

/**
 * 造一个真实处于冲突状态的仓库（隔离测试场里，不在用户仓库上）。
 *
 * ★ 为什么用「两侧都已提交」的方式造冲突：
 *   实测确认 git 在本地未提交改动与远端重叠时会直接拒绝合并
 *   （error: Your local changes to the following files would be overwritten by merge），
 *   所以「本地未提交改动 + 真实 MERGE_HEAD」物理上无法同时存在（除非先 stash）。
 *   本测试验证落盘机制本身，因此用双方都已提交的真实冲突取得 MERGE_HEAD。
 *
 * 场景设计：双方在**同一位置**各插入一个不同的新方法 → git 必然冲突，
 * 而两个方法可以共存，因此存在一个「能通过全部门禁」的正确合并结果。
 */
const BASE_JAVA = `package demo;

public class DemoService {
    public String a() { return "A"; }
}
`;
const REMOTE_JAVA = `package demo;

public class DemoService {
    public String b() { return "B"; }

    public String a() { return "A"; }
}
`;
const LOCAL_JAVA = `package demo;

public class DemoService {
    public String c() { return "C"; }

    public String a() { return "A"; }
}
`;
const GOOD_MERGE = `package demo;

public class DemoService {
    public String b() { return "B"; }

    public String c() { return "C"; }

    public String a() { return "A"; }
}
`;

async function makeConflictedRepo(name: string): Promise<{ repo: string; head: string }> {
  const lab = await makeLabRepo(name);
  await commitIn(lab.path, { "src/DemoService.java": BASE_JAVA }, "base");
  await gitRun(lab.path, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.peer, ["pull", "-q", "origin", lab.branch]);

  await commitIn(lab.path, { "src/DemoService.java": LOCAL_JAVA }, "local adds methodC");
  await advanceRemote(lab, { "src/DemoService.java": REMOTE_JAVA }, "remote adds methodB");
  await gitRun(lab.peer, ["push", "-q", "origin", lab.branch]);
  await gitRun(lab.path, ["fetch", "-q", "origin"]);

  await gitRun(lab.path, ["merge", "--no-commit", "--no-ff", `origin/${lab.branch}`], [0, 1]);
  const head = (await gitRun(lab.path, ["rev-parse", "HEAD"])).stdout.trim();
  return { repo: lab.path, head };
}

function resolutionFor(file: string, merged: string): FileResolution {
  const sides = { file, base: BASE_JAVA, remote: REMOTE_JAVA, local: LOCAL_JAVA };
  const cls = classifyConflict({ ...sides, source: "index-stage" });
  const gates = runAllGates(cls, sides, merged, "high");
  return {
    repo: "demo",
    file,
    classification: cls,
    attempts: [
      {
        layer: 3,
        layerName: "第3层",
        produced: true,
        content: merged,
        confidence: "high",
        decision: "auto-merge",
        rationale: "test",
      },
    ],
    finalLayer: 3,
    finalContent: merged,
    finalDecision: "auto-merge",
    source: "index-stage",
    gates,
    applied: false,
    archiveDir: null,
  };
}

function applyGuard(): SwitchGuard {
  return new SwitchGuard({
    ...defaultSwitches(),
    master: true,
    resolve: {
      ...defaultSwitches().resolve,
      enabled: true,
      apply: { enabled: true, deterministic: true, ai: false, minConfidence: "high", writeSuggested: true },
    },
  });
}

test("【落盘】真实冲突状态下：写入 + git add，未合并归零，并留原文件备份", async () => {
  const c = await makeConflictedRepo("apply-ok");
  const file = "src/DemoService.java";
  const res = resolutionFor(file, GOOD_MERGE);
  assert.equal(res.gates?.pass, true, JSON.stringify(res.gates));

  const out = await applyRepo(path.basename(c.repo), new Git(LAB_GIT, 60_000), [res], {
    guard: applyGuard(),
    repoRoot: path.dirname(c.repo),
    runId: "lab-apply",
    backupRoot: tmpDir("gitpull-lab-applybk-"),
    logger: loggerFor("apply-ok"),
  });

  assert.equal(out.written, 1, JSON.stringify(out.outcomes));
  assert.equal(out.failed, 0);
  assert.equal(out.cleanAfterApply, true, "落盘后不应再有未合并文件");
  const after = readFile(c.repo, file);
  assert.match(after, /String b\(\)/);
  assert.match(after, /String c\(\)/);
  assert.doesNotMatch(after, /<<<<<<</);

  // 原文件必须留有备份，且备份目录按仓库隔离
  const bk = out.outcomes[0]?.backupPath ?? "";
  assert.ok(bk.includes("resolved-originals"), bk);
  assert.ok(fs.existsSync(bk), `备份文件不存在：${bk}`);
  // 备份内容应是落盘前的冲突版本
  assert.match(fs.readFileSync(bk, "utf8"), /<<<<<<</);

  // 不得在业务仓库旁生成 .suggested
  assert.equal(fs.existsSync(path.join(c.repo, `${file}.suggested`)), false);
});

test("【回滚】验证门禁不通过 → 已落盘文件必须被恢复", async () => {
  const c = await makeConflictedRepo("apply-rollback");
  const file = "src/DemoService.java";
  const before = readFile(c.repo, file);
  const res = resolutionFor(file, GOOD_MERGE);

  const out = await applyRepo(path.basename(c.repo), new Git(LAB_GIT, 60_000), [res], {
    guard: applyGuard(),
    repoRoot: path.dirname(c.repo),
    runId: "lab-rollback",
    backupRoot: tmpDir("gitpull-lab-rbbk-"),
    logger: loggerFor("apply-rollback"),
    verify: async () => ({ block: true, detail: "模拟编译失败", outcome: "fail" }),
  });

  assert.equal(out.written, 0, JSON.stringify(out.outcomes));
  assert.equal(out.failed, 1);
  assert.equal(out.verify?.rolledBack, true);
  assert.equal(readFile(c.repo, file), before, "回滚后内容必须与落盘前一致");
});

test("【安全】隔离结果与非 merge 状态一律不落盘，只出仓库外建议", async () => {
  const lab = await makeLabRepo("no-merge-state");
  await commitIn(lab.path, { "a.txt": "a\n" }, "base");
  const res = resolutionFor("a.txt", "a\nMERGED\n");
  // 换成隔离来源（业务仓库没有 MERGE_HEAD）
  const isolated: FileResolution = { ...res, source: "isolated-worktree" };

  const backupRoot = tmpDir("gitpull-lab-noms-");
  const out = await applyRepo(path.basename(lab.path), new Git(LAB_GIT, 60_000), [isolated], {
    guard: applyGuard(),
    repoRoot: path.dirname(lab.path),
    runId: "lab-noms",
    backupRoot,
    logger: loggerFor("no-merge-state"),
  });

  assert.equal(out.written, 0);
  assert.equal(out.suggested, 1, JSON.stringify(out.outcomes));
  assert.equal(readFile(lab.path, "a.txt"), "a\n", "业务仓库文件不得被修改");
  assert.ok((out.outcomes[0]?.reason ?? "").includes("没有真实 merge 状态"));
  // 建议文件必须在仓库之外
  assert.equal(fs.existsSync(path.join(lab.path, "a.txt.suggested")), false);
});
