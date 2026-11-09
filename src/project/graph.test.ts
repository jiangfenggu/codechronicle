import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { hash } from "./paths";
import { parseProjectConfig } from "./config";
import { buildCodeGraph, graphNeighbors, projectGraph, renderGraph, type CodeGraph } from "./graph";
import { ragContext } from "./rag";
import { taskFingerprint } from "./policies";
import type { ProjectIndex } from "./types";
import { sourceHints } from "./scan";

function fixture(sources: Record<string, string>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "graph-knowledge-")); const root = path.join(base, "source"); fs.mkdirSync(root);
  const cfg = parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 14000 });
  const index: ProjectIndex = { version: 1, root, generatedAt: "", repositories: [{ id: "root", root, git: false, head: null }],
    files: Object.entries(sources).map(([file, text]) => ({ id: `root/${file}`, repo: "root", path: file, hash: hash(text), bytes: Buffer.byteLength(text),
      language: file.endsWith(".py") ? "Python" : "TypeScript", kind: "code", text, truncated: false, ...sourceHints(text) })), history: {}, omissions: [], reusedFiles: 0 };
  return { base, root, cfg, index, cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("graph-knowledge-")); fs.rmSync(base, { recursive: true, force: true });
  } };
}
function relationships(graph: CodeGraph) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  return graph.edges.map((edge) => ({ ...edge, from: nodes.get(edge.from)!, to: nodes.get(edge.to)! }));
}

test("AST静态调用解析导入别名、重导出与namespace，不将同名函数或参数shadowing连错", () => {
  const f = fixture({
    "helper.ts": "export function pay() { return 1; }\n",
    "barrel.ts": 'export { pay } from "./helper";\n',
    "other.ts": "export function pay() { return 2; }\n",
    "main.ts": 'import { pay as charge } from "./barrel";\nimport * as api from "./helper";\nexport function checkout() { return charge() + api.pay(); }\nexport function shadow(pay: () => number) { return pay(); }\n',
  });
  try {
    const graph = buildCodeGraph(f.index, f.cfg); const edges = relationships(graph).filter((e) => e.kind === "calls");
    assert.equal(edges.length, 2);
    assert.ok(edges.every((e) => e.from.name === "checkout" && e.to.name === "pay" && e.to.file === "root/helper.ts"));
    assert.ok(graph.coverage.unresolvedCalls >= 1);
    assert.ok(!edges.some((e) => e.to.file === "root/other.ts"));
  } finally { f.cleanup(); }
});

test("类方法、箭头函数、构造函数有源码节点；动态属性和回调不猜测调用链", () => {
  const f = fixture({ "main.ts": `export const run = () => 1;
class Service { constructor() { run(); } method() { return run(); } }
const instance = new Service();
instance.method();
export function dynamic(api: Record<string, () => void>, name: string) { api[name](); }
export function callback(fn: typeof run) { fn(); }
` });
  try {
    const graph = buildCodeGraph(f.index, f.cfg); const calls = relationships(graph).filter((e) => e.kind === "calls");
    assert.ok(calls.some((e) => e.from.name === "method" && e.to.name === "run"));
    assert.ok(calls.some((e) => e.to.name === "method"));
    assert.ok(graph.coverage.unresolvedCalls >= 2);
    assert.ok(!calls.some((e) => ["dynamic", "callback"].includes(e.from.name)));
  } finally { f.cleanup(); }
});

test("图只使用索引内文件，磁盘tsconfig、被排除模块和其他语言不能被自动补读", () => {
  const f = fixture({ "main.ts": 'import { hidden } from "./hidden";\nimport { alias } from "@private/alias";\nexport function main() { hidden(); alias(); }\n', "server.py": "def route(): pass\n" });
  try {
    fs.writeFileSync(path.join(f.root, "hidden.ts"), "export function hidden() { return 'private-unindexed'; }");
    fs.writeFileSync(path.join(f.root, "tsconfig.json"), '{"extends":"./private.json","compilerOptions":{"paths":{"@private/*":["./*"]}}}');
    const graph = buildCodeGraph(f.index, f.cfg);
    assert.equal(graph.coverage.unresolvedImports, 2); assert.equal(graph.coverage.unsupportedFiles[0], "root/server.py");
    assert.equal(graph.edges.length, 0); assert.ok(!JSON.stringify(graph).includes("private-unindexed"));
    assert.ok(!JSON.stringify(graph).includes(f.root));
  } finally { f.cleanup(); }
});

test("循环依赖图扩展有界，返回调用方与被调用方；图节点不直接变成已读证据", async () => {
  const f = fixture({
    "main.ts": 'import { helper } from "./helper";\nexport function entry() { return helper(); }\n',
    "helper.ts": 'import { entry } from "./main";\nexport function helper() { return entry; }\n',
    "caller.ts": 'import { entry } from "./main";\nexport function caller() { return entry(); }\n',
  });
  try {
    const graph = buildCodeGraph(f.index, f.cfg);
    const neighbors = graphNeighbors(graph, ["root/main.ts"], 3, 1);
    assert.equal(neighbors.hints.length, 1); assert.equal(neighbors.truncated, true);
    const both = graphNeighbors(graph, ["root/main.ts"], 2, 8);
    assert.ok(both.hints.some((h) => h.direction === "caller")); assert.ok(both.hints.some((h) => h.direction === "callee"));
    f.cfg.maxReadFiles = 1;
    const context = await ragContext(f.index, "entry", f.cfg, [], { priorityFiles: ["root/main.ts"] });
    assert.ok(context.trace.graph!.hints.length > 0); assert.ok(!context.evidence.has("F:root/helper.ts"));
    assert.ok(!context.evidence.has("F:root/caller.ts"));
  } finally { f.cleanup(); }
});

