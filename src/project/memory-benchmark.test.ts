/**
 * E4b-R1 准备协议验收。所有“真实来源”和人工身份都是显式测试假数据，不计入真实效果。
 * Java 对照：值对象反例、文件 Repository 集成、CLI 黑盒和原生请求协议对照。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import { spawnSync } from "node:child_process";
import { hash } from "./paths";
import { parseBenchmarkDataset, parseBenchmarkGold, parseBenchmarkProvider } from "./memory-benchmark-data";
import { initMemoryBenchmark, inspectMemoryBenchmark, annotateMemoryBenchmark } from "./memory-benchmark-package";
import { compileBenchmarkInputs, planMemoryBenchmark, inspectMemoryBenchmarkPlan } from "./memory-benchmark-plan";
import { BENCHMARK_MAX_BYTES, BENCHMARK_MAX_FILES, benchmarkInventory, benchmarkApplicationInventory } from "./memory-benchmark-storage";
import { embedTexts } from "./embeddings";
import type { BenchmarkDataset, BenchmarkGold, BenchmarkProvider } from "./memory-benchmark-types";

/** 测试清理仅限本函数创建的临时目录，断言绝对父路径与前缀后才允许递归移除。 */
async function temporary(action: (directory: string) => void | Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e4b-r1-"));
  try { await action(directory); }
  finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("memory-e4b-r1-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function writeJson(directory: string, name: string, value: unknown): void {
  fs.writeFileSync(path.join(directory, name), JSON.stringify(value, null, 2));
}
function readJson<T>(directory: string, name: string): T {
  return JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) as T;
}
function snapshot(directory: string) {
  return benchmarkInventory(directory).files.map(file => [file, hash(fs.readFileSync(path.join(directory, file))), fs.statSync(path.join(directory, file)).mtimeMs]);
}
const ref = (id: number, kind = "K") => `${kind}:${id.toString(16).padStart(24, "0")}:1`;
const sourceText = "def eligible(amount):\n    return amount <= 100\n# PRIVATE_SOURCE_MARKER\n";

test("应用源码盘点独立于评测资料容量，历史解析器构建不耗尽原1024项资料限制", () => temporary(directory => {
  const application = path.join(directory, "application"); fs.mkdirSync(path.join(application, "parsers/java/old-build"), { recursive: true });
  fs.mkdirSync(path.join(application, "project")); fs.writeFileSync(path.join(application, "project/cli.js"), "// runtime");
  for (let i = 0; i < 1100; i++) fs.writeFileSync(path.join(application, "parsers/java/old-build", `${i}.class`), "synthetic");
  assert.deepEqual(benchmarkApplicationInventory(application, true).files, ["project/cli.js"]);
  assert.throws(() => benchmarkInventory(application), /扫描预算/); // 原资料管线不能借应用例外绕过限制。
  assert.equal(benchmarkApplicationInventory(application, false).files.length, 1101);
  const original = path.join(application, "parsers"), held = path.join(directory, "held"); fs.renameSync(original, held); fs.symlinkSync(held, original, process.platform === "win32" ? "junction" : "dir");
  try { assert.throws(() => benchmarkApplicationInventory(application, true), /链接/); } finally { fs.unlinkSync(original); }
}));

