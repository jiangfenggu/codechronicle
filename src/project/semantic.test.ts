/**
 * LANG 第一批验收：真实 JDK 只解析临时源码；不运行目标项目、不调用外部模型。
 * 测试以调用目标、读取边界、失败状态和原目录不变为断言，不只重复实现内部函数。
 */
import { test, before } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { parseProjectConfig } from "./config";
import { hash } from "./paths";
import { parseSemanticConfig } from "./semantic-config";
import { encodeSemanticFrame, decodeSemanticFrame } from "./semantic-protocol";
import { buildJavaHelper, semanticEnvironment } from "./semantic-tools";
import { JAVA_SEMANTIC } from "./language-providers/java-semantic";
import { buildSemanticGraph, inspectSemanticGraph, resolveSemanticGraph, semanticNeighbors } from "./semantic-service";
import { semanticOffsetAnchor, validateJavaContribution } from "./semantic-validation";
import { buildProjectIndex } from "./index";
import { inspectProjectLanguages } from "./language-inspect";
import { projectMain } from "./cli";
import type { ProjectConfig, SourceFile } from "./types";

test("Java record紧凑构造器的合成参数引用归属record头部，真实构造体调用仍归构造器", async () => {
  const result = await analyze([file("Request.java", "enum Level { LOW } record Request(Level level) { Request { level = normalize(level); } private static Level normalize(Level value) { return value; } } class Plain { Plain(Level level) {} }")]);
  const record = result.nodes.find(node => node.kind === "type" && node.name === "Request")!;
  const constructor = result.nodes.find(node => node.kind === "constructor" && node.scopeId === record.id)!;
  const level = result.nodes.find(node => node.kind === "type" && node.name === "Level")!;
  assert.ok(result.edges.some(edge => edge.kind === "references" && edge.from === record.id && edge.to === level.id));
  assert.ok(result.edges.some(edge => edge.kind === "calls" && edge.from === constructor.id && result.nodes.find(node => node.id === edge.to)?.name === "normalize"));
  for (const edge of result.edges.filter(edge => edge.from === constructor.id)) assert.ok(edge.origin.startColumn >= constructor.source.startColumn);
  assert.equal(result.files[0]!.bindingErrors, 0);
});

/** 实际构建固定助手；编译失败即失败，不能把实现缺陷伪装成通过。 */
before(async () => { await buildJavaHelper(); });

function file(name: string, text: string, repo = "root"): SourceFile {
  return { id: `${repo}/${name}`, repo, path: name, text, hash: hash(text), bytes: Buffer.byteLength(text),
    language: "Java", kind: "code", truncated: false, symbols: [], imports: [] };
}

async function analyze(files: SourceFile[], maxNodes = 200, maxEdges = 400) {
  return JAVA_SEMANTIC.analyze({ projectId: "semantic-test-only", files, config: parseSemanticConfig({ enabled: true })!,
    limits: { maxNodes, maxEdges } }, {});
}

/** 临时目录独占归属；清理前验证绝对位置，不根据用户配置递归删除。 */
async function fixture(action: (cfg: ProjectConfig, directory: string) => Promise<void>, sources = {
  "Helper.java": "package demo; public final class Helper { public static int answer(){return 42;} }",
  "App.java": "package demo; class App { int run(){return Helper.answer();} }",
}): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-test-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    for (const [name, body] of Object.entries(sources)) fs.writeFileSync(path.join(root, name), body);
    const cfg = parseProjectConfig({ root, output: path.join(directory, "output"), semanticAnalysis: { enabled: true } });
    await action(cfg, directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("semantic-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 快照同时检查字节与修改时间，证明只读诊断未偷偷重写已有产物。 */
function snapshot(root: string): unknown {
  const result: unknown[] = [];
  if (!fs.existsSync(root)) return result;
  const walk = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const full = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(full);
      else result.push([path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs]);
    }
  };
  walk(root); return result;
}

test("semantic config and frames reject unsupported languages, exact-byte overflow, BOM, invalid UTF-8 and trailing output", () => {
  assert.equal(parseSemanticConfig(undefined), undefined);
  for (const raw of [{ providers: ["go"] }, { enabled: "false" }, { timeoutMs: 0 }, { java: { javaExe: "tool.cmd" } },
    { java: { languageLevel: "8" } }, { java: { dependencyFiles: [] } }, { unknown: true }]) assert.throws(() => parseSemanticConfig(raw));
  const value = { text: "中文🙂\n\"\\", budget: 1 }, frame = encodeSemanticFrame(value, 1000), size = Buffer.byteLength(frame);
  assert.deepEqual(decodeSemanticFrame(frame, size), value);
  assert.throws(() => encodeSemanticFrame(value, size - 1)); assert.throws(() => decodeSemanticFrame(frame + "x", 1000));
  assert.throws(() => decodeSemanticFrame(Buffer.concat([Buffer.from("00000001\n"), Buffer.from([0xff])]), 100));
  assert.throws(() => decodeSemanticFrame(Buffer.concat([Buffer.from("00000005\n"), Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]), 100));
});

