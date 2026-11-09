import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Git } from "../git";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { selectChanges } from "./changes";
import { auditProject } from "./audit";
import { projectMain } from "./cli";
import { run } from "../exec";

const git = new Git("git", 30000);
async function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "changes-knowledge-"));
  const root = path.join(base, "source"); fs.mkdirSync(root);
  await git.raw(root, ["-c", "init.templateDir=", "init", "--quiet"]);
  await git.raw(root, ["config", "user.name", "Change Test"]); await git.raw(root, ["config", "user.email", "test@example.invalid"]);
  await git.raw(root, ["config", "core.autocrlf", "false"]);
  await git.raw(root, ["config", "core.hooksPath", path.join(root, ".git", "no-hooks")]);
  const write = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  const commit = async () => {
    await git.raw(root, ["add", "--all", "--", "."]);
    await git.raw(root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "Synthetic change"]);
    return (await git.raw(root, ["rev-parse", "HEAD"])).trim();
  };
  const cfg = parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 14000 });
  return { base, root, cfg, write, commit, cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("changes-knowledge-"));
    fs.rmSync(base, { recursive: true, force: true });
  } };
}

test("基准到工作区选择已提交、暂存、未暂存、未跟踪变化，保持索引与源状态", async () => {
  const f = await fixture();
  try {
    for (const name of ["committed.js", "staged.js", "wip.js", "unchanged.js", "deleted.js", "old.js"]) f.write(name, "export const value = 1;\n");
    const base = await f.commit();
    f.write("committed.js", "export const value = 2;\n"); await f.commit();
    f.write("staged.js", "export const value = 3;\n"); await git.raw(f.root, ["add", "--", "staged.js"]);
    f.write("wip.js", "export const value = 4;\n"); f.write("new.js", "export const value = 5;\n");
    fs.unlinkSync(path.join(f.root, "deleted.js")); fs.renameSync(path.join(f.root, "old.js"), path.join(f.root, "renamed.js"));
    f.write(".env", "SYNTHETIC_PRIVATE_VALUE=excluded\n");
    const before = await git.raw(f.root, ["status", "--porcelain", "-z"]);
    const index = await buildProjectIndex(f.cfg); const selection = await selectChanges(index, f.cfg, "root", base);
    assert.equal(selection.base, base); assert.equal(selection.mode, "base-to-worktree"); assert.equal(selection.excludedPaths, 1);
    assert.deepEqual(selection.files.filter((s) => s.indexed).map((s) => s.file).sort(),
      ["root/committed.js", "root/new.js", "root/renamed.js", "root/staged.js", "root/wip.js"]);
    assert.equal(selection.files.find((s) => s.file === "root/deleted.js")!.reason, "deleted-current-source-unavailable");
    assert.ok(selection.files.some((s) => s.file === "root/old.js" && s.status === "D"));
    assert.ok(!JSON.stringify(selection).includes("SYNTHETIC_PRIVATE_VALUE"));
    assert.equal(await git.raw(f.root, ["status", "--porcelain", "-z"]), before);
  } finally { f.cleanup(); }
});

test("变化附近的长文件后部优先读取，特殊路径使用字面量，不混入旧版原文", async () => {
  const f = await fixture();
  try {
    const lines = Array.from({ length: 700 }, (_, i) => `// row ${i}`); lines[650] = "export const amount = 1; // old-removed-example";
    f.write("a[1].js", lines.join("\n")); f.write("a1.js", "const excludedNeighbor = 1;\n");
    const base = await f.commit(); lines[650] = "export const amount = 2;"; f.write("a[1].js", lines.join("\n"));
    f.cfg.maxReadFiles = 1; const index = await buildProjectIndex(f.cfg);
    const selection = await selectChanges(index, f.cfg, "root/a[1].js", base);
    assert.equal(selection.files.length, 1); assert.ok(selection.focusReads.some((r) => r.startLine! <= 651 && r.endLine! >= 651));
    let calls = 0;
    const result = await auditProject(index, f.cfg, "root/a[1].js", "generic review", async (prompt) => {
      assert.ok(prompt.includes("export const amount = 2;"));
      // History may contain old evidence independently, but changes.json never embeds old diff text.
      return JSON.stringify(++calls === 1 ? { readFiles: [] } : { summary: "Bounded review", findings: [], questions: [] });
    }, { base });
    const report = JSON.parse(fs.readFileSync(path.join(result.directory, "audit.json"), "utf8"));
    assert.deepEqual(report.coverage.files.map((s: { file: string }) => s.file), ["root/a[1].js"]);
    assert.ok(report.prioritizedRangeCoverage.some((r: { fullyRead: boolean }) => r.fullyRead));
    const changeText = fs.readFileSync(path.join(result.directory, "changes.json"), "utf8");
    assert.ok(!changeText.includes("old-removed-example")); assert.ok(!changeText.includes("excludedNeighbor"));
  } finally { f.cleanup(); }
});