/** 用结构完整的测试声明覆盖准备路径；没有模型或真实人工标注参与。 */
function fixture(directory: string, count = 2): string {
  const root = path.join(directory, "dataset");
  initMemoryBenchmark({ output: root });
  fs.mkdirSync(path.join(root, "sources", "api"), { recursive: true });
  fs.writeFileSync(path.join(root, "sources", "api", "refund.py"), sourceText);
  const dataset: BenchmarkDataset = {
    version: 1, kind: "memory-benchmark", origin: "redacted-real", projectId: "test-project", title: "仅限自动化测试", author: "test-author",
    permission: { localUse: true, externalEmbeddingUse: false, reviewedBy: "test-owner", reviewedAt: "2026-11-04T00:00:00.000Z", note: "测试模拟使用声明，非真实资料" },
    repositories: ["api", "worker"],
    sources: [{ id: "refund", repository: "api", path: "refund.py", file: "sources/api/refund.py", sha256: hash(sourceText) }],
    memories: Array.from({ length: count }, (_, index) => ({ reference: ref(index + 1), title: `规则 ${index + 1}`,
      text: `退款边界 ${index + 1}: \"quote\"\\path\n条件与反例😀`, repositories: ["api"], decision: "accepted" as const, lifecycle: "active" as const,
      evidence: [{ sourceId: "refund", sha256: hash(sourceText), startLine: 1, endLine: 2 }] })),
    tasks: [{ id: "refund-question", query: "退款阈值与条件是什么？\n请引用来源。", kind: "ask", repositories: ["api"], mode: "enforce", contextChars: 6000, originNote: "纯测试资料，非真实业务任务" }],
  };
  writeJson(root, "dataset.json", dataset);
  const provider: BenchmarkProvider = { version: 1, kind: "embedding-preparation", scope: "local-only",
    embedding: { type: "openai-compatible", baseUrl: "http://127.0.0.1:1/v1", model: "test-embedding", timeoutMs: 1000, apiKeyEnv: "E4B_TEST_UNUSED_KEY" },
    budget: { repetitions: 1, maxRequests: 1000, maxInputBytes: 10000000, maxRequestBodyBytes: 1000000 } };
  writeJson(root, "provider.json", provider);
  reviewFixture(root, path.join(directory, "annotations.json"));
  return root;
}

/** 模拟独立人工已填写工作单，标签写死于测试数据，不从资格或排名函数计算。 */
function reviewFixture(root: string, output: string): void {
  const gold = annotateMemoryBenchmark({ dataset: root, output });
  gold.method = "independent-human";
  gold.annotator = "test-independent-reviewer";
  gold.reviewedAt = "2026-11-04T01:00:00.000Z";
  gold.note = "固定测试标签，不是真实人审";
  for (const task of gold.tasks) {
    task.expectedAnswer = "PRIVATE_GOLD_ANSWER_MARKER";
    for (const memory of task.memories) Object.assign(memory, { baseAllowed: true, scenario: "matched", eligible: true, relevant: true, rationale: "人工工作单测试值" });
  }
  writeJson(root, "gold.json", gold);
}

function plan(root: string, output: string) {
  return planMemoryBenchmark({ dataset: root, expectedHash: inspectMemoryBenchmark(root).datasetHash, output });
}

test("E4b init creates an exclusive incomplete draft and inspect is read-only", async () => temporary(directory => {
  const root = path.join(directory, "draft"), result = initMemoryBenchmark({ output: root }), before = snapshot(root);
  assert.equal(result.ready, false);
  assert.equal(result.dataset.origin, "unverified");
  assert.equal(result.provider.embedding, null);
  assert.equal(result.gold.method, "unreviewed");
  assert.ok(result.issues.length > 5);
  assert.deepEqual(inspectMemoryBenchmark(root).datasetHash, result.datasetHash);
  assert.deepEqual(snapshot(root), before);
  assert.throws(() => initMemoryBenchmark({ output: root }));
  assert.deepEqual(snapshot(root), before);
}));

test("E4b annotate creates every task-memory cell as null and never replaces input or existing output", async () => temporary(directory => {
  const root = fixture(directory), before = snapshot(root), output = path.join(directory, "blank.json");
  const result = annotateMemoryBenchmark({ dataset: root, output });
  assert.equal(result.method, "unreviewed");
  assert.equal(result.annotator, null);
  assert.equal(result.tasks[0]!.expectedAnswer, null);
  assert.equal(result.tasks[0]!.memories.length, 2);
  for (const row of result.tasks[0]!.memories) assert.deepEqual(Object.values(row).slice(1), [null, null, null, null, null]);
  assert.deepEqual(snapshot(root), before);
  assert.throws(() => annotateMemoryBenchmark({ dataset: root, output }));
  assert.throws(() => annotateMemoryBenchmark({ dataset: root, output: path.join(root, "new.json") }));
}));

