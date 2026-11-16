/**
 * Python 深度解析验收：真实隔离解释器只运行工具助手，目标源码始终作为文本。
 * 每个样例包含可绑定的正例与必须拒绝的相似反例，避免“只要有图就算成功”。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PYTHON_SEMANTIC } from "./language-providers/python-semantic";
import { parseProjectConfig } from "./config";
import { parseSemanticConfig } from "./semantic-config";
import { hash } from "./paths";
import { buildProjectIndex } from "./index";
import { inspectSemanticGraph, resolveSemanticGraph, semanticNeighbors } from "./semantic-service";
import { semanticEdgeId, semanticNodeId } from "./semantic-protocol";
import { semanticRangeText } from "./semantic-source";
import type { SourceFile } from "./types";
import type { SemanticGraph } from "./semantic-types";

/** 文件工厂只生成索引值对象，不让测试调用路径不明的项目程序。 */
function source(name: string, text: string, repo = "root"): SourceFile {
  return { id: `${repo}/${name}`, repo, path: name, text, hash: hash(text), bytes: Buffer.byteLength(text),
    language: "Python", kind: "code", truncated: false, symbols: [], imports: [] };
}

async function analyze(files: SourceFile[], sourceRoots = ["."], maxNodes = 200, maxEdges = 400) {
  return PYTHON_SEMANTIC.analyze({ projectId: "python-test-material", files,
    config: parseSemanticConfig({ enabled: true, providers: ["python"], python: { sourceRoots } })!,
    limits: { maxNodes, maxEdges } }, {});
}

/** 临时文件全部处于已知前缀目录，清理前重新验证其归属。 */
async function fixture(action: (root: string) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "semantic-python-"));
  try { await action(root); }
  finally {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("semantic-python-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test("Python 静态导入别名、相对包导入和同名函数连接到实际声明", async () => {
  const files = [source("pkg/__init__.py", ""), source("pkg/helper.py", "def same():\n    return 1\n"),
    source("other.py", "def same():\n    return 2\n"), source("pkg/app.py", "from .helper import same as selected\ndef use():\n    return selected()\n")];
  const result = await analyze(files);
  const call = result.edges.find(edge => edge.kind === "calls")!;
  assert.equal(call.resolution, "static-binding");
  assert.equal(result.nodes.find(node => node.id === call.to)!.source.fileId, "root/pkg/helper.py");
  assert.equal(semanticRangeText(files[3]!, call.origin), "selected()");
});

test("Python 参数、赋值、循环、global和闭包遮蔽不会误连同名外部函数", async () => {
  const result = await analyze([source("app.py", [
    "def work(): return 1", "def by_parameter(work): return work()", "def by_assignment():",
    "    work = lambda: 2", "    return work()", "def by_loop():", "    for work in []: work()",
    "def outer():", "    def local(): return 3", "    def inner(): return local()", "    return inner()",
  ].join("\n"))]);
  const calls = result.edges.filter(edge => edge.kind === "calls");
  assert.deepEqual(calls.map(edge => result.nodes.find(node => node.id === edge.to)!.name).sort(), ["inner", "local"]);
  assert.ok(result.unresolved.length >= 3);
  const global = await analyze([source("app.py", "def work(): return 1\ndef mutate():\n    global work\n    work = unknown\ndef run(): return work()\n")]);
  assert.equal(global.edges.filter(edge => edge.kind === "calls").length, 0);
});

test("Python 装饰器和猴子补丁不获得确定调用资格，受限self只给候选分派", async () => {
  const result = await analyze([source("app.py", ["def wrapper(fn): return fn", "@wrapper", "def changed(): return 1",
    "class Service:", "    def method(self): return 2", "    def use(self): return self.method()", "def run(): return changed()"].join("\n"))]);
  const calls = result.edges.filter(edge => edge.kind === "calls");
  assert.equal(calls.length, 1); assert.equal(calls[0]!.resolution, "possible-dispatch");
  assert.equal(result.nodes.find(node => node.id === calls[0]!.to)!.name, "method");
  const patched = await analyze([source("helper.py", "def go(): return 1\n"),
    source("app.py", "import helper\nhelper.go = replacement\ndef run(): return helper.go()\n")]);
  assert.equal(patched.edges.filter(edge => edge.kind === "calls").length, 0);
});

