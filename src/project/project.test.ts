import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";
import { Git } from "../git";
import { run, ExecError, spawnTarget } from "../exec";
import { extractCommits } from "../kb/extract";
import { Logger } from "../logger";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { hash, isWithin, relativePath } from "./paths";
import { materializeEdits, type CodeEdit } from "./edits";
import { developProject } from "./review";
import { answerProject, explainProject, jsonObject } from "./model";
import { rankFiles } from "./retrieve";
import type { Model } from "./types";

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "project-knowledge-"));
  const root = path.join(base, "source");
  fs.mkdirSync(root);
  const cfg = parseProjectConfig({ root, output: path.join(base, "out"), historyBatch: 2, maxHistory: 50 });
  const write = (rel: string, text: string | Buffer) => {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text);
  };
  const cleanup = () => {
    assert.ok(isWithin(os.tmpdir(), base) && path.basename(base).startsWith("project-knowledge-"));
    fs.rmSync(base, { recursive: true, force: true });
  };
  return { base, root, cfg, write, cleanup };
}

const git = new Git("git", 30000);
async function init(root: string) {
  await git.raw(root, ["-c", "init.templateDir=", "init", "--quiet"]);
  await git.raw(root, ["config", "user.email", "test@example.invalid"]);
  await git.raw(root, ["config", "user.name", "Knowledge Test"]);
  await git.raw(root, ["config", "core.autocrlf", "false"]);
  await git.raw(root, ["config", "core.hooksPath", path.join(root, ".git", "no-hooks")]);
}
async function commit(root: string, message: string): Promise<string> {
  await git.raw(root, ["add", "--all", "--", "."]);
  await git.raw(root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", message]);
  return (await git.raw(root, ["rev-parse", "HEAD"])).trim();
}

test("无历史、多语言和未知扩展建立基线；排除敏感/二进制；删除与内容缓存生效", async () => {
  const f = fixture();
  try {
    f.write("src/合同.ts", "export function contractFilter() { return true; }\n");
    f.write("backend/api.py", "def contract_filter():\n    return True\n");
    f.write("native/main.rs", "fn main() {}\n");
    f.write("custom/program.xyz", "custom language source\n");
    f.write(".env", "TOKEN=do-not-index");
    f.write("node_modules/x.js", "excluded");
    f.write("assets/a.bin", Buffer.from([0, 1, 2]));
    let index = await buildProjectIndex(f.cfg);
    assert.equal(index.files.length, 4);
    assert.ok(index.files.some((s) => s.language === "Python"));
    assert.ok(index.files.some((s) => s.language === "Rust"));
    assert.equal(index.history.root!.entries.length, 0);
    assert.ok(!JSON.stringify(index).includes("do-not-index"));
    assert.ok(fs.readFileSync(path.join(f.cfg.output, "knowledge.md"), "utf8").includes("没有可用历史证据"));
    index = await buildProjectIndex(f.cfg);
    assert.equal(index.reusedFiles, 4);
    fs.unlinkSync(path.join(f.root, "native/main.rs"));
    f.write("backend/api.py", "def new_endpoint():\n    return False\n");
    index = await buildProjectIndex(f.cfg);
    assert.equal(index.files.length, 3); assert.equal(index.reusedFiles, 2);
    assert.ok(index.files.find((s) => s.path === "backend/api.py")?.symbols.some((s) => s.name === "new_endpoint"));
    assert.ok(rankFiles(index, "contract filter")[0]?.id.includes("合同"));
  } finally { f.cleanup(); }
});

test("Git 历史分批回填、增量、不重复，重命名与作者正文作为证据；源状态不变", async () => {
  const f = fixture();
  try {
    await init(f.root);
    f.write("中文 file.ts", "export const count = 1;\n");
    const first = await commit(f.root, "搭建项目\n\n因为需要合同统计");
    f.write("中文 file.ts", "export const count = 2;\n"); await commit(f.root, "增加统计");
    fs.renameSync(path.join(f.root, "中文 file.ts"), path.join(f.root, "新名字.ts"));
    await commit(f.root, "重命名入口");
    const before = await git.raw(f.root, ["status", "--porcelain=v1", "-z"]);
    let index = await buildProjectIndex(f.cfg);
    assert.equal(index.history.root!.entries.length, 2); assert.equal(index.history.root!.complete, false);
    index = await buildProjectIndex(f.cfg);
    assert.equal(index.history.root!.entries.length, 3); assert.equal(index.history.root!.complete, true);
    assert.equal(index.history.root!.entries[0]!.sha, first);
    assert.ok(index.history.root!.entries[0]!.body.includes("因为"));
    assert.ok(index.history.root!.entries.some((e) => e.files.some((x) => x.previousPath === "中文 file.ts")));
    index = await buildProjectIndex(f.cfg);
    assert.equal(index.history.root!.added, 0);
    f.write("新名字.ts", "export const count = 3;\n"); await commit(f.root, "更新实现");
    index = await buildProjectIndex(f.cfg);
    assert.equal(index.history.root!.added, 1); assert.equal(index.history.root!.entries.length, 4);
    assert.equal(await git.raw(f.root, ["status", "--porcelain=v1", "-z"]), before);
  } finally { f.cleanup(); }
});

test("同一输出遇历史改写剔除不可达记录；浅克隆不声称完整", async () => {
  const f = fixture();
  try {
    await init(f.root); f.write("a.js", "const a = 1;\n"); await commit(f.root, "first");
    f.write("a.js", "const a = 2;\n"); const old = await commit(f.root, "old description");
    await buildProjectIndex(f.cfg);
    await git.raw(f.root, ["-c", "commit.gpgsign=false", "commit", "--amend", "--quiet", "-m", "new description"]);
    const index = await buildProjectIndex(f.cfg);
    assert.equal(index.history.root!.reset, true);
    assert.ok(!index.history.root!.entries.some((e) => e.sha === old));
    const clone = path.join(f.base, "shallow");
    await git.raw(f.base, ["clone", "--quiet", "--depth=1", `file:///${f.root.replace(/\\/g, "/")}`, clone]);
    const shallow = await buildProjectIndex(parseProjectConfig({ root: clone, output: path.join(f.base, "shallow-out") }));
    assert.equal(shallow.history.root!.shallow, true); assert.equal(shallow.history.root!.complete, false);
  } finally { f.cleanup(); }
});

test("多仓库相同文件名及 SHA 互不覆盖，支持尚无提交的 Git 仓库", async () => {
  const f = fixture();
  try {
    for (const name of ["frontend", "backend"]) {
      const dir = path.join(f.root, name); fs.mkdirSync(dir); await init(dir);
      f.write(`${name}/main.ts`, `export const project = '${name}';\n`);
    }
    await commit(path.join(f.root, "frontend"), "initial");
    const index = await buildProjectIndex(f.cfg);
    assert.deepEqual(index.repositories.map((r) => r.id), ["backend", "frontend"]);
    assert.equal(index.history.backend!.entries.length, 0);
    assert.equal(index.history.frontend!.entries.length, 1);
    assert.equal(index.files.length, 2);
  } finally { f.cleanup(); }
});

test("路径穿越、Windows 特殊路径和源码内输出被拒绝", () => {
  const f = fixture();
  try {
    for (const rel of ["../outside", "/tmp/x", "root/.git/config", "root/a:stream", "root/NUL.txt", "root/a./b", "root\\x", "root//x"]) {
      assert.throws(() => relativePath(rel), /不安全/);
    }
    assert.throws(() => parseProjectConfig({ root: f.root, output: path.join(f.root, "kb") }), /分离/);
    assert.throws(() => parseProjectConfig({ root: f.root, output: f.base }), /分离/);
  } finally { f.cleanup(); }
});

test("超大文件和 UTF-8 无法解析的文件明确报告，Git 忽略文件不进入上下文", async () => {
  const f = fixture();
  try {
    await init(f.root);
    f.write(".gitignore", "local.txt\n"); f.write("local.txt", "ignore me");
    f.write("huge.js", "x".repeat(f.cfg.maxFileBytes + 1)); f.write("bad.txt", Buffer.from([0xff, 0xfe]));
    const index = await buildProjectIndex(f.cfg);
    assert.ok(index.omissions.some((o) => o.reason === "file-budget"));
    assert.ok(index.omissions.some((o) => o.reason === "not-utf8"));
    assert.ok(!index.files.some((x) => x.path === "local.txt"));
  } finally { f.cleanup(); }
});

test("精确编辑禁止模糊/多处匹配，批次失败不写源码", async () => {
  const f = fixture();
  try {
    f.write("a.py", "value = 1\nvalue = 1\n");
    const index = await buildProjectIndex(f.cfg);
    const edit: CodeEdit = { file: "root/a.py", operation: "replace", search: "value = 1", replace: "value = 2", reason: "fix", evidence: ["F:root/a.py"] };
    assert.throws(() => materializeEdits(index, [edit]), /唯一/);
    assert.throws(() => materializeEdits(index, [{ ...edit, search: "missing" }]), /唯一/);
    assert.equal(fs.readFileSync(path.join(f.root, "a.py"), "utf8"), "value = 1\nvalue = 1\n");
  } finally { f.cleanup(); }
});

test("Windows CRLF 源码接受 LF 上下文编辑并保持原换行风格", async () => {
  const f = fixture();
  try {
    f.write("a.js", "function value() {\r\n  return 1;\r\n}\r\n");
    const index = await buildProjectIndex(f.cfg);
    const changes = materializeEdits(index, [{ file: "root/a.js", operation: "replace",
      search: "function value() {\n  return 1;\n}", replace: "function value() {\n  return 2;\n}",
      reason: "需求", evidence: ["F:root/a.js"] }]);
    assert.equal(changes.get("root/a.js"), "function value() {\r\n  return 2;\r\n}\r\n");
  } finally { f.cleanup(); }
});

function twoStage(edits: unknown[], onGenerate?: () => void): Model {
  let call = 0;
  return async () => {
    if (++call === 1) return JSON.stringify({ summary: "修改返回值并增加测试", readFiles: [{ id: "root/math.js", startLine: 1, endLine: 20 }], questions: [] });
    onGenerate?.();
    return JSON.stringify({ summary: "返回 2", edits, questions: [] });
  };
}
const change = { file: "root/math.js", operation: "replace", search: "return 1", replace: "return 2", reason: "实现需求", evidence: ["F:root/math.js"] };

test("需求端到端：补读、源码副本、真实新增/修改 patch、验证；WIP 和 Git index 保持不变", async () => {
  const f = fixture();
  try {
    await init(f.root); f.write("math.js", "module.exports = () => { return 0; };\n"); await commit(f.root, "initial");
    f.write("math.js", "module.exports = () => { return 1; };\n");
    await git.raw(f.root, ["add", "math.js"]); // User's staged WIP is part of snapshot, not touched.
    f.cfg.validation.root = [{ command: process.execPath, args: ["-e", "require('node:assert').equal(require('./math')(),2)"], timeoutMs: 10000 }];
    const beforeStatus = await git.raw(f.root, ["status", "--porcelain=v1", "-z"]);
    const beforeIndex = hash(fs.readFileSync(path.join(f.root, ".git", "index")));
    const index = await buildProjectIndex(f.cfg);
    const result = await developProject(index, f.cfg, "返回2并加说明", twoStage([change,
      { file: "root/new.py", operation: "create", search: "", replace: "def value():\n    return 2\n", reason: "新增示例", evidence: ["F:root/math.js"] }]));
    assert.equal(result.status, "ready-for-review", result.error);
    assert.match(fs.readFileSync(path.join(result.directory, "patches/root.patch"), "utf8"), /return 2/);
    assert.match(fs.readFileSync(path.join(result.directory, "patches/root.patch"), "utf8"), /new file mode/);
    assert.equal(fs.readFileSync(path.join(f.root, "math.js"), "utf8"), "module.exports = () => { return 1; };\n");
    assert.equal(await git.raw(f.root, ["status", "--porcelain=v1", "-z"]), beforeStatus);
    assert.equal(hash(fs.readFileSync(path.join(f.root, ".git", "index"))), beforeIndex);
    assert.ok(!fs.existsSync(path.join(f.root, "new.py")));
  } finally { f.cleanup(); }
});

test("未配置测试不报通过，验证失败保留审查产物", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    const index = await buildProjectIndex(f.cfg);
    let result = await developProject(index, f.cfg, "返回2", twoStage([change]));
    assert.equal(result.status, "unverified", result.error);
    f.cfg.validation.root = [{ command: process.execPath, args: ["-e", "process.exit(1)"], timeoutMs: 10000 }];
    result = await developProject(index, f.cfg, "返回2", twoStage([change]));
    assert.equal(result.status, "validation-failed", result.error);
    assert.ok(fs.existsSync(path.join(result.directory, "patches/root.patch")));
  } finally { f.cleanup(); }
});