test("E4b changed tasks can be reannotated without trusting stale or malformed old Gold", async () => temporary(directory => {
  const root = fixture(directory), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  dataset.tasks[0]!.id = "new-task";
  dataset.memories.pop();
  writeJson(root, "dataset.json", dataset);
  assert.throws(() => inspectMemoryBenchmark(root));
  fs.writeFileSync(path.join(root, "gold.json"), "malformed old labels");
  fs.writeFileSync(path.join(root, "provider.json"), "provider temporarily being edited");
  const result = annotateMemoryBenchmark({ dataset: root, output: path.join(directory, "new-labels.json") });
  assert.equal(result.tasks[0]!.taskId, "new-task");
  assert.equal(result.tasks[0]!.memories.length, 1);
  assert.equal(result.tasks[0]!.memories[0]!.eligible, null);
}));

test("E4b readiness requires independent complete labels and an exact material hash", async () => temporary(directory => {
  const root = fixture(directory);
  assert.equal(inspectMemoryBenchmark(root).ready, true);
  const gold = readJson<BenchmarkGold>(root, "gold.json");
  gold.tasks[0]!.memories[0]!.relevant = null;
  writeJson(root, "gold.json", gold);
  assert.equal(inspectMemoryBenchmark(root).ready, false);
  assert.throws(() => plan(root, path.join(directory, "incomplete")));
  assert.equal(fs.existsSync(path.join(directory, "incomplete")), false);
  gold.tasks[0]!.memories[0]!.relevant = true;
  gold.materialHash = "0".repeat(64);
  writeJson(root, "gold.json", gold);
  assert.ok(inspectMemoryBenchmark(root).issues.some(issue => issue.includes("Gold")));
  gold.annotator = "test-author";
  assert.throws(() => parseBenchmarkGold(gold, readJson(root, "dataset.json")), /独立/);
}));

test("E4b Gold labels and expected answers never decide embedding inputs", async () => temporary(directory => {
  const root = fixture(directory), original = inspectMemoryBenchmark(root);
  const inputs = compileBenchmarkInputs(original), gold = readJson<BenchmarkGold>(root, "gold.json");
  for (const row of gold.tasks[0]!.memories) Object.assign(row, { baseAllowed: false, scenario: "blocked", eligible: false, relevant: false, rationale: "独立反例标签" });
  gold.tasks[0]!.expectedAnswer = "CHANGED_PRIVATE_GOLD_MARKER";
  writeJson(root, "gold.json", gold);
  const updated = inspectMemoryBenchmark(root);
  assert.equal(updated.ready, true);
  assert.notEqual(updated.datasetHash, original.datasetHash);
  assert.equal(updated.materialHash, original.materialHash);
  assert.deepEqual(compileBenchmarkInputs(updated), inputs);
  const result = plan(root, path.join(directory, "plan"));
  const manifest = fs.readFileSync(path.join(result.directory, "inputs.json"), "utf8");
  for (const text of ["PRIVATE_SOURCE_MARKER", "PRIVATE_GOLD", "退款边界", updated.dataset.tasks[0]!.query]) assert.equal(manifest.includes(text), false);
}));

test("E4b input upper bound excludes rejected, archived, stale and incomplete repository scope", async () => temporary(directory => {
  const root = fixture(directory, 6), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  dataset.memories[1]!.decision = "candidate";
  dataset.memories[2]!.decision = "rejected";
  dataset.memories[3]!.lifecycle = "archived";
  dataset.memories[4]!.evidence[0]!.sha256 = "0".repeat(64);
  dataset.memories[5]!.reference = ref(6, "X");
  dataset.memories[5]!.repositories = ["api", "worker"];
  writeJson(root, "dataset.json", dataset);
  reviewFixture(root, path.join(directory, "reannotated.json"));
  const inputs = compileBenchmarkInputs(inspectMemoryBenchmark(root));
  assert.deepEqual(inputs.tasks[0]!.candidates.map(item => item.reference), [ref(1)]);
  assert.deepEqual(inputs.tasks[0]!.excluded.map(item => item.reasons), [["not-accepted"], ["not-accepted"], ["archived"], ["stale-evidence"], ["outside-task-scope"]]);
  dataset.tasks[0]!.repositories.push("worker");
  const broader = compileBenchmarkInputs({ ...inspectMemoryBenchmark(root), dataset });
  assert.deepEqual(broader.tasks[0]!.candidates.map(item => item.reference), [ref(1), ref(6, "X")]);
}));