test("semantic Unicode anchors use UTF-16 columns and preserve CRLF; environment excludes injected Java options", () => {
  const source = file("中文.java", "//🙂\r\nclass A {}\n");
  assert.deepEqual(semanticOffsetAnchor(source, 6, 11), { fileId: source.id, contentHash: source.hash,
    startLine: 2, startColumn: 1, endLine: 2, endColumn: 6 });
  assert.throws(() => semanticOffsetAnchor(source, 3, 4));
  const env = semanticEnvironment(os.tmpdir());
  assert.equal(env.JAVA_TOOL_OPTIONS, undefined); assert.equal(env.CLASSPATH, undefined); assert.equal(env.NODE_OPTIONS, undefined);
});

test("Java resolves overloaded static calls and repeated same-line calls to exact declarations", async () => {
  const result = await analyze([file("App.java", "class Helper { static int save(int x){return x;} static int save(String x){return 2;} } class App { int run(){return Helper.save(1)+Helper.save(2)+Helper.save(\"x\");} }")]);
  const calls = result.edges.filter(edge => edge.kind === "calls");
  assert.equal(calls.length, 3);
  const byId = new Map(result.nodes.map(node => [node.id, node]));
  assert.deepEqual(calls.map(edge => byId.get(edge.to)!.signature), ["(int)int", "(int)int", "(java.lang.String)int"]);
  assert.equal(new Set(calls.map(edge => edge.origin.startColumn)).size, 3);
  assert.ok(calls.every(edge => edge.resolution === "static-binding"));
});

test("Java inherits declarations while interface dispatch remains possible and excluded from default neighbors", async () => {
  const result = await analyze([file("Api.java", "interface Api { int get(); } class Impl implements Api { public int get(){return 1;} } class Use { int run(Api a){return a.get();} }")]);
  assert.ok(result.edges.some(edge => edge.kind === "implements"));
  const call = result.edges.find(edge => edge.kind === "calls")!;
  assert.equal(call.resolution, "possible-dispatch");
  assert.equal(result.nodes.find(node => node.id === call.to)!.qualifiedName, "Api#get");
  const neighbors = semanticNeighbors({ version: 2, kind: "semantic-graph", projectId: "test", inputHash: "", basisHash: "",
    providers: [result.tool], status: "complete", ...result }, ["outside/file.java"], 1, 8);
  assert.deepEqual(neighbors.hints, []);
});

test("Java repositories with identical package names never share symbols or hidden disk dependencies", async () => {
  const result = await analyze([file("Helper.java", "package demo; public class Helper { public static int go(){return 1;} }", "a"),
    file("Use.java", "package demo; class Use { int get(){ return Helper.go(); } }", "b")]);
  assert.equal(result.edges.filter(edge => edge.kind === "calls").length, 0);
  assert.ok(result.files.find(file => file.fileId === "b/Use.java")!.bindingErrors > 0);
  assert.ok(result.unresolved.some(item => item.reason === "binding-diagnostic"));
});

test("Java parse and node/edge budgets report partial coverage without fabricated complete results", async () => {
  const malformed = await analyze([file("Bad.java", "class Bad { int method( { }")]);
  assert.equal(malformed.files[0]!.status, "parse-error");
  const limited = await analyze([file("Many.java", "class Many { static void a(){} static void b(){a();a();} }")], 2, 1);
  assert.ok(limited.nodes.length <= 2); assert.ok(limited.edges.length <= 1);
  assert.equal(limited.files[0]!.status, "partial"); assert.ok(limited.limitations.includes("node-budget"));
});

test("Java target static initialization is never executed and generated class/output files never enter native source", async () => fixture(async (cfg, directory) => {
  const marker = path.join(directory, "should-not-exist.txt");
  fs.writeFileSync(path.join(cfg.root, "Trap.java"), `class Trap { static { try { java.nio.file.Files.writeString(java.nio.file.Path.of(${JSON.stringify(marker)}), "ran"); } catch(Exception e){} } }`);
  const before = snapshot(cfg.root);
  const index = await buildProjectIndex(cfg);
  assert.equal(inspectSemanticGraph(index, cfg).status, "current");
  assert.equal(fs.existsSync(marker), false); assert.deepEqual(snapshot(cfg.root), before);
}));

