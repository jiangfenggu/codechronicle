import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProfile, parseModelRegistry } from "./profiles";
import { loadProjectConfig } from "./config";
import { configuredModel } from "./model";
import { taskFingerprint } from "./policies";

/** 用户复制的唯一样例也是可执行输入：覆盖默认权限隔离及每个公开档案，不依赖真实仓库/凭证/工具。 */
test("统一样例默认离线，全部档案经真实加载器解析且读取不产生输出", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-example-config-"));
  try {
    fs.mkdirSync(path.join(temp, "source"));
    const example = JSON.parse(fs.readFileSync(path.resolve(__dirname, "../../project.config.example.json"), "utf8"));
    const file = path.join(temp, "project.config.json");
    fs.writeFileSync(file, JSON.stringify({ ...example, root: "source", output: "knowledge" }));
    const bytes = fs.readFileSync(file), local = loadProjectConfig(file);
    assert.equal(example.defaultProfile, "local");
    assert.equal(local.ai, undefined); assert.equal(local.models, undefined); assert.equal(local.rag?.embedding, undefined);
    assert.equal(local.semanticAnalysis, undefined); assert.equal(local.server, undefined); assert.equal(local.web, undefined);
    assert.equal(local.sync, undefined); assert.equal(local.memoryEvolution, undefined);
    assert.equal(local.cacheMaintenance, undefined); assert.equal(local.storageMaintenance, undefined);
    for (const name of Object.keys(example.profiles)) {
      const configured = loadProjectConfig(file, name);
      assert.equal(configured.root, path.join(temp, "source"), name);
      assert.equal(configured.output, path.join(temp, "knowledge"), name);
    }
    const web = loadProjectConfig(file, "web");
    assert.equal(web.web?.enabled, true); assert.equal(web.web?.allowTasks, false);
    assert.equal(web.web?.allowReview, false); assert.equal(web.web?.allowApply, false);
    assert.equal(web.web?.allowGeneration, false); assert.equal(web.web?.allowCandidateImport, false);
    assert.deepEqual(web.server?.allowedActions, ["knowledge-list"]);
    assert.equal(web.ai, undefined); assert.equal(web.rag?.embedding, undefined);
    assert.equal(loadProjectConfig(file, "api").server, undefined);
    assert.equal(loadProjectConfig(file, "go").semanticAnalysis?.go?.goos, "windows");
    assert.equal(loadProjectConfig(file, "compaction").storageMaintenance?.allowSqliteCompaction, false);
    assert.equal(loadProjectConfig(file, "namespace").storageMaintenance?.allowNamespaceRetirement, false);
    assert.throws(() => loadProjectConfig(file, "web,api"), /profile/);
    assert.equal(fs.existsSync(path.join(temp, "knowledge")), false);
    assert.deepEqual(fs.readFileSync(file), bytes);
  } finally {
    assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("cc-example-config-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("档案递归合并、数组替换、null删除，不修改基础配置", () => {
  const base = { root: "source", output: "out", exclude: ["a"], rag: { maxChunks: 10, embedding: { model: "base" } },
    defaultProfile: "local", profiles: { local: { exclude: ["b"], rag: { embedding: null } }, server: { output: "server-out" } } };
  const result = resolveProfile(base);
  assert.deepEqual(result.exclude, ["b"]); assert.deepEqual(result.rag, { maxChunks: 10 }); assert.equal(result.profiles, undefined);
  assert.equal((resolveProfile(base, "server")).output, "server-out"); assert.equal(base.rag.embedding.model, "base");
  for (const invalid of ["missing", "__proto__"]) assert.throws(() => resolveProfile(base, invalid));
  assert.throws(() => resolveProfile({ defaultProfile: "bad" }));
  assert.throws(() => resolveProfile(JSON.parse('{"profiles":{"local":{"__proto__":{"polluted":true}}}}')));
  assert.throws(() => resolveProfile({ profiles: { nested: { profiles: {} } } }));
  assert.equal(({} as Record<string, unknown>).polluted, undefined);
});

test("模型注册表验证任务名和引用，不自动选择未路由的模型", () => {
  const models = { local: { type: "ollama", baseUrl: "http://localhost:11434", model: "example" } };
  assert.equal(parseModelRegistry(models, { ask: "local" }).models?.local?.type, "ollama");
  assert.throws(() => parseModelRegistry(models, { ask: "missing" }));
  assert.throws(() => parseModelRegistry(models, { typo: "local" }));
});

test("加载档案保持相对路径规则，按任务选择模型且改变模型会使任务指纹变化", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "cc-profile-"));
  try {
    fs.mkdirSync(path.join(temp, "source"));
    const command = (text: string) => ({ command: process.execPath, args: ["-e", `process.stdout.write('${text}')`], timeoutMs: 5000 });
    const file = path.join(temp, "project.local.json");
    fs.writeFileSync(file, JSON.stringify({ root: "source", output: "out", ai: command("legacy"), models: { local: command("selected") }, modelRouting: { ask: "local" }, profiles: { server: { output: "server-out" } } }));
    const cfg = loadProjectConfig(file, "server");
    fs.mkdirSync(cfg.output);
    assert.equal(cfg.output, path.join(temp, "server-out")); assert.equal(cfg.root, path.join(temp, "source"));
    assert.equal(await configuredModel(cfg, "ask")("x"), "selected"); assert.equal(await configuredModel(cfg, "explain")("x"), "legacy");
    const before = taskFingerprint(cfg); cfg.modelRouting!.default = "local";
    assert.notEqual(before, taskFingerprint(cfg)); assert.equal(await configuredModel(cfg, "explain")("x"), "selected");
    delete cfg.ai; delete cfg.modelRouting;
    assert.throws(() => configuredModel(cfg, "ask"), /未配置/);
    fs.writeFileSync(file, '{"value":"private-marker",bad-json');
    assert.throws(() => loadProjectConfig(file), (e: Error) => !e.message.includes("private-marker") && /JSON/.test(e.message));
  } finally {
    assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("cc-profile-")); fs.rmSync(temp, { recursive: true, force: true });
  }
});
