import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Git } from "../git";
import { buildProjectIndex } from "./index";
import { parseProjectConfig } from "./config";
import { answerProject, explainProject } from "./model";
import { developProject } from "./review";
import { assertLiveBaseline } from "./baseline";

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-integrity-"));
  const root = path.join(base, "source"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "main.js"), "export const value = 1;\n");
  return { base, root, cfg: parseProjectConfig({ root, output: path.join(base, "out") }), cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.ok(path.basename(base).startsWith("knowledge-integrity-"));
    fs.rmSync(base, { recursive: true, force: true });
  } };
}

const answer = JSON.stringify({ answer: "返回1", evidence: ["F:root/main.js"], uncertainties: [] });
const explanation = JSON.stringify({ summary: "示例", sections: [
  { title: "入口", text: "main.js", evidence: ["F:root/main.js"], inferred: false }], questions: [] });

test("问答持锁发布并保留版本，过期索引不能调用模型或覆盖最新结果", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    let entered!: () => void; const started = new Promise<void>((r) => { entered = r; });
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let calls = 0;
    const pending = answerProject(index, f.cfg, "value", async () => {
      if (++calls === 1) { entered(); await gate; return JSON.stringify({ readFiles: [] }); }
      return answer;
    });
    await started;
    try {
      await assert.rejects(() => buildProjectIndex(f.cfg), /其他任务/);
      await assert.rejects(() => explainProject(index, f.cfg, async () => explanation), /其他任务/);
    } finally { release(); }
    await pending;
    const pointer = JSON.parse(fs.readFileSync(path.join(f.cfg.output, "latest-ask.json"), "utf8"));
    assert.ok(fs.existsSync(path.join(f.cfg.output, pointer.file)));
    fs.writeFileSync(path.join(f.root, "new.js"), "export const other = 2;\n");
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => answerProject(index, f.cfg, "value", async () => { throw new Error("must not call"); }), /索引已变化/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.cfg.output, "latest-ask.json"), "utf8")).id, pointer.id);
    const manifests = fs.readdirSync(path.join(f.cfg.output, "runs")).map((id) =>
      JSON.parse(fs.readFileSync(path.join(f.cfg.output, "runs", id, "manifest.json"), "utf8")));
    assert.ok(manifests.some((m) => m.status === "stale"));
    assert.ok(manifests.some((m) => m.status === "completed"));
  } finally { f.cleanup(); }
});

test("解释期间新增源码或修改人工知识不发布旧结论", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const first = await explainProject(index, f.cfg, async () => explanation);
    const latest = fs.readFileSync(path.join(f.cfg.output, "understanding.md"), "utf8");
    await assert.rejects(() => explainProject(index, f.cfg, async () => {
      fs.writeFileSync(path.join(f.root, "new.js"), "new source"); return explanation;
    }), /文件清单/);
    assert.equal(fs.readFileSync(path.join(f.cfg.output, "understanding.md"), "utf8"), latest);
    const refreshed = await buildProjectIndex(f.cfg);
    await assert.rejects(() => explainProject(refreshed, f.cfg, async () => {
      fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "新的业务定义"); return explanation;
    }), /人工知识/);
    assert.ok(fs.existsSync(first));
    await explainProject(refreshed, f.cfg, async () => explanation);
    const status = JSON.parse(fs.readFileSync(path.join(f.cfg.output, "knowledge-status.json"), "utf8"));
    assert.equal(status.explain.status, "current");
  } finally { f.cleanup(); }
});

test("基线识别首次提交、无 Git 转 Git、新仓库及排除范围", async () => {
  const f = fixture(); const git = new Git("git", 30000);
  try {
    let index = await buildProjectIndex(f.cfg);
    fs.mkdirSync(path.join(f.root, ".local")); fs.writeFileSync(path.join(f.root, ".local", "private.txt"), "excluded");
    await assertLiveBaseline(index, f.cfg);
    await git.raw(f.root, ["-c", "init.templateDir=", "init", "--quiet"]);
    await assert.rejects(() => assertLiveBaseline(index, f.cfg), /HEAD|仓库集合/);
    index = await buildProjectIndex(f.cfg);
    await git.raw(f.root, ["add", "main.js"]);
    await git.raw(f.root, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=", "commit", "--quiet", "-m", "initial"]);
    await assert.rejects(() => assertLiveBaseline(index, f.cfg), /HEAD/);
    f.cfg.exclude = ["main.js"];
    await assert.rejects(() => assertLiveBaseline(index, f.cfg), /扫描策略/);
  } finally { f.cleanup(); }
  const multi = fixture();
  try {
    const first = path.join(multi.root, "a"); fs.mkdirSync(first);
    await git.raw(first, ["-c", "init.templateDir=", "init", "--quiet"]);
    const index = await buildProjectIndex(multi.cfg);
    const second = path.join(multi.root, "b"); fs.mkdirSync(second);
    await git.raw(second, ["-c", "init.templateDir=", "init", "--quiet"]);
    await assert.rejects(() => assertLiveBaseline(index, multi.cfg), /仓库集合/);
  } finally { multi.cleanup(); }
});

test("开发期间新增未涉及文件也使审查失效", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    const result = await developProject(index, f.cfg, "改为2", async () => {
      if (++calls === 1) return JSON.stringify({ summary: "修改常量", readFiles: [], questions: [] });
      fs.writeFileSync(path.join(f.root, "caller.js"), "new caller\n");
      return JSON.stringify({ summary: "修改", questions: [], edits: [{ file: "root/main.js", operation: "replace",
        search: "value = 1", replace: "value = 2", reason: "需求", evidence: ["F:root/main.js"] }] });
    });
    assert.equal(result.status, "failed"); assert.match(result.error!, /文件清单/);
  } finally { f.cleanup(); }
});