test("Python builtin staticmethod被同名定义遮蔽时不能继续当成静态声明", async () => {
  const normal = await analyze([source("app.py", "class Service:\n    @staticmethod\n    def go(): return 1\ndef run(): return Service.go()\n")]);
  assert.equal(normal.edges.find(edge => edge.kind === "calls")!.resolution, "static-binding");
  const shadowed = await analyze([source("app.py", "def staticmethod(f): return replacement\nclass Service:\n    @staticmethod\n    def go(): return 1\ndef run(): return Service.go()\n")]);
  assert.equal(shadowed.edges.filter(edge => edge.kind === "calls").length, 0);
});

test("Python 语法错误、未知namespace和重复模块保留覆盖缺口，零节点预算不伪造声明", async () => {
  const malformed = await analyze([source("bad.py", "def broken(:\n    return 1")]);
  assert.equal(malformed.files[0]!.status, "parse-error");
  const missingPackage = await analyze([source("pkg/helper.py", "def go(): return 1\n"), source("app.py", "from pkg.helper import go\ngo()\n")]);
  assert.equal(missingPackage.edges.filter(edge => edge.kind === "calls").length, 0);
  assert.ok(missingPackage.files.some(file => file.status === "partial"));
  const duplicate = await analyze([source("src/a.py", "def go():return 1"), source("a.py", "def go():return 2"),
    source("app.py", "import a\na.go()")], [".", "src"]);
  assert.ok(duplicate.files.some(file => file.status === "partial"));
  const zero = await analyze([source("app.py", "def go():return 1\ngo()")], ["."], 0, 0);
  assert.equal(zero.nodes.length, 0); assert.equal(zero.edges.length, 0); assert.equal(zero.files[0]!.status, "partial");
});

test("Python UTF-8列转换为UTF-16，中文及emoji前缀不会错位", async () => {
  const file = source("中文.py", "def 函数(): return 1\r\ndef 使用():\r\n    标记 = '🙂'; return 函数()\r\n");
  const result = await analyze([file]);
  const call = result.edges.find(edge => edge.kind === "calls")!;
  assert.equal(semanticRangeText(file, call.origin), "函数()");
  assert.equal(call.origin.startLine, 3);
});

test("Python 类型存根与包属性遮蔽不被误用为实现，字符串特殊分隔符不改变AST行号", async () => {
  const stub = await analyze([source("helper.pyi", "def go() -> int: ...\n"), source("app.py", "from helper import go\ngo()\n")]);
  assert.equal(stub.edges.filter(edge => edge.kind === "calls").length, 0);
  const shadowed = await analyze([source("pkg/__init__.py", "from . import sub\nsub = None\n"),
    source("pkg/sub.py", "def go():return 1\n"), source("app.py", "from pkg import sub\nsub.go()\n")]);
  assert.equal(shadowed.edges.filter(edge => edge.kind === "calls").length, 0);
  const unicode = source("app.py", "def go():return 1\ntext = 'a\u2028b'; go()\n");
  const result = await analyze([unicode]);
  assert.equal(semanticRangeText(unicode, result.edges.find(edge => edge.kind === "calls")!.origin), "go()");
});