test("E4b all-excluded task produces no query request but keeps the task in every arm", async () => temporary(directory => {
  const root = fixture(directory), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  for (const memory of dataset.memories) memory.decision = "rejected";
  writeJson(root, "dataset.json", dataset);
  reviewFixture(root, path.join(directory, "reannotated.json"));
  const result = plan(root, path.join(directory, "plan"));
  assert.equal(result.plan.totals.maxRequests, 0);
  assert.equal(result.plan.totals.maxInputBytes, 0);
  assert.equal(result.plan.totals.observations, 4);
  assert.deepEqual(result.inputs.tasks[0]!.batches, []);
}));

test("E4b budgets count all three real arms, repetitions and escaped UTF-8 JSON bytes", async () => temporary(directory => {
  const root = fixture(directory, 17), provider = readJson<BenchmarkProvider>(root, "provider.json");
  provider.budget.repetitions = 2;
  writeJson(root, "provider.json", provider);
  const input = inspectMemoryBenchmark(root), result = plan(root, path.join(directory, "plan"));
  assert.equal(result.inputs.tasks[0]!.batches.length, 2);
  assert.deepEqual(result.inputs.tasks[0]!.batches.map(batch => batch.inputs.length), [16, 2]);
  assert.equal(result.plan.totals.maxRequests, 12);
  assert.equal(result.plan.totals.observations, 8);
  const actualInputBytes = [input.dataset.tasks[0]!.query, ...input.dataset.memories.map(memory => memory.text)].reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.equal(result.plan.totals.maxInputBytes, actualInputBytes * 6);
  assert.equal(result.plan.arms[0]!.maxRequests, 0);
  assert.equal(result.plan.arms[1]!.maxRequests, result.plan.arms[2]!.maxRequests);
  assert.ok(result.inputs.tasks[0]!.batches[0]!.bodyBytes > result.inputs.tasks[0]!.batches[0]!.inputBytes);
  assert.ok(Object.values(result.plan.notMeasured).every(value => value === null));
}));

for (const [key, value] of [["maxRequests", 1], ["maxInputBytes", 1], ["maxRequestBodyBytes", 1]] as const) {
  test(`E4b ${key} is enforced before output is created`, async () => temporary(directory => {
    const root = fixture(directory), provider = readJson<BenchmarkProvider>(root, "provider.json");
    provider.budget[key] = value;
    writeJson(root, "provider.json", provider);
    const output = path.join(directory, "refused");
    assert.throws(() => plan(root, output), /预算不足/);
    assert.equal(fs.existsSync(output), false);
  }));
}

test("E4b single-request budget stays conservative when later gates compact long inputs into one batch", async () => temporary(directory => {
  const root = fixture(directory, 32), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  for (const [index, memory] of dataset.memories.entries()) memory.text = index % 2 === 0 ? "长正文\\\"\n".repeat(500) : "short";
  writeJson(root, "dataset.json", dataset);
  reviewFixture(root, path.join(directory, "reannotated.json"));
  const input = inspectMemoryBenchmark(root), manifest = compileBenchmarkInputs(input);
  const consecutiveMaximum = Math.max(...manifest.tasks[0]!.batches.map(batch => batch.bodyBytes));
  assert.ok(manifest.tasks[0]!.maxRequestBodyBytes > consecutiveMaximum);
  const provider = readJson<BenchmarkProvider>(root, "provider.json");
  provider.budget.maxRequestBodyBytes = consecutiveMaximum;
  writeJson(root, "provider.json", provider);
  const output = path.join(directory, "unsafe-budget");
  assert.throws(() => plan(root, output), /请求体预算不足/);
  assert.equal(fs.existsSync(output), false);
}));