test("semantic graph cold/hot reuse, read-only inspection, declaration targets and live source drift", async () => fixture(async cfg => {
  const index = await buildProjectIndex(cfg), first = inspectSemanticGraph(index, cfg);
  assert.equal(first.status, "current"); assert.equal(first.graph!.status, "complete");
  const before = snapshot(cfg.output);
  assert.ok(inspectProjectLanguages(index, cfg).deepAnalysis?.graph);
  assert.deepEqual(snapshot(cfg.output), before);
  const hot = await resolveSemanticGraph(index, cfg, async () => {});
  assert.equal(hot.basisHash, first.graph!.basisHash); assert.deepEqual(snapshot(cfg.output), before);
  const hints = semanticNeighbors(hot, ["root/App.java"], 1, 8);
  assert.ok(hints.hints.some(hint => hint.file === "root/Helper.java"));
  const changed = { ...index, files: index.files.map(source => ({ ...source, text: source.text + "\n", hash: hash(source.text + "\n"), bytes: source.bytes + 1 })) };
  assert.equal(inspectSemanticGraph(changed, cfg).status, "stale");
  await assert.rejects(() => resolveSemanticGraph(changed, cfg, async () => { throw new Error("source changed"); }));
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("missing Java tools stay partial, strict mode rejects, disabled mode does not launch configured executable", async () => fixture(async (cfg, directory) => {
  const index = await buildProjectIndex({ ...cfg, semanticAnalysis: undefined });
  const missing = { ...cfg, semanticAnalysis: { ...cfg.semanticAnalysis!, java: { ...cfg.semanticAnalysis!.java, javaExe: path.join(directory, "absent.exe") } } };
  const graph = await resolveSemanticGraph(index, missing, async () => {});
  assert.equal(graph.status, "partial"); assert.ok(graph.files.every(file => file.status === "tool-unavailable"));
  await assert.rejects(() => resolveSemanticGraph(index, { ...missing, semanticAnalysis: { ...missing.semanticAnalysis!, strict: true } }, async () => {}), /严格/);
  const disabled = await buildSemanticGraph(index, { ...missing, semanticAnalysis: { ...missing.semanticAnalysis!, enabled: false } });
  assert.ok(disabled.files.every(file => file.status === "disabled"));
}));

test("semantic cancellation and invalid native hashes stop before publishing", async () => fixture(async cfg => {
  const index = await buildProjectIndex({ ...cfg, semanticAnalysis: undefined }), before = snapshot(cfg.output);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => resolveSemanticGraph(index, cfg, async () => {}, { signal: controller.signal }));
  assert.deepEqual(snapshot(cfg.output), before);
  await assert.rejects(() => buildSemanticGraph({ ...index, files: index.files.map(source => ({ ...source, hash: "f".repeat(64) })) }, cfg), /摘要/);
}));

test("semantic output gate rejects undeclared files, missing coverage and out-of-range tool positions", () => {
  const source = file("A.java", "class A {}"), input = { projectId: "test", files: [source],
    config: parseSemanticConfig({ enabled: true })!, limits: { maxNodes: 10, maxEdges: 10 } };
  const tool = { providerId: "java-jdk-semantic", providerVersion: "java-jdk-semantic-v1", runtimeVersion: "17", helperHash: "0".repeat(64) };
  const base = { nodes: [], edges: [], unresolved: [], files: [], limitations: [] };
  assert.throws(() => validateJavaContribution(base, input, tool), /覆盖/);
  assert.throws(() => validateJavaContribution({ ...base, nodes: [{ key: "n0", kind: "file", name: "A", qualifiedName: "A", signature: "A",
    parent: null, fileId: "other/A.java", start: 0, end: 1 }] }, input, tool), /来源/);
  assert.throws(() => validateJavaContribution({ ...base, nodes: [{ key: "n0", kind: "file", name: "A", qualifiedName: "A", signature: "A",
    parent: null, fileId: source.id, start: 0, end: 1000 }] }, input, tool), /越界/);
});

test("semantic toolcheck CLI rejects unrelated parameters and reports the actual runtime without indexing", async () => fixture(async (cfg, directory) => {
  const config = path.join(directory, "config.json"); fs.writeFileSync(config, JSON.stringify(cfg));
  await assert.rejects(() => projectMain(["semantic-toolcheck", "--config", config, "--question", "not allowed"]));
  await assert.rejects(() => projectMain(["semantic-toolcheck", "--config", config, "--config", config]), /重复/);
  assert.equal(await projectMain(["semantic-toolcheck", "--config", config]), 0);
  assert.equal(fs.existsSync(path.join(cfg.output, "index.json")), false);
}));