test("生成期间源文件变化拒绝审查落盘；不能覆盖未索引的同名文件", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    const index = await buildProjectIndex(f.cfg);
    let result = await developProject(index, f.cfg, "返回2", twoStage([change], () => f.write("math.js", "user changed\n")));
    assert.equal(result.status, "failed"); assert.match(result.error!, /源码已变化/);
    f.write("math.js", "module.exports = () => { return 1; };\n");
    f.write("hidden.py", "user-owned\n");
    result = await developProject(index, f.cfg, "新增文件", twoStage([{ ...change, file: "root/hidden.py", operation: "create", search: "", replace: "bad\n" }]));
    assert.equal(result.status, "failed"); assert.match(result.error!, /已存在|文件清单已变化/);
  } finally { f.cleanup(); }
});

test("模型格式/证据错误、路径越界、歧义都不能产生可用 patch", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    const index = await buildProjectIndex(f.cfg);
    for (const bad of [{ ...change, evidence: ["F:fake"] }, { ...change, file: "root/../outside.js" }]) {
      const result = await developProject(index, f.cfg, "返回2", twoStage([bad]));
      assert.equal(result.status, "failed"); assert.equal(result.changedFiles.length, 0);
    }
    const result = await developProject(index, f.cfg, "含糊需求", async () => JSON.stringify({ summary: "需要确认", readFiles: [], questions: ["范围是什么？"] }));
    assert.equal(result.status, "needs-clarification"); assert.equal(result.changedFiles.length, 0);
    const invalid = await developProject(index, f.cfg, "返回2", async () => "not json");
    assert.equal(invalid.status, "failed"); assert.ok(fs.existsSync(path.join(invalid.directory, "manifest.json")));
  } finally { f.cleanup(); }
});