test("E4b plan and sealed data are immutable, self-contained and read-only when inspected", async () => temporary(directory => {
  const root = fixture(directory), before = snapshot(root), result = plan(root, path.join(directory, "plan"));
  assert.equal(result.plan.execution, "not-authorized");
  assert.equal(hash(fs.readFileSync(path.join(result.directory, "plan.json"))), result.planHash);
  const saved = snapshot(result.directory);
  assert.equal(inspectMemoryBenchmarkPlan({ plan: result.directory, expectedHash: result.planHash }).planHash, result.planHash);
  assert.deepEqual(snapshot(result.directory), saved);
  assert.deepEqual(snapshot(root), before);
  assert.throws(() => plan(root, result.directory));
  assert.deepEqual(snapshot(result.directory), saved);
  fs.appendFileSync(path.join(root, "sources", "api", "refund.py"), "# changed original\n");
  assert.equal(inspectMemoryBenchmarkPlan({ plan: result.directory, expectedHash: result.planHash }).status, "prepared");
}));

test("E4b exact datasetHash binds whitespace and cannot be rebound before plan creation", async () => temporary(directory => {
  const root = fixture(directory), expectedHash = inspectMemoryBenchmark(root).datasetHash, output = path.join(directory, "plan");
  fs.appendFileSync(path.join(root, "gold.json"), "\n");
  assert.throws(() => planMemoryBenchmark({ dataset: root, expectedHash, output }), /datasetHash/);
  assert.equal(fs.existsSync(output), false);
}));

for (const file of ["plan.json", "inputs.json", "dataset/gold.json", "dataset/provider.json", "dataset/sources/api/refund.py"]) {
  test(`E4b rejects changed bytes in ${file}`, async () => temporary(directory => {
    const root = fixture(directory), result = plan(root, path.join(directory, "plan"));
    fs.appendFileSync(path.join(result.directory, file), "\n");
    assert.throws(() => inspectMemoryBenchmarkPlan({ plan: result.directory, expectedHash: result.planHash }));
  }));
}

test("E4b even a newly supplied digest cannot bless forged protocol or budget fields", async () => temporary(directory => {
  const root = fixture(directory), result = plan(root, path.join(directory, "plan"));
  for (const mutate of [(record: typeof result.plan) => { record.protocol.node = "v0.0.0"; },
    (record: typeof result.plan) => { record.totals.maxRequests = 0; }]) {
    const record = structuredClone(result.plan);
    mutate(record);
    writeJson(result.directory, "plan.json", record);
    const expectedHash = hash(fs.readFileSync(path.join(result.directory, "plan.json")));
    assert.throws(() => inspectMemoryBenchmarkPlan({ plan: result.directory, expectedHash }), /协议不一致/);
  }
}));

for (const point of ["afterSnapshot", "beforePublish"] as const) {
  test(`E4b changes at ${point} leave no published plan`, async () => temporary(directory => {
    const root = fixture(directory), output = path.join(directory, "plan"), expectedHash = inspectMemoryBenchmark(root).datasetHash;
    assert.throws(() => planMemoryBenchmark({ dataset: root, output, expectedHash }, {
      [point]: () => fs.appendFileSync(path.join(root, "gold.json"), "\n"),
    }), /封存期间变化/);
    assert.equal(fs.existsSync(path.join(output, "plan.json")), false);
  }));
}

test("E4b plan rejects enclosing, nested and existing output paths", async () => temporary(directory => {
  const root = fixture(directory), before = snapshot(root);
  for (const output of [root, directory, path.join(root, "plan")]) assert.throws(() => plan(root, output), /互相包含/);
  assert.deepEqual(snapshot(root), before);
}));