test("Python隔离助手不执行顶层代码、不读取磁盘模块、不生成pyc，热缓存与只读检查保留字节", async () => fixture(async directory => {
  const root = path.join(directory, "source"); fs.mkdirSync(root);
  const marker = path.join(directory, "executed.txt");
  fs.writeFileSync(path.join(root, "app.py"), `open(${JSON.stringify(marker)}, 'w').write('bad')\nfrom hidden import go\ndef run(): return go()\n`);
  fs.writeFileSync(path.join(root, "hidden.py"), "def go(): return 1\n");
  const cfg = parseProjectConfig({ root, output: path.join(directory, "out"), exclude: ["hidden.py"],
    semanticAnalysis: { enabled: true, providers: ["python"] } });
  const index = await buildProjectIndex(cfg), read = inspectSemanticGraph(index, cfg);
  assert.equal(fs.existsSync(marker), false); assert.equal(fs.existsSync(path.join(root, "__pycache__")), false);
  assert.equal(read.status, "current");
  assert.equal(read.graph!.edges.filter(edge => edge.kind === "calls").length, 0);
  const pointer = path.join(cfg.output, "graph/semantic/last-attempt.json"), before = fs.readFileSync(pointer);
  const hot = await resolveSemanticGraph(index, cfg, async () => {});
  assert.equal(hot.basisHash, read.graph!.basisHash); assert.deepEqual(fs.readFileSync(pointer), before);
}));

test("语义缓存伪造覆盖、语言、来源片段或作用域即使更新文件摘要也会被拒绝", async () => fixture(async directory => {
  const root = path.join(directory, "source"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "app.py"), "def go(): return 1\ndef run():return go()\nmissing()\n");
  const cfg = parseProjectConfig({ root, output: path.join(directory, "out"), semanticAnalysis: { enabled: true, providers: ["python"] } });
  const index = await buildProjectIndex(cfg);
  const base = inspectSemanticGraph(index, cfg).graph!;
  const dir = path.join(cfg.output, "graph/semantic"), pointerFile = path.join(dir, "last-attempt.json");
  const pointer = JSON.parse(fs.readFileSync(pointerFile, "utf8")) as { relative: string; sha256: string };
  const graphFile = path.join(dir, pointer.relative);
  const changes: ((graph: SemanticGraph) => void)[] = [
    graph => { graph.files[0]!.status = "disabled"; },
    graph => { graph.files[0]!.providerId = "java-jdk-semantic"; },
    graph => { graph.unresolved[0]!.expressionHash = "0".repeat(64); },
    graph => { const node = graph.nodes.find(node => node.kind === "function")!; node.language = "java"; node.id = semanticNodeId(graph.projectId, node); },
    graph => { const edge = graph.edges.find(edge => edge.kind === "calls")!; edge.origin.endColumn = 10000; edge.id = semanticEdgeId(edge); },
  ];
  for (const change of changes) {
    const forged = structuredClone(base); change(forged);
    const text = JSON.stringify(forged); fs.writeFileSync(graphFile, text);
    fs.writeFileSync(pointerFile, JSON.stringify({ ...pointer, sha256: hash(text) }));
    assert.equal(inspectSemanticGraph(index, cfg).status, "invalid");
  }
  const hints = semanticNeighbors(base, ["root/app.py"], 1, 8);
  assert.equal(hints.hints.length, 0);
}));

/** 列出语义图目录和产物清单里的全部文件，用来确认重复索引没有新增副本。 */
function semanticFiles(output: string): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    if (!fs.existsSync(directory)) return;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) walk(target); else found.push(path.relative(output, target).split(path.sep).join("/"));
    }
  };
  walk(path.join(output, "graph/semantic")); walk(path.join(output, "storage/artifacts"));
  return found.sort();
}