test("零历史问答和 AI 知识解释确实调用模型并核验引用", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    const index = await buildProjectIndex(f.cfg);
    let calls = 0;
    const answer = await answerProject(index, f.cfg, "返回什么", async () => ++calls === 1
      ? JSON.stringify({ readFiles: [{ id: "root/math.js" }] })
      : JSON.stringify({ answer: "返回1", evidence: ["F:root/math.js"], uncertainties: ["无历史"] }));
    assert.equal(calls, 2); assert.match(answer, /返回1/);
    const file = await explainProject(index, f.cfg, async () => JSON.stringify({ summary: "小项目", sections: [
      { title: "入口", text: "导出函数", evidence: ["F:root/math.js"], inferred: false }], questions: ["作者动机未知"] }));
    assert.match(fs.readFileSync(file, "utf8"), /作者动机未知/);
    await assert.rejects(() => explainProject(index, f.cfg, async () => JSON.stringify({ summary: "fake", sections: [
      { title: "fake", text: "fake", evidence: ["F:fake"], inferred: false }], questions: [] })), /证据/);
  } finally { f.cleanup(); }
});

test("子进程输出超限必须报错，不能静默返回成功截断数据", async () => {
  await assert.rejects(() => run(process.execPath, ["-e", "process.stdout.write('x'.repeat(10000))"], { maxBuffer: 100 }),
    (e: unknown) => e instanceof ExecError && e.reason === "output-limit");
});