test("图源码、删除、解析配置变化后重建；缓存损坏恢复；图配置参与任务新鲜度", () => {
  const f = fixture({ "main.ts": 'import { helper } from "./helper";\nexport function main() { return helper(); }\n', "helper.ts": "export function helper() { return 1; }\n" });
  try {
    const original = projectGraph(f.index, f.cfg); const task = taskFingerprint(f.cfg);
    const changed = { ...f.index, files: f.index.files.filter((file) => file.path !== "helper.ts") };
    const graph = projectGraph(changed, f.cfg); assert.notEqual(graph.basis, original.basis); assert.equal(graph.edges.length, 0);
    fs.writeFileSync(path.join(f.cfg.output, "graph", "code-graph.json"), "broken");
    assert.equal(projectGraph(changed, f.cfg).basis, graph.basis);
    f.cfg.graph!.enabled = false; assert.notEqual(taskFingerprint(f.cfg), task);
    assert.equal(projectGraph(f.index, f.cfg).nodes.length, 0);
    f.cfg.graph!.enabled = true; f.cfg.graph!.maxNodes = 1;
    assert.equal(projectGraph(f.index, f.cfg).nodes.length, 1);
  } finally { f.cleanup(); }
});

test("CommonJS与字面动态import提供模块关系，动态模块名不伪造导入边", () => {
  const f = fixture({ "main.cjs": 'const api = require("./helper.cjs");\nimport("./helper.cjs");\nfunction load(name) { return require(name); }\n', "helper.cjs": "exports.helper = () => 1;\n" });
  try {
    const graph = buildCodeGraph(f.index, f.cfg);
    assert.equal(graph.edges.filter((e) => e.kind === "imports").length, 2);
    assert.ok(graph.coverage.unresolvedImports >= 1);
  } finally { f.cleanup(); }
});

test("Mermaid导出有大小限制并转义标签，不包含源码正文或绝对路径", () => {
  const f = fixture({ 'weird].ts': 'export function visible() { return "private-body-example"; }\n' });
  try {
    const graph = buildCodeGraph(f.index, f.cfg); const view = renderGraph(graph);
    assert.ok(view.mermaid.startsWith("flowchart LR")); assert.ok(!view.mermaid.includes("private-body-example"));
    assert.ok(!view.mermaid.includes(f.root)); assert.ok(!view.mermaid.includes("weird].ts"));
  } finally { f.cleanup(); }
});

test("被局部声明或参数遮蔽的require按普通调用分析，不能伪造模块关系", () => {
  const f = fixture({ "main.ts": 'function require(name: string) { return name; }\nrequire("./helper");\nfunction load(require: (name: string) => unknown) { require("./helper"); }\n', "helper.ts": "export const value = 1;" });
  try {
    const graph = buildCodeGraph(f.index, f.cfg);
    assert.equal(graph.edges.filter((e) => e.kind === "imports").length, 0);
    assert.equal(graph.edges.filter((e) => e.kind === "calls").length, 1);
    assert.equal(graph.coverage.unresolvedCalls, 1);
  } finally { f.cleanup(); }
});

test("结构损坏但basis仍有效的图缓存必须重建", () => {
  const f = fixture({ "main.ts": "function main() { return 1; }\nmain();" });
  try {
    const graph = projectGraph(f.index, f.cfg); const file = path.join(f.cfg.output, "graph", "code-graph.json");
    for (const corrupt of [
      { ...graph, edges: graph.edges.map((e) => ({ ...e, column: undefined })) },
      { ...graph, nodes: graph.nodes.map((n) => ({ ...n, name: null })) },
      { ...graph, coverage: { ...graph.coverage, unsupportedFiles: null } },
    ]) {
      fs.writeFileSync(file, JSON.stringify(corrupt));
      assert.deepEqual(projectGraph(f.index, f.cfg), graph);
    }
    assert.equal(renderGraph(graph, "root/main.ts").truncated, false);
  } finally { f.cleanup(); }
});

test("图邻居突破最终词法候选数量，但必须实际读入源码才记为证据", async () => {
  const f = fixture({ "main.ts": 'import { compute } from "./helper";\nexport function entry() { return compute(); }',
    "helper.ts": "export function compute() { return 42; }", "z.ts": "export const entryNoise = 0;" });
  try {
    f.cfg.rag = { maxChunks: 1 }; f.cfg.maxReadFiles = 2;
    const result = await ragContext(f.index, "entry", f.cfg, [], { priorityFiles: ["root/main.ts"] });
    const actual = result.spans.find((s) => s.file === "root/helper.ts");
    assert.equal(actual?.reason, "static-graph-neighbor"); assert.ok(actual?.text.includes("return 42"));
    assert.ok(result.evidence.has("F:root/helper.ts")); assert.ok(result.text.length <= f.cfg.contextChars);
    f.cfg.graph!.enabled = false;
    const disabled = await ragContext(f.index, "entry", f.cfg, [], { priorityFiles: ["root/main.ts"] });
    assert.ok(!disabled.evidence.has("F:root/helper.ts"));
  } finally { f.cleanup(); }
});

test("ESM与CJS扩展分别映射mts和cts，不错误解析为同名ts", () => {
  const f = fixture({ "main.mts": 'import { esm } from "./helper.mjs";\nimport { cjs } from "./legacy.cjs";\nesm(); cjs();',
    "helper.mts": "export function esm() { return 1; }", "legacy.cts": "export function cjs() { return 2; }", "helper.ts": "export function esm() { return 3; }" });
  try {
    const calls = relationships(buildCodeGraph(f.index, f.cfg)).filter((e) => e.kind === "calls");
    assert.deepEqual(calls.map((e) => e.to.file).sort(), ["root/helper.mts", "root/legacy.cts"]);
  } finally { f.cleanup(); }
});