test("E4b provider scope requires explicit external use and rejects secret fields or local proxies", async () => temporary(directory => {
  const root = fixture(directory), provider = readJson<BenchmarkProvider>(root, "provider.json");
  assert.throws(() => parseBenchmarkProvider({ ...provider, embedding: { ...provider.embedding, apiKey: "SECRET_MARKER" } }));
  assert.throws(() => parseBenchmarkProvider({ ...provider, embedding: { ...provider.embedding, baseUrl: "https://example.invalid/v1" } }), /回环/);
  assert.throws(() => parseBenchmarkProvider({ ...provider, embedding: { ...provider.embedding, proxyEnv: "PROXY" } }), /代理/);
  provider.scope = "external-redacted";
  provider.embedding!.baseUrl = "https://example.invalid/v1";
  writeJson(root, "provider.json", provider);
  assert.equal(inspectMemoryBenchmark(root).ready, false);
  const output = path.join(directory, "refused");
  assert.throws(() => plan(root, output));
  assert.equal(fs.existsSync(output), false);
  const dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  dataset.permission.externalEmbeddingUse = true;
  writeJson(root, "dataset.json", dataset);
  reviewFixture(root, path.join(directory, "external-labels.json"));
  assert.equal(plan(root, path.join(directory, "external-plan")).status, "prepared");
}));

test("E4b strict data rejects unknown fields, aliases, paths, excluded files and malformed Unicode", async () => temporary(directory => {
  const root = fixture(directory), input = readJson<BenchmarkDataset>(root, "dataset.json");
  assert.throws(() => parseBenchmarkDataset({ ...input, run: true }));
  for (const invalid of ["../outside.py", "/root.py", "a\\b.py", "a:stream", ".env", "CON.py", "secret.key", "a/../b.py"]) {
    const dataset = structuredClone(input);
    dataset.sources[0]!.path = invalid;
    dataset.sources[0]!.file = `sources/api/${invalid}`;
    assert.throws(() => parseBenchmarkDataset(dataset));
  }
  const alias = structuredClone(input);
  alias.repositories.push("API");
  assert.throws(() => parseBenchmarkDataset(alias), /别名/);
  const unicode = structuredClone(input);
  unicode.memories[0]!.text = "bad\ud800";
  assert.throws(() => parseBenchmarkDataset(unicode));
  const duplicate = structuredClone(input);
  duplicate.sources.push({ ...duplicate.sources[0]!, id: "other", path: "REFUND.PY", file: "sources/api/REFUND.PY" });
  assert.throws(() => parseBenchmarkDataset(duplicate), /别名/);
}));

test("E4b Gold rejects duplicate cells, unknown revisions, impossible base labels and self-review", async () => temporary(directory => {
  const root = fixture(directory), dataset = readJson<BenchmarkDataset>(root, "dataset.json"), gold = readJson<BenchmarkGold>(root, "gold.json");
  for (const mutate of [(value: BenchmarkGold) => { value.tasks[0]!.memories.push(value.tasks[0]!.memories[0]!); },
    (value: BenchmarkGold) => { value.tasks[0]!.memories[0]!.reference = ref(999); },
    (value: BenchmarkGold) => { value.tasks[0]!.memories[0]!.baseAllowed = false; },
    (value: BenchmarkGold) => { value.annotator = dataset.author; }]) {
    const value = structuredClone(gold);
    mutate(value);
    assert.throws(() => parseBenchmarkGold(value, dataset));
  }
}));

test("E4b sources reject invalid UTF-8, binary text and invalid current line ranges", async () => temporary(directory => {
  const root = fixture(directory), source = path.join(root, "sources", "api", "refund.py"), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  dataset.sources[0]!.sha256 = null;
  writeJson(root, "dataset.json", dataset);
  for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from("binary\0text")]) {
    fs.writeFileSync(source, bytes);
    assert.throws(() => inspectMemoryBenchmark(root), /UTF-8/);
  }
  fs.writeFileSync(source, sourceText);
  dataset.sources[0]!.sha256 = hash(sourceText);
  dataset.memories[0]!.evidence[0]!.endLine = 100;
  writeJson(root, "dataset.json", dataset);
  assert.throws(() => inspectMemoryBenchmark(root), /行范围/);
}));