test("改变排除规则会清除历史缓存中的旧证据", async () => {
  const f = fixture();
  try {
    await init(f.root); f.write("private.js", "export const internalMarker = 'hidden-history';\n");
    await commit(f.root, "initial");
    await buildProjectIndex(f.cfg);
    f.cfg.exclude = ["private.js"];
    const index = await buildProjectIndex(f.cfg);
    assert.ok(!JSON.stringify(index).includes("hidden-history"));
    assert.equal(index.history.root!.entries[0]!.files.length, 0);
  } finally { f.cleanup(); }
});

test("旧知识库按 repo:SHA 跳过已处理记录，其他仓库同 SHA 不被误跳过", async () => {
  const f = fixture();
  const logger = new Logger(path.join(f.base, "logs"), "legacy-incremental");
  try {
    await init(f.root); f.write("main.js", "const a = 1;\n"); const sha = await commit(f.root, "first");
    const opts = { repoRoot: f.base, processed: new Set([`source:${sha}`]) };
    assert.equal((await extractCommits(git, "source", opts, logger)).length, 0);
    assert.equal((await extractCommits(git, "source", { ...opts, processed: new Set([`other:${sha}`]) }, logger)).length, 1);
  } finally { await logger.close(); f.cleanup(); }
});

test("Windows 批处理支持含空格的程序路径和参数，拒绝 shell 运算符", { skip: process.platform !== "win32" }, async () => {
  const f = fixture();
  try {
    const bat = path.join(f.base, "with spaces.cmd");
    fs.writeFileSync(bat, "@echo off\r\necho [%~1]\r\n");
    const r = await run(bat, ["hello world"], { timeoutMs: 10000 });
    assert.equal(r.code, 0, r.stderr); assert.match(r.stdout, /\[hello world\]/);
    assert.throws(() => spawnTarget(bat, ["x&whoami"]), /不安全/);
    assert.throws(() => spawnTarget(bat, ["%PATH%"]), /不安全/);
  } finally { f.cleanup(); }
});