test("输入与工具未变的确定性partial图直接复用，不重跑助手也不新增副本；源码变化后重新分析", async () => fixture(async directory => {
  const root = path.join(directory, "source"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "good.py"), "def go(): return 1\ndef run(): return go()\n");
  fs.writeFileSync(path.join(root, "bad.py"), "def broken(:\n    pass\n");
  const cfg = parseProjectConfig({ root, output: path.join(directory, "out"), semanticAnalysis: { enabled: true, providers: ["python"] } });
  const index = await buildProjectIndex(cfg), first = inspectSemanticGraph(index, cfg);
  assert.equal(first.status, "current"); assert.equal(first.graph!.status, "partial");
  assert.ok(first.graph!.files.some(file => file.status === "parse-error"));
  assert.ok(!first.graph!.files.some(file => ["tool-unavailable", "timeout", "failed"].includes(file.status)));
  const files = semanticFiles(cfg.output), pointer = path.join(cfg.output, "graph/semantic/last-attempt.json"), before = fs.readFileSync(pointer);
  assert.equal(files.filter(file => file.endsWith("/graph.json")).length, 1);

  // index 带显式重试标记；语法错误这类缺口重跑结果不变，应直接使用已发布的图。
  const again = await buildProjectIndex(cfg);
  assert.deepEqual(semanticFiles(cfg.output), files); assert.deepEqual(fs.readFileSync(pointer), before);
  let verified = 0;
  const reused = await resolveSemanticGraph(again, cfg, async () => { verified++; }, { retryIncomplete: true });
  assert.equal(reused.basisHash, first.graph!.basisHash); assert.equal(reused.status, "partial"); assert.equal(verified, 1);
  assert.deepEqual(semanticFiles(cfg.output), files);
  // 复用缓存前仍执行调用方的实时来源复核，复核失败不返回旧图。
  await assert.rejects(() => resolveSemanticGraph(again, cfg, async () => { throw new Error("source changed"); }, { retryIncomplete: true }), /source changed/);

  // strict 下首次分析保留失败图并拒绝；再次运行命中同一缓存仍然拒绝，且不再存第二份。
  const strict = { ...cfg, semanticAnalysis: { ...cfg.semanticAnalysis!, strict: true } };
  await assert.rejects(() => resolveSemanticGraph(again, strict, async () => {}, { retryIncomplete: true }), /严格/);
  const strictFiles = semanticFiles(cfg.output);
  assert.equal(strictFiles.filter(file => file.endsWith("/graph.json")).length, 2);
  await assert.rejects(() => resolveSemanticGraph(again, strict, async () => {}, { retryIncomplete: true }), /严格/);
  assert.deepEqual(semanticFiles(cfg.output), strictFiles);

  // 源码修复后输入摘要变化，必须重新分析并得到完整图。
  fs.writeFileSync(path.join(root, "bad.py"), "def fixed():\n    return 2\n");
  const repaired = await buildProjectIndex(cfg), current = inspectSemanticGraph(repaired, cfg);
  assert.equal(current.status, "current"); assert.equal(current.graph!.status, "complete");
  assert.equal(semanticFiles(cfg.output).filter(file => file.endsWith("/graph.json")).length, 3);
}));

test("工具不可用属于瞬时缺口：每次显式重试都重新探测，结果字节相同时沿用原文件；工具恢复后重新分析", async () => fixture(async directory => {
  const root = path.join(directory, "source"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "app.py"), "def go(): return 1\ndef run(): return go()\n");
  const raw = { root, output: path.join(directory, "out"), semanticAnalysis: { enabled: true, providers: ["python"] } };
  const missing = parseProjectConfig({ ...raw, semanticAnalysis: { ...raw.semanticAnalysis, python: { pythonExe: path.join(directory, "no-python.exe") } } });
  const index = await buildProjectIndex(missing), first = inspectSemanticGraph(index, missing);
  assert.equal(first.graph!.status, "partial");
  assert.ok(first.graph!.files.some(file => file.status === "tool-unavailable"));
  const files = semanticFiles(missing.output), pointer = path.join(missing.output, "graph/semantic/last-attempt.json"), before = fs.readFileSync(pointer);
  assert.equal(files.filter(file => file.endsWith("/graph.json")).length, 1);
  for (let attempt = 0; attempt < 2; attempt++) {
    const retried = await buildProjectIndex(missing);
    assert.equal(inspectSemanticGraph(retried, missing).graph!.status, "partial");
    assert.deepEqual(semanticFiles(missing.output), files); assert.deepEqual(fs.readFileSync(pointer), before);
  }
  // 换回可用解释器：配置进入输入摘要，旧的不可用结果不会被沿用。
  const available = parseProjectConfig(raw), recovered = await buildProjectIndex(available);
  const current = inspectSemanticGraph(recovered, available);
  assert.equal(current.status, "current"); assert.equal(current.graph!.status, "complete");
  assert.ok(current.graph!.edges.some(edge => edge.kind === "calls"));
}));