test("E4b supports a UTF-8 BOM while binding its original bytes", async () => temporary(directory => {
  const root = fixture(directory), before = inspectMemoryBenchmark(root);
  fs.writeFileSync(path.join(root, "provider.json"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), fs.readFileSync(path.join(root, "provider.json"))]));
  const after = inspectMemoryBenchmark(root);
  assert.equal(after.ready, true);
  assert.notEqual(before.datasetHash, after.datasetHash);
  assert.equal(before.materialHash, after.materialHash);
}));

test("E4b directories and undeclared files cannot hide inside sources", async () => temporary(directory => {
  const root = fixture(directory);
  fs.mkdirSync(path.join(root, "sources", "unknown-empty"));
  assert.throws(() => inspectMemoryBenchmark(root), /未知/);
}));

test("E4b bounded inventory counts empty directories and bounds aggregate bytes", async () => temporary(directory => {
  const root = fixture(directory);
  assert.throws(() => inspectMemoryBenchmark(root, 10));
  const oversized = path.join(directory, "large");
  fs.mkdirSync(oversized);
  for (let i = 0; i <= BENCHMARK_MAX_FILES; i++) fs.mkdirSync(path.join(oversized, `d${i}`));
  assert.throws(() => benchmarkInventory(oversized), /预算/);
  fs.writeFileSync(path.join(root, "README.md"), Buffer.alloc(BENCHMARK_MAX_BYTES));
  assert.throws(() => inspectMemoryBenchmark(root));
}));

test("E4b refuses junction or symlink source roots and output ancestors", async context => temporary(directory => {
  const root = fixture(directory), alias = path.join(directory, "alias");
  try { fs.symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir"); }
  catch (error) {
    if (["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) { context.skip("当前主机不能创建目录链接"); return; }
    throw error;
  }
  assert.throws(() => inspectMemoryBenchmark(alias), /链接/);
  assert.throws(() => initMemoryBenchmark({ output: path.join(alias, "draft") }), /链接/);
  assert.throws(() => annotateMemoryBenchmark({ dataset: root, output: path.join(alias, "outside.json") }), /链接/);
  assert.equal(fs.existsSync(path.join(root, "draft")), false);
}));

test("E4b mixed languages and unknown text all remain valid preparation sources", async () => temporary(directory => {
  const root = fixture(directory), dataset = readJson<BenchmarkDataset>(root, "dataset.json");
  for (const [index, name] of ["module.ts", "App.java", "service.go", "main.rs", "main.cpp", "Main.cs", "opaque.custom"].entries()) {
    const text = `// LANGUAGE_SOURCE_${index}\n`;
    fs.writeFileSync(path.join(root, "sources", "api", name), text);
    dataset.sources.push({ id: `source-${index}`, repository: "api", path: name, file: `sources/api/${name}`, sha256: hash(text) });
  }
  writeJson(root, "dataset.json", dataset);
  reviewFixture(root, path.join(directory, "mixed-labels.json"));
  const input = inspectMemoryBenchmark(root);
  assert.equal(input.sources.length, 8);
  assert.equal(input.sources.at(-1)!.language.language.id, "unknown");
  assert.equal(input.sources.at(-1)!.language.textEvidence, true);
  assert.equal(plan(root, path.join(directory, "plan")).status, "prepared");
}));

test("E4b refuses hard-linked sources even when the alias is outside the dataset", async context => temporary(directory => {
  const root = fixture(directory), source = path.join(root, "sources", "api", "refund.py");
  try { fs.linkSync(source, path.join(directory, "hard-link.py")); }
  catch (error) {
    if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) { context.skip("当前文件系统不能创建硬链接"); return; }
    throw error;
  }
  assert.throws(() => inspectMemoryBenchmark(root), /硬链接/);
}));

test("E4b request estimates match the actual native embedding client against a local protocol stub", async () => temporary(async directory => {
  const bodies: Buffer[] = [];
  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks);
    bodies.push(body);
    const data = JSON.parse(body.toString("utf8")) as { input: string[] };
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: data.input.map((_, index) => ({ index, embedding: [1, 0.5] })) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const root = fixture(directory, 17), provider = readJson<BenchmarkProvider>(root, "provider.json");
    provider.embedding!.baseUrl = `http://127.0.0.1:${address.port}/v1`;
    delete provider.embedding!.apiKeyEnv;
    writeJson(root, "provider.json", provider);
    const input = inspectMemoryBenchmark(root), planned = plan(root, path.join(directory, "plan"));
    assert.equal(bodies.length, 0, "preparation must never call the configured provider");
    await embedTexts(input.provider.embedding!, path.join(directory, "stub-vectors"),
      [input.dataset.tasks[0]!.query, ...input.dataset.memories.map(memory => memory.text)], "test-protocol-only");
    assert.equal(bodies.length, 2);
    assert.deepEqual(planned.inputs.tasks[0]!.batches.map(batch => [batch.bodyBytes, batch.bodyHash]), bodies.map(body => [body.length, hash(body)]));
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}));

function cli(args: string[]) {
  return spawnSync(process.execPath, [path.join(__dirname, "memory-benchmark-cli.js"), ...args], {
    encoding: "utf8", timeout: 15000, env: { ...process.env, E4B_TEST_UNUSED_KEY: "SECRET_VALUE_MUST_NOT_LEAK" },
  });
}

test("E4b CLI help, version and three shell completions work without dataset or credentials", () => {
  for (const args of [["--help"], ["plan", "--help"], ["--version"], ...["powershell", "bash", "zsh"].map(shell => ["completions", "--shell", shell])]) {
    const result = cli(args);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.length);
    assert.equal(result.stderr, "");
  }
});