test("模块知识增量复用、保留证据版本并标记旧解释过期", async () => {
  const f = fixture();
  try {
    fs.mkdirSync(path.join(f.root, "lib")); fs.writeFileSync(path.join(f.root, "lib", "helper.js"), "export const helper = 1;\n");
    const index = await buildProjectIndex(f.cfg);
    const read = (file: string) => JSON.parse(fs.readFileSync(path.join(f.cfg.output, file), "utf8"));
    const first = read("knowledge/catalog.json");
    assert.equal(first.modules.length, 2);
    assert.ok(first.modules.every((m: { status: string }) => m.status === "new"));
    const root = first.modules.find((m: { directory: string }) => m.directory === "");
    const originalObject = root.files[0].object;
    await explainProject(index, f.cfg, async () => explanation);
    assert.equal(read("knowledge-status.json").explain.status, "current");
    await buildProjectIndex(f.cfg);
    assert.ok(read("knowledge/catalog.json").modules.every((m: { status: string }) => m.status === "unchanged"));
    fs.writeFileSync(path.join(f.root, "main.js"), "export const value = 2;\n");
    await buildProjectIndex(f.cfg);
    const changed = read("knowledge/catalog.json");
    assert.equal(changed.modules.find((m: { directory: string }) => m.directory === "").status, "changed");
    assert.equal(changed.modules.find((m: { directory: string }) => m.directory === "lib").status, "unchanged");
    assert.equal(read("knowledge-status.json").explain.status, "stale");
    assert.equal(fs.readFileSync(path.join(f.cfg.output, originalObject), "utf8"), "export const value = 1;\n");
    fs.unlinkSync(path.join(f.root, "lib", "helper.js"));
    fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "经人工确认的定义");
    await buildProjectIndex(f.cfg);
    assert.equal(read("knowledge/catalog.json").removed.length, 1);
    assert.equal(fs.readFileSync(path.join(f.cfg.output, "curated.md"), "utf8"), "经人工确认的定义");
    assert.ok(fs.readdirSync(path.join(f.cfg.output, "knowledge/snapshots")).length >= 3);
  } finally { f.cleanup(); }
});

test("有限修复从原始基线重新生成，保留失败尝试且不改源文件", async () => {
  const f = fixture();
  try {
    f.cfg.maxRepairAttempts = 1;
    f.cfg.validation.root = [{ command: process.execPath, args: ["-e",
      "require('node:assert').match(require('node:fs').readFileSync('main.js','utf8'),/value = 3/);"], timeoutMs: 10000 }];
    const index = await buildProjectIndex(f.cfg);
    let calls = 0;
    const result = await developProject(index, f.cfg, "value改为3", async (prompt) => {
      calls++;
      if (calls === 3) assert.match(prompt, /上次候选代码未通过验证/);
      if (calls % 2) return JSON.stringify({ summary: "修改常量", readFiles: [], questions: [] });
      return JSON.stringify({ summary: "修改", questions: [], edits: [{ file: "root/main.js", operation: "replace",
        search: "value = 1", replace: `value = ${calls === 2 ? 2 : 3}`, reason: "需求", evidence: ["F:root/main.js"] }] });
    });
    assert.equal(result.status, "ready-for-review", result.error);
    assert.equal(calls, 4);
    assert.deepEqual(result.attempts!.map((a) => a.status), ["validation-failed", "ready-for-review"]);
    assert.equal(fs.readFileSync(path.join(f.root, "main.js"), "utf8"), "export const value = 1;\n");
    assert.match(fs.readFileSync(path.join(result.attempts![0]!.directory, "workspace/root/main.js"), "utf8"), /value = 2/);
    assert.match(fs.readFileSync(path.join(result.directory, "workspace/root/main.js"), "utf8"), /value = 3/);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.directory, "manifest.json"), "utf8"));
    assert.equal(manifest.attempts.length, 2);
  } finally { f.cleanup(); }
});

test("修复达到上限停止；模型格式错误只按 maxFormatRetries 带意见重试，不触发修复循环", async () => {
  const f = fixture();
  try {
    f.cfg.maxRepairAttempts = 1;
    f.cfg.validation.root = [{ command: process.execPath, args: ["-e", "process.exit(1)"], timeoutMs: 10000 }];
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    const result = await developProject(index, f.cfg, "value改为3", async () => {
      if (++calls % 2) return JSON.stringify({ summary: "修改", readFiles: [], questions: [] });
      return JSON.stringify({ summary: "修改", questions: [], edits: [{ file: "root/main.js", operation: "replace",
        search: "value = 1", replace: "value = 2", reason: "需求", evidence: ["F:root/main.js"] }] });
    });
    assert.equal(result.status, "validation-failed"); assert.equal(calls, 4);
    calls = 0;
    // 缺省允许一次带校验意见的格式重试；它与 maxRepairAttempts 的验证修复无关，不会放大成修复循环。
    const failed = await developProject(index, f.cfg, "value改为3", async () => { calls++; return "invalid"; });
    assert.equal(failed.status, "failed"); assert.equal(calls, 2);
    calls = 0;
    const strict = await developProject(index, { ...f.cfg, maxFormatRetries: 0 }, "value改为3", async () => { calls++; return "invalid"; });
    assert.equal(strict.status, "failed"); assert.equal(calls, 1);
  } finally { f.cleanup(); }
});