test("无 Git 扫描在遍历前排除大目录和本地私有配置", async () => {
  const f = fixture();
  try {
    f.cfg.maxFiles = 1;
    f.cfg.exclude = ["root/archive"];
    for (let i = 0; i < 30; i++) f.write(`archive/${i}.txt`, "excluded content");
    f.write(".local/model.json", "private-marker");
    f.write(".codex/settings.json", "private-marker");
    f.write("settings.local.json", "private-marker");
    f.write("project.config.json", "private-marker");
    f.write("main.py", "print('hello')\n");
    const index = await buildProjectIndex(f.cfg);
    assert.deepEqual(index.files.map((x) => x.path), ["main.py"]);
    assert.ok(!JSON.stringify(index).includes("private-marker"));
  } finally { f.cleanup(); }
});

test("历史 diff 使用字面路径，方括号文件不能带入已排除文件", async () => {
  const f = fixture();
  try {
    await init(f.root);
    f.write("[ab].txt", "allowed-marker\n");
    f.write("a.txt", "excluded-marker\n");
    f.cfg.exclude = ["a.txt"];
    await commit(f.root, "initial");
    let index = await buildProjectIndex(f.cfg);
    assert.match(index.history.root!.entries[0]!.diff, /allowed-marker/);
    assert.ok(!JSON.stringify(index).includes("excluded-marker"));
    f.write("[ab].txt", "updated-allowed-marker\n");
    f.write("a.txt", "updated-excluded-marker\n");
    await commit(f.root, "update");
    index = await buildProjectIndex(f.cfg);
    assert.match(index.history.root!.entries.at(-1)!.diff, /updated-allowed-marker/);
    assert.ok(!JSON.stringify(index).includes("excluded-marker"));
  } finally { f.cleanup(); }
});

test("浅克隆逐步加深时刷新旧边界的父提交和 diff", async () => {
  const f = fixture();
  try {
    await init(f.root);
    const shas: string[] = [];
    for (let i = 1; i <= 3; i++) {
      f.write("main.js", `const value = ${i};\n`);
      shas.push(await commit(f.root, `step ${i}`));
    }
    const clone = path.join(f.base, "shallow");
    await git.raw(f.base, ["clone", "--quiet", "--depth=1", pathToFileURL(f.root).href, clone]);
    const cfg = parseProjectConfig({ root: clone, output: path.join(f.base, "shallow-out") });
    let index = await buildProjectIndex(cfg);
    assert.deepEqual(index.history.root!.entries[0]!.parents, []);
    await git.raw(clone, ["fetch", "--quiet", "--deepen=1"]);
    index = await buildProjectIndex(cfg);
    assert.equal(index.history.root!.shallow, true);
    assert.deepEqual(index.history.root!.entries.find((x) => x.sha === shas[2])!.parents, [shas[1]]);
    assert.match(index.history.root!.entries.find((x) => x.sha === shas[2])!.diff, /-const value = 2/);
    await git.raw(clone, ["fetch", "--quiet", "--unshallow"]);
    index = await buildProjectIndex(cfg);
    assert.equal(index.history.root!.complete, true);
    assert.deepEqual(index.history.root!.entries.find((x) => x.sha === shas[1])!.parents, [shas[0]]);
  } finally { f.cleanup(); }
});