test("E4b CLI enforces missing, unknown, duplicate, mismatched and unsupported run arguments", () => {
  for (const args of [[], ["run"], ["inspect"], ["init", "--output", "x", "--output", "y"], ["plan", "--config", "SECRET_ARGUMENT"],
    ["inspect", "--dataset", "x", "--output", "y"], ["--help", "--output", "x"], ["--help", "--version"], ["completions", "--shell", "fish"]]) {
    const result = cli(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes("SECRET_ARGUMENT"), false);
    assert.equal(result.stderr.includes("SECRET_VALUE_MUST_NOT_LEAK"), false);
  }
});

test("E4b CLI emits only JSON metadata with useful incomplete and successful exit codes", async () => temporary(directory => {
  const draft = path.join(directory, "draft"), initialized = cli(["init", "--output", draft]);
  assert.equal(initialized.status, 0, initialized.stderr);
  assert.equal(JSON.parse(initialized.stdout).ready, false);
  const incomplete = cli(["inspect", "--dataset", draft]);
  assert.equal(incomplete.status, 1);
  assert.equal(JSON.parse(incomplete.stdout).status, "incomplete");
  const root = fixture(directory), inspected = cli(["inspect", "--dataset", root]);
  assert.equal(inspected.status, 0, inspected.stderr);
  const datasetHash = JSON.parse(inspected.stdout).datasetHash as string, output = path.join(directory, "plan");
  const prepared = cli(["plan", "--dataset", root, "--expected-hash", datasetHash, "--output", output]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = JSON.parse(prepared.stdout);
  assert.equal(result.status, "prepared");
  assert.equal(cli(["inspect-plan", "--plan", output, "--expected-hash", result.planHash]).status, 0);
  for (const text of ["PRIVATE_SOURCE_MARKER", "PRIVATE_GOLD_ANSWER_MARKER", "SECRET_VALUE_MUST_NOT_LEAK"]) {
    assert.equal(inspected.stdout.includes(text), false);
    assert.equal(prepared.stdout.includes(text), false);
  }
}));