test("仅删除、二进制或无变化保存未审查状态，不调用模型也不伪装通过", async () => {
  const f = await fixture();
  try {
    f.write("main.js", "export const value = 1;\n"); const base = await f.commit();
    let index = await buildProjectIndex(f.cfg);
    const never = async () => { throw new Error("Model should not run"); };
    const empty = await auditProject(index, f.cfg, "root", "review", never, { base });
    assert.equal(empty.status, "not-reviewed");
    const cli = await run(process.execPath, [path.join(__dirname, "cli.js"), "audit", "--root", f.root, "--output", f.cfg.output,
      "--scope", "root", "--base", base], { timeoutMs: 15000 });
    assert.equal(cli.code, 1); assert.equal(JSON.parse(cli.stdout).status, "not-reviewed");
    fs.unlinkSync(path.join(f.root, "main.js")); fs.writeFileSync(path.join(f.root, "image.bin"), Buffer.from([0, 1, 2]));
    index = await buildProjectIndex(f.cfg);
    const deletion = await auditProject(index, f.cfg, "root", "review", never, { base });
    assert.equal(deletion.status, "not-reviewed");
    const report = JSON.parse(fs.readFileSync(path.join(deletion.directory, "audit.json"), "utf8"));
    assert.equal(report.changes.files.length, 2); assert.equal(report.coverage.scopeFiles, 0);
    assert.equal(report.coverage.wholeProjectCertified, false);
  } finally { f.cleanup(); }
});

test("无效或选项形式base、错误仓库、非Git拒绝，不隐式回退到全库审查", async () => {
  const f = await fixture();
  try {
    f.write("main.js", "const x = 1;\n"); await f.commit(); const index = await buildProjectIndex(f.cfg);
    for (const base of ["", "--help", "HEAD --all", "missing-ref"])
      await assert.rejects(() => selectChanges(index, f.cfg, "root", base), /base|基准/);
    await assert.rejects(() => selectChanges(index, f.cfg, "missing", "HEAD"), /Git仓库/);
    await assert.rejects(() => selectChanges({ ...index, repositories: index.repositories.map((r) => ({ ...r, git: false })) }, f.cfg, "root", "HEAD"), /Git仓库/);
    await assert.rejects(() => projectMain(["index", "--base", "HEAD"]), /base/);
  } finally { f.cleanup(); }
});

test("删除范围在审查中再变化时拒绝发布", async () => {
  const f = await fixture();
  try {
    f.write("main.js", "const x = 1;\n"); f.write("old.js", "const old = 1;\n"); const base = await f.commit();
    f.write("main.js", "const x = 2;\n"); fs.unlinkSync(path.join(f.root, "old.js"));
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    await assert.rejects(() => auditProject(index, f.cfg, "root", "review", async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      // Both sides still lack this path in the source inventory. The diff selection must notice it.
      f.write("old.js", "const old = 1;\n");
      return JSON.stringify({ summary: "review", findings: [], questions: [] });
    }, { base }), /清单已变化|变更范围/);
    const directories = fs.readdirSync(path.join(f.cfg.output, "audits"));
    assert.ok(!fs.existsSync(path.join(f.cfg.output, "audits", directories[0]!, "audit.json")));
  } finally { f.cleanup(); }
});

test("基准分支名在模型调用期间移动仍绑定已经解析的SHA", async () => {
  const f = await fixture();
  try {
    f.write("main.js", "const x = 1;\n"); const base = await f.commit();
    await git.raw(f.root, ["update-ref", "refs/heads/review-base", base]);
    f.write("main.js", "const x = 2;\n"); const latest = await f.commit();
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    const result = await auditProject(index, f.cfg, "root", "review", async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      await git.raw(f.root, ["update-ref", "refs/heads/review-base", latest]);
      return JSON.stringify({ summary: "Bounded review", findings: [], questions: [] });
    }, { base: "review-base" });
    const changes = JSON.parse(fs.readFileSync(path.join(result.directory, "changes.json"), "utf8"));
    assert.equal(changes.base, base); assert.equal(changes.files.length, 1);
  } finally { f.cleanup(); }
});

test("未解决的合并冲突不能进入变更审查", async () => {
  const f = await fixture();
  try {
    f.write("main.js", "const x = 1;\n"); const base = await f.commit();
    await git.raw(f.root, ["checkout", "--quiet", "-b", "side"]);
    f.write("main.js", "const x = 2;\n"); await f.commit();
    await git.raw(f.root, ["checkout", "--quiet", "-b", "other", base]);
    f.write("main.js", "const x = 3;\n"); await f.commit();
    await assert.rejects(() => git.raw(f.root, ["-c", "commit.gpgsign=false", "merge", "--no-edit", "side"]));
    const index = await buildProjectIndex(f.cfg);
    await assert.rejects(() => selectChanges(index, f.cfg, "root", base), /未解决.*冲突/);
  } finally { f.cleanup(); }
});