test("验证修改源码并隐藏于暂存区仍不得报告通过", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    f.write("helper.js", "module.exports = 1;\n");
    f.cfg.validation.root = [{ command: process.execPath, args: ["-e",
      "require('node:fs').writeFileSync('helper.js','module.exports = 999;\\n');" +
      "require('node:child_process').execFileSync('git',['add','helper.js']);"], timeoutMs: 10000 }];
    const index = await buildProjectIndex(f.cfg);
    const result = await developProject(index, f.cfg, "返回2", twoStage([change]));
    assert.equal(result.status, "validation-failed", result.error);
    assert.ok(result.validation.some((v) => v.status === "inconclusive" && v.output.includes("helper.js")));
    assert.equal(fs.readFileSync(path.join(f.root, "helper.js"), "utf8"), "module.exports = 1;\n");
  } finally { f.cleanup(); }
});

test("验证修改兄弟仓库或在其中生成文件不得报告通过", async () => {
  const f = fixture();
  try {
    for (const repo of ["app", "lib"]) {
      fs.mkdirSync(path.join(f.root, repo)); await init(path.join(f.root, repo));
      f.write(`${repo}/math.js`, "module.exports = () => { return 1; };\n");
    }
    const index = await buildProjectIndex(f.cfg);
    const model: Model = async () => JSON.stringify({ summary: "调整返回值", readFiles: [], questions: [], edits: [
      { ...change, file: "app/math.js", evidence: ["F:app/math.js"] },
    ] });
    for (const target of ["math.js", "new.js"]) {
      f.cfg.validation.app = [{ command: process.execPath, args: ["-e",
        `require('node:fs').writeFileSync('../lib/${target}','unexpected change');`], timeoutMs: 10000 }];
      const result = await developProject(index, f.cfg, "返回2", model);
      assert.equal(result.status, "validation-failed", result.error);
      assert.ok(result.validation.some((v) => v.repo === "lib" && v.status === "inconclusive"));
    }
    assert.equal(fs.readFileSync(path.join(f.root, "lib/math.js"), "utf8"), "module.exports = () => { return 1; };\n");
    assert.ok(!fs.existsSync(path.join(f.root, "lib/new.js")));
  } finally { f.cleanup(); }
});

test("大量本地历史按批次回填，达到上限不误报完整", async () => {
  const f = fixture();
  try {
    await init(f.root);
    let stream = "";
    for (let i = 0; i < 120; i++) {
      const content = `const value = ${i};\n`;
      const message = `step ${i}\n`;
      stream += `commit refs/heads/fixture\ncommitter Test <test@example.invalid> ${1700000000 + i} +0000\n` +
        `data ${Buffer.byteLength(message)}\n${message}M 100644 inline main.js\ndata ${Buffer.byteLength(content)}\n${content}\n`;
    }
    const imported = await run("git", ["-C", f.root, "fast-import", "--quiet"], { stdin: stream + "done\n" });
    assert.equal(imported.code, 0, imported.stderr);
    await git.raw(f.root, ["checkout", "--quiet", "fixture"]);
    f.cfg.maxHistory = 20; f.cfg.historyBatch = 7;
    for (const count of [7, 14, 20, 20]) {
      const index = await buildProjectIndex(f.cfg);
      assert.equal(index.history.root!.entries.length, count);
      assert.equal(index.history.root!.complete, false);
      assert.equal(new Set(index.history.root!.entries.map((e) => e.sha)).size, count);
    }
  } finally { f.cleanup(); }
});

test("CLI 从配置读取真实子进程模型，贯通建库、解释、问答和审查", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => { return 1; };\n");
    const adapter = path.join(f.base, "adapter.js");
    fs.writeFileSync(adapter, `const fs = require('node:fs');
const prompt = fs.readFileSync(0, 'utf8');
let response;
if (prompt.includes('现在产出可审查')) response = ${JSON.stringify({ summary: "返回2", edits: [change], questions: [] })};
else if (prompt.includes('先分析需求')) response = {summary:'修改返回值', readFiles:[], questions:[]};
else if (prompt.includes('为回答问题选择')) response = {readFiles:[]};
else if (prompt.includes('解释项目当前组成')) response = {summary:'示例工程', sections:[{title:'入口', text:'math.js 导出函数', evidence:['F:root/math.js'], inferred:false}], questions:[]};
else response = {answer:'返回1', evidence:['F:root/math.js'], uncertainties:['没有历史']};
process.stdout.write(JSON.stringify(response));
`);
    const config = path.join(f.base, "project.config.json");
    fs.writeFileSync(config, JSON.stringify({ ...f.cfg, root: "./source", output: "./out",
      ai: { command: process.execPath, args: [adapter], timeoutMs: 10000 },
      validation: { root: [{ command: process.execPath,
        args: ["-e", "require('node:assert').equal(require('./math')(),2)"], timeoutMs: 10000 }] },
    }));
    const request = path.join(f.base, "request.txt");
    fs.writeFileSync(request, "返回2并保留源工作区\n");
    for (const [action, args] of [
      ["index", []], ["explain", []], ["ask", ["--question", "返回什么"]],
      ["develop", ["--requirement-file", request]],
    ] as const) {
      const result = await run(process.execPath, [path.join(__dirname, "cli.js"), action, "--config", config, ...args],
        { cwd: f.base, timeoutMs: 30000 });
      assert.equal(result.code, 0, `${action}: ${result.stderr}\n${result.stdout}`);
      if (action === "develop") assert.equal(JSON.parse(result.stdout).status, "ready-for-review");
    }
    for (const file of ["knowledge.md", "understanding.md", "answer.md", "index.json"]) {
      assert.ok(fs.existsSync(path.join(f.cfg.output, file)), file);
    }
    assert.equal(fs.readFileSync(path.join(f.root, "math.js"), "utf8"), "module.exports = () => { return 1; };\n");
    assert.ok(!fs.existsSync(path.join(f.cfg.output, ".project.lock")));
  } finally { f.cleanup(); }
});

