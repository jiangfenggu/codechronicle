import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveProfile, parseModelRegistry } from "./profiles";
import { loadProjectConfig } from "./config";
import { configuredModel } from "./model";
import { taskFingerprint } from "./policies";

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