test("损坏或内容不一致的源码缓存从真实文件重建", async () => {
  const f = fixture();
  try {
    f.write("math.js", "module.exports = () => 1;\n");
    const initial = await buildProjectIndex(f.cfg);
    const file = path.join(f.cfg.output, "index.json");
    const invalidSymbols = structuredClone(initial); invalidSymbols.files[0]!.symbols = null as never;
    const invalidHistory = structuredClone(initial); invalidHistory.history.root!.entries = [null as never];
    const inconsistentText = structuredClone(initial); inconsistentText.files[0]!.text = "corrupt-cache-marker";
    for (const cached of [invalidSymbols, invalidHistory, inconsistentText, { ...initial, files: [null] }]) {
      fs.writeFileSync(file, JSON.stringify(cached));
      const index = await buildProjectIndex(f.cfg);
      assert.equal(index.files[0]!.text, "module.exports = () => 1;\n");
      assert.equal(index.files[0]!.hash, hash(index.files[0]!.text));
      assert.equal(index.reusedFiles, 0);
    }
  } finally { f.cleanup(); }
});

test("非法模型 JSON 的错误和审查记录不包含响应正文", async () => {
  const f = fixture();
  try {
    const raw = "private-response-marker is not JSON";
    assert.throws(() => jsonObject(raw), (error: Error) => !error.message.includes("private-response-marker"));
    f.write("math.js", "module.exports = () => 1;\n");
    const index = await buildProjectIndex(f.cfg);
    const result = await developProject(index, f.cfg, "返回2", async () => raw);
    assert.equal(result.status, "failed");
    assert.ok(!fs.readFileSync(path.join(result.directory, "manifest.json"), "utf8").includes("private-response-marker"));
    assert.ok(!fs.readFileSync(path.join(result.directory, "review.md"), "utf8").includes("private-response-marker"));
  } finally { f.cleanup(); }
});

test("命令超时终止持有输出管道的子进程树", async () => {
  const childCode = "process.stdout.write(String(process.pid));setTimeout(()=>{},10000);";
  const parentCode = `require('node:child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],` +
    "{stdio:['ignore','inherit','inherit']});setTimeout(()=>{},10000);";
  const started = Date.now();
  const result = await run(process.execPath, ["-e", parentCode], { timeoutMs: 800 });
  const pid = Number(result.stdout);
  try {
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started < 5000, "超时后仍被继承的管道阻塞");
    assert.ok(Number.isInteger(pid) && pid > 0, "测试子进程未启动");
    assert.throws(() => process.kill(pid, 0), "测试子进程在超时后仍存活");
  } finally {
    if (Number.isInteger(pid) && pid > 0) { try { process.kill(pid, "SIGKILL"); } catch { /* Already terminated. */ } }
  }
});

test("超量输出立即停止命令，而不是等待自然退出", async () => {
  const started = Date.now();
  await assert.rejects(run(process.execPath, ["-e", "process.stdout.write('x'.repeat(10000));setTimeout(()=>{},10000);"],
    { timeoutMs: 10000, maxBuffer: 100 }), (error: unknown) => error instanceof ExecError && error.reason === "output-limit");
  assert.ok(Date.now() - started < 5000);
});
