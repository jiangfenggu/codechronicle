/**
 * R2 本地协议验收。临时原生项目、模拟 HTTP 及预先指定标签全部是测试材料。
 * 记忆先创建 candidate，再通过现有人工修订/审核接口产生接受记录；不计真实效果。
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import { spawnSync } from "node:child_process";
import { Git } from "../git";
import { hash } from "./paths";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, knowledgeId, knowledgeMemoryText, loadKnowledgeLedger, saveKnowledgeLedger, type KnowledgeDraft, type KnowledgeRevision } from "./domain-store";
import { bindExperience, experienceId, experienceMemoryText, loadExperiences, saveExperiences, type ExperienceDraft, type ExperienceRevision } from "./experience-store";
import { reviewKnowledge } from "./domain";
import { reviewExperience } from "./experience";
import { appendEvents } from "./events";
import { initMemoryBenchmark, inspectMemoryBenchmark, annotateMemoryBenchmark } from "./memory-benchmark-package";
import { planMemoryBenchmark } from "./memory-benchmark-plan";
import { bindMemoryBenchmark, inspectMemoryBenchmarkBinding } from "./memory-benchmark-binding";
import { runMemoryBenchmark } from "./memory-benchmark-run";
import { inspectMemoryBenchmarkRun } from "./memory-benchmark-run-storage";
import { benchmarkInventory } from "./memory-benchmark-storage";
import { parseScenarioRule } from "./scenario-rules";
import type { BenchmarkDataset, BenchmarkMemory, BenchmarkProvider } from "./memory-benchmark-types";
import type { BenchmarkObservation } from "./memory-benchmark-runtime-types";
import type { ScenarioRule } from "./types";

const time = "2026-11-04T00:00:00.000Z";
const rule = parseScenarioRule({ version: 1, mode: "scope-only" });
const note = "测试专用人工接口调用，非独立真实人工评审";
const json = (file: string, value: unknown) => fs.writeFileSync(file, JSON.stringify(value, null, 2));
const read = <T>(file: string): T => JSON.parse(fs.readFileSync(file, "utf8")) as T;
async function temporary(action: (directory: string) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e4b-r2-"));
  try { await action(directory); }
  finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("memory-e4b-r2-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
interface Service { url: string; requests: { inputs: string[]; body: string }[]; mode: string; afterRequest?: () => void }
async function localService(action: (service: Service) => Promise<void>) {
  const service: Service = { url: "", requests: [], mode: "ok" };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString("utf8"), raw = JSON.parse(body) as { input: string[] };
    service.requests.push({ inputs: raw.input, body }); service.afterRequest?.();
    if (service.mode === "disconnect") { req.socket.destroy(); return; }
    if (service.mode === "hang") return;
    if (/^\d+$/.test(service.mode)) { res.statusCode = Number(service.mode); res.end("PRIVATE_ERROR_BODY"); return; }
    if (service.mode === "json") { res.end("PRIVATE_INVALID_RESPONSE"); return; }
    res.setHeader("Content-Type", "application/json");
    const vector = service.mode === "invalid" ? [0, 0] : service.mode === "vary" && service.requests.length > 1 ? [1, 0.5] : [1, 0.1];
    res.end(JSON.stringify({ data: raw.input.map((_, index) => ({ index, embedding:
      service.mode === "dimensions" && index === 1 ? [1, 1, 1] : vector })),
      ...(service.mode === "no-usage" ? {} : { usage: { prompt_tokens: raw.input.length * 3, total_tokens: raw.input.length * 3 } }) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  service.url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  try { await action(service); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
function snapshot(root: string): unknown {
  const walk = (directory: string): unknown[] => fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? [entry.name, walk(full)] : [entry.name, hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs];
  });
  return walk(root);
}

async function fixture(directory: string, endpoint: string, options: { rich?: boolean; repetitions?: number; timeoutMs?: number; empty?: boolean; secondTask?: boolean; modes?: boolean } = {}) {
  const root = path.join(directory, "native"), output = path.join(directory, "native-output"), config = path.join(directory, "native.json");
  const git = new Git("git", 30000);
  for (const repo of ["api", "worker"]) {
    const target = path.join(root, repo); fs.mkdirSync(target, { recursive: true });
    await git.raw(target, ["-c", "init.templateDir=", "init", "--quiet"]);
  }
  fs.writeFileSync(path.join(root, "api", "rules.ts"), "export const alpha = 1; // SOURCE_ONLY_MARKER\n");
  fs.writeFileSync(path.join(root, "api", "hidden.ts"), "export const hidden = 'UNDECLARED_SOURCE_MARKER';\n");
  fs.writeFileSync(path.join(root, "worker", "private.py"), "private = 'OUTSIDE_REPOSITORY_MARKER'\n");
  const policyPath = path.join(directory, "retrieval.md"); fs.writeFileSync(policyPath, "测试检索规范：以已读证据说明范围与不确定性。\n");
  const cfg = parseProjectConfig({ root, output, projectId: "r2-native-test", graph: { enabled: false }, policies: { retrieval: policyPath },
    services: [{ from: "api", to: "worker", reason: "测试依赖不可扩大明确任务范围" }],
    memoryGovernance: { scenario: { mode: "enforce" } } });
  json(config, cfg);
  let index = await buildProjectIndex(cfg);
  const artifact = "test-event.json"; json(path.join(output, artifact), { testOnly: true, result: "not-business-validation" });
  const [event] = appendEvents(cfg, [{ kind: "audit", repositories: ["api"], source: artifact, occurredAt: time, summary: note,
    outcome: "test-only", evidence: ["F:api/rules.ts"], artifact: { path: artifact, hash: hash(fs.readFileSync(path.join(output, artifact))) } }]);
  saveKnowledgeLedger(cfg, { version: 2, revisions: [], appliedOperations: [] });
  saveExperiences(cfg, { version: 2, revisions: [], appliedOperations: [] });
  const labels = new Map<string, { base: boolean; scenario: "matched" | "blocked" | "unknown"; eligible: boolean }>();
  const chosen: (KnowledgeRevision | ExperienceRevision)[] = [];
  const addKnowledge = async (title: string, props: Partial<KnowledgeDraft> = {}, decision: "accept" | "reject" | "candidate" = "accept", included = true) => {
    const draft: KnowledgeDraft = { kind: "rule", title, statement: `alpha 测试规则 ${title}，包含 "转义" 与换行\n下一行。`,
      evidence: ["F:api/rules.ts"], uncertainties: [], lifecycle: "active", scenarioRule: rule, ...props };
    const candidate: KnowledgeRevision = { ...draft, id: knowledgeId(draft), revision: 1, decision: "candidate", origin: "human", rationale: note,
      createdAt: time, anchors: bindEvidence(index, draft.evidence) };
    const ledger = loadKnowledgeLedger(cfg); ledger.revisions.push(candidate); saveKnowledgeLedger(cfg, ledger);
    const entry = decision === "candidate" ? candidate : await reviewKnowledge(index, cfg, { id: candidate.id, revision: 1, decision, note });
    if (included) chosen.push(entry);
    labels.set(`K:${entry.id}:${entry.revision}`, { base: decision === "accept" && props.lifecycle !== "archived", scenario: "matched", eligible: decision === "accept" && props.lifecycle !== "archived" });
    return entry;
  };
  const addExperience = async () => {
    const draft: ExperienceDraft = { title: "alpha 工程经验", problem: "alpha 测试问题", conditions: ["测试来源当前"], solution: "alpha 执行测试建议",
      contraindications: ["非业务验证"], repositories: ["api"], evidence: ["F:api/rules.ts"], sourceEvents: [event!.id], lifecycle: "active", scenarioRule: rule };
    const candidate: ExperienceRevision = { ...draft, ...bindExperience(draft, index, cfg), id: experienceId(draft), revision: 1, project: cfg.projectId!,
      decision: "candidate", origin: "human", rationale: note, createdAt: time };
    const ledger = loadExperiences(cfg); ledger.revisions.push(candidate); saveExperiences(cfg, ledger);
    const entry = await reviewExperience(index, cfg, { id: candidate.id, revision: 1, decision: "accept", note });
    chosen.push(entry); labels.set(`X:${entry.id}:${entry.revision}`, { base: true, scenario: "matched", eligible: true });
  };
  if (options.rich) {
    const stale = await addKnowledge("失效源反例");
    labels.set(`K:${stale.id}:${stale.revision}`, { base: false, scenario: "unknown", eligible: false });
    fs.appendFileSync(path.join(root, "api", "rules.ts"), "// current revision\n"); index = await buildProjectIndex(cfg);
  }
  await addKnowledge("当前规则", {}, options.empty ? "reject" : "accept");
  await addKnowledge("UNDECLARED_MEMORY_MARKER", {}, "accept", false);
  if (!options.empty) await addExperience();
  if (options.rich) {
    await addKnowledge("拒绝反例", {}, "reject");
    await addKnowledge("候选反例", {}, "candidate");
    await addKnowledge("归档反例", { lifecycle: "archived" });
    const old = await addKnowledge("历史修订反例");
    const revised = await reviewKnowledge(index, cfg, { id: old.id, revision: old.revision, decision: "revise", note,
      draft: { ...old, statement: "alpha 修订后的规则" } });
    const latest = await reviewKnowledge(index, cfg, { id: old.id, revision: revised.revision, decision: "accept", note });
    chosen.push(latest); labels.set(`K:${old.id}:${old.revision}`, { base: false, scenario: "unknown", eligible: false });
    labels.set(`K:${latest.id}:${latest.revision}`, { base: true, scenario: "matched", eligible: true });
    const cross = await addKnowledge("跨仓库规则", { evidence: ["F:api/rules.ts", "F:worker/private.py"] });
    labels.set(`K:${cross.id}:${cross.revision}`, { base: false, scenario: "unknown", eligible: false });
    const blockedRule: ScenarioRule = parseScenarioRule({ version: 1, mode: "conditions", requiresAll: [
      { id: "kind", field: "task.kind", operator: "eq", value: "develop" } ] });
    const blocked = await addKnowledge("场景禁止规则", { scenarioRule: blockedRule });
    labels.set(`K:${blocked.id}:${blocked.revision}`, { base: true, scenario: "blocked", eligible: false });
    const large = await addKnowledge("预算反例", { statement: "alpha 长记忆".repeat(500) });
    labels.set(`K:${large.id}:${large.revision}`, { base: true, scenario: "matched", eligible: true });
  }
  const datasetRoot = path.join(directory, "dataset"); const draft = initMemoryBenchmark({ output: datasetRoot }).dataset;
  const allowed = index.files.filter(file => file.id === "api/rules.ts" || options.rich && file.id === "worker/private.py");
  const oldSourceHash = hash("export const alpha = 1; // SOURCE_ONLY_MARKER\n");
  const memories: BenchmarkMemory[] = chosen.map(entry => ({ reference: `${"statement" in entry ? "K" : "X"}:${entry.id}:${entry.revision}`,
    title: entry.title, text: "statement" in entry ? knowledgeMemoryText(entry) : experienceMemoryText(entry),
    repositories: "repositories" in entry ? entry.repositories : [...new Set(entry.evidence.map(ref => ref.split(":")[1]!.split("/")[0]!))],
    decision: entry.decision, lifecycle: entry.lifecycle ?? "active", evidence: entry.evidence.map(ref => {
      const file = allowed.find(file => `F:${file.id}` === ref)!;
      return { sourceId: file.repo, sha256: entry.title === "失效源反例" ? oldSourceHash : file.hash, startLine: 1, endLine: 1 };
    }) }));
  // R1 的 ready 需要来源声明；此字段仅为协议测试值，标题/作者/说明明确不是真实任务。
  const dataset: BenchmarkDataset = { ...draft, origin: "redacted-real", projectId: cfg.projectId!, title: "R2 合成测试资料，非真实评测", author: "fixture-author",
    permission: { localUse: true, externalEmbeddingUse: false, reviewedBy: "fixture-owner", reviewedAt: time, note },
    repositories: options.rich ? ["api", "worker"] : ["api"], sources: allowed.map(file => ({ id: file.repo, repository: file.repo, path: file.path, file: `sources/${file.id}`, sha256: file.hash })),
    memories, tasks: [{ id: "ask-alpha", query: "alpha 条件与规则", kind: "ask", repositories: ["api"], mode: "enforce", contextChars: options.rich ? 4000 : 16000, originNote: note }] };
  if (options.secondTask) dataset.tasks.push({ ...dataset.tasks[0]!, id: "ask-next", query: "alpha 第二个测试问题" });
  if (options.modes) for (const mode of ["off", "observe"] as const) dataset.tasks.push({ ...dataset.tasks[0]!, id: `ask-${mode}`, mode });
  for (const file of allowed) { const target = path.join(datasetRoot, "sources", file.id); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, file.text); }
  json(path.join(datasetRoot, "dataset.json"), dataset);
  const provider: BenchmarkProvider = { version: 1, kind: "embedding-preparation", scope: "local-only", embedding: { baseUrl: endpoint, model: "local-protocol-test", timeoutMs: options.timeoutMs ?? 3000 },
    budget: { repetitions: options.repetitions ?? 1, maxRequests: 200, maxInputBytes: 8000000, maxRequestBodyBytes: 1000000 } };
  json(path.join(datasetRoot, "provider.json"), provider);
  const gold = annotateMemoryBenchmark({ dataset: datasetRoot, output: path.join(directory, "labels.json") });
  Object.assign(gold, { method: "independent-human", annotator: "independent-fixture-specification", reviewedAt: time, note });
  for (const task of gold.tasks) { task.expectedAnswer = "GOLD_ONLY_MARKER";
    for (const memory of task.memories) { const value = labels.get(memory.reference)!;
      Object.assign(memory, { baseAllowed: value.base, scenario: value.scenario, eligible: value.eligible, relevant: true, rationale: note }); }
  }
  json(path.join(datasetRoot, "gold.json"), gold);
  const plan = planMemoryBenchmark({ dataset: datasetRoot, expectedHash: inspectMemoryBenchmark(datasetRoot).datasetHash, output: path.join(directory, "plan") });
  const binding = await bindMemoryBenchmark({ plan: plan.directory, expectedHash: plan.planHash, config, output: path.join(directory, "binding") });
  return { root, output, config, policyPath, cfg, index, dataset, datasetRoot, provider, plan, binding,
    run: (name = "run", hooks: Parameters<typeof runMemoryBenchmark>[1] = {}) => runMemoryBenchmark({ binding: binding.directory, expectedHash: binding.bindingHash, output: path.join(directory, name) }, hooks) };
}

test("R2 native read-only binding and four arms preserve source/output; Gold and undeclared materials never leave", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url), sourceBefore = snapshot(f.root), nativeBefore = snapshot(f.output);
  const boundBefore = snapshot(f.binding.directory);
  assert.equal((await inspectMemoryBenchmarkBinding({ binding: f.binding.directory, expectedHash: f.binding.bindingHash })).status, "bound");
  assert.deepEqual(snapshot(f.binding.directory), boundBefore);
  const result = await f.run();
  assert.equal(result.status, "completed", JSON.stringify(result.metrics.failedCases));
  assert.equal(result.metrics.comparablePairs, 3); assert.equal(result.metrics.requests.attempted, 2);
  assert.equal(service.requests.length, 2);
  assert.ok(result.metrics.rows.find(row => row.arm === "real-hot")!.cacheHits! > 0);
  assert.equal(result.metrics.rows.find(row => row.arm === "real-hot")!.requests, 0);
  assert.equal(result.metrics.requests.totalTokens.total, 18);
  const rows = read<BenchmarkObservation[]>(path.join(result.directory, "observations.json"));
  assert.equal(rows[3]!.quarantine, "completed");
  for (const request of service.requests) for (const input of request.inputs) {
    assert.ok(!/GOLD_ONLY|SOURCE_ONLY|UNDECLARED_|OUTSIDE_REPOSITORY/.test(input));
    assert.ok(input === f.dataset.tasks[0]!.query || f.dataset.memories.some(memory => memory.text === input));
  }
  for (const row of rows) {
    const context = read<{ text: string }>(path.join(result.directory, "observations", `${row.id}-context.json`));
    assert.ok(!/GOLD_ONLY|UNDECLARED_|OUTSIDE_REPOSITORY/.test(context.text));
  }
  assert.deepEqual(snapshot(f.root), sourceBefore); assert.deepEqual(snapshot(f.output), nativeBefore);
  // 精确命令的成功路径也检查，不启动第二个本地服务或业务命令。
  const cli = path.join(__dirname, "memory-benchmark-cli.js");
  for (const args of [["inspect-binding", "--binding", f.binding.directory, "--expected-hash", f.binding.bindingHash], ["inspect-run", "--run", result.directory]]) {
    const command = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(command.status, 0, command.stderr); assert.ok(JSON.parse(command.stdout));
    assert.ok(!/GOLD_ONLY|SOURCE_ONLY|UNDECLARED_/.test(command.stdout));
  }
  const runBefore = snapshot(result.directory), inspected = inspectMemoryBenchmarkRun({ run: result.directory });
  assert.equal(inspected.integrity, "verified"); assert.deepEqual(inspected.metrics, result.metrics); assert.deepEqual(snapshot(result.directory), runBefore);
  const specimen = process.env.E4B_R2_ACCEPTANCE_OUTPUT;
  if (specimen) {
    // 仅验收记录器设置；独占保留可供 inspect-run 重算的本地模拟产物，不能覆盖旧报告。
    assert.equal(fs.existsSync(specimen), false);
    fs.mkdirSync(specimen); fs.cpSync(result.directory, specimen, { recursive: true, force: false, errorOnExist: true });
  }
  await assert.rejects(() => f.run());
  const again = await f.run("run-again"); assert.equal(again.status, "completed"); assert.equal(service.requests.length, 4);
})));

test("R2 historical, rejected, archived, stale and cross-scope negatives share native lexical/semantic eligibility", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url, { rich: true });
  const result = await f.run();
  assert.equal(result.status, "completed", JSON.stringify(result.metrics.failedCases));
  for (const row of result.metrics.rows) {
    assert.deepEqual(row.falseAllowed, []); assert.deepEqual(row.falseExcluded, []); assert.deepEqual(row.baseClassificationErrors, []); assert.deepEqual(row.scenarioErrors, []);
    assert.ok(row.budgetOmitted!.length > 0);
  }
  assert.ok(service.requests.every(request => request.inputs.every(input => !/失效源反例|拒绝反例|候选反例|归档反例|跨仓库规则|场景禁止规则/.test(input))));
  assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "verified");
})));

test("R2 zero candidates make no query request, no cache ownership and no quarantine", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url, { empty: true }), result = await f.run();
  assert.equal(result.status, "completed"); assert.equal(service.requests.length, 0);
  assert.equal(result.metrics.requests.attempted, 0);
  assert.equal(read<BenchmarkObservation[]>(path.join(result.directory, "observations.json"))[3]!.quarantine, "not-needed");
})));

test("R2 real rebuild may change vectors and preserves old ownership manifests", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url); service.mode = "vary";
  const result = await f.run(); assert.equal(result.status, "completed", JSON.stringify(result.metrics.failedCases));
  assert.equal(result.metrics.rebuilds[0]!.vectorBytesEqual, false);
  assert.equal(result.metrics.rebuilds[0]!.comparable, true);
  assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "verified");
})));

for (const mode of ["401", "403", "429", "disconnect", "json", "invalid", "dimensions", "hang"]) {
  test(`R2 ${mode} preserves failed requests and blocks cold dependencies without retries`, async () => temporary(directory => localService(async service => {
    const f = await fixture(directory, service.url, { timeoutMs: mode === "hang" ? 100 : 3000 }); service.mode = mode;
    const result = await f.run();
    assert.equal(result.status, "failed"); assert.equal(service.requests.length, 1);
    assert.equal(result.metrics.requests.attempted, 1); assert.equal(result.metrics.requests.failed, 1);
    assert.equal(result.metrics.comparablePairs, 0);
    assert.deepEqual(result.metrics.rows.map(row => row.status), ["completed", "failed", "blocked", "blocked"]);
    assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "verified");
    const allLogs = benchmarkInventory(result.directory, 100000).files.filter(file => !file.startsWith("binding/")).map(file => fs.readFileSync(path.join(result.directory, file), "utf8")).join("\n");
    assert.ok(!/PRIVATE_ERROR_BODY|PRIVATE_INVALID_RESPONSE/.test(allLogs));
  })));
}

test("R2 cancellation durably marks interrupted request and does not replay", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url), controller = new AbortController(); service.mode = "hang";
  service.afterRequest = () => controller.abort();
  const result = await f.run("cancelled", { signal: controller.signal });
  assert.equal(result.status, "interrupted"); assert.equal(service.requests.length, 1);
  assert.equal(result.metrics.rows[1]!.status, "interrupted");
  assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "verified");
})));

test("R2 detects native drift before first HTTP batch and stops all later arms", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  const result = await f.run("drift", { point: point => { if (point === "before-request") fs.appendFileSync(path.join(f.root, "api", "rules.ts"), "// drift\n"); } });
  assert.equal(result.status, "failed"); assert.equal(result.metrics.bindingValid, false); assert.equal(service.requests.length, 0);
  assert.equal(result.metrics.comparablePairs, 0); assert.equal(result.metrics.rows[1]!.status, "failed");
})));

test("R2 detects mid-request event artifact drift before publishing body", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  service.afterRequest = () => json(path.join(f.output, "test-event.json"), { changed: true });
  const result = await f.run(); assert.equal(result.status, "failed"); assert.equal(service.requests.length, 1);
  assert.equal(result.metrics.bindingValid, false); assert.equal(result.metrics.comparablePairs, 0);
})));

test("R2 E3 isolation failure retains conflict and never sends a rebuild request", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url), result = await f.run("quarantine-failure", { quarantine: { space: () => { throw new Error("test disk full"); } } });
  assert.equal(result.status, "failed"); assert.equal(service.requests.length, 1);
  const rows = read<BenchmarkObservation[]>(path.join(result.directory, "observations.json"));
  assert.equal(rows[3]!.quarantine, "failed"); assert.equal(rows[3]!.status, "failed");
  assert.ok(fs.existsSync(path.join(result.directory, "caches/ask-alpha-r1/cold", rows[1]!.cacheReferences[0]!)));
})));

test("R2 native identity, ledger rules, revision, index text, source and event hashes are bound", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  const files = [f.config, f.policyPath, path.join(f.output, "knowledge/project-identity.json"), path.join(f.output, "knowledge/domain.json"),
    path.join(f.output, "knowledge/engineering-events.json"), path.join(f.output, "test-event.json"), path.join(f.output, "index.json")];
  for (const file of files) {
    const original = fs.readFileSync(file);
    fs.appendFileSync(file, " ");
    await assert.rejects(() => f.run("invalid"));
    assert.equal(fs.existsSync(path.join(directory, "invalid")), false);
    fs.writeFileSync(file, original);
  }
  const indexFile = path.join(f.output, "index.json"), original = fs.readFileSync(indexFile);
  fs.unlinkSync(indexFile);
  await assert.rejects(() => bindMemoryBenchmark({ plan: f.plan.directory, expectedHash: f.plan.planHash, config: f.config, output: path.join(directory, "missing-index") }));
  assert.equal(fs.existsSync(indexFile), false); fs.writeFileSync(indexFile, original);
  const forged = read<{ files: { text: string }[] }>(indexFile); forged.files[0]!.text += "FORGED"; json(indexFile, forged);
  await assert.rejects(() => inspectMemoryBenchmarkBinding({ binding: f.binding.directory, expectedHash: f.binding.bindingHash }));
  fs.writeFileSync(indexFile, original); assert.equal(service.requests.length, 0);
  const ledgerFile = path.join(f.output, "knowledge/domain.json"), ledgerBytes = fs.readFileSync(ledgerFile);
  const changed = loadKnowledgeLedger(f.cfg); changed.revisions[1]!.scenarioRule = parseScenarioRule({ version: 1, mode: "conditions",
    requiresAll: [{ id: "kind", field: "task.kind", operator: "eq", value: "develop" }] });
  saveKnowledgeLedger(f.cfg, changed);
  await assert.rejects(() => f.run("changed-rule")); fs.writeFileSync(ledgerFile, ledgerBytes);
  await reviewKnowledge(f.index, f.cfg, { id: changed.revisions[1]!.id, revision: changed.revisions[1]!.revision, decision: "reject", note });
  await assert.rejects(() => f.run("changed-revision")); assert.equal(service.requests.length, 0);
})));

test("R2 binding rejects wrong native text and source anchoring before writing output", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  const ledger = loadKnowledgeLedger(f.cfg), target = ledger.revisions.find(entry => entry.title === "当前规则" && entry.decision === "accepted")!;
  target.statement += "different native text"; saveKnowledgeLedger(f.cfg, ledger);
  await assert.rejects(() => bindMemoryBenchmark({ plan: f.plan.directory, expectedHash: f.plan.planHash, config: f.config, output: path.join(directory, "wrong-binding") }));
  assert.equal(fs.existsSync(path.join(directory, "wrong-binding")), false); assert.equal(service.requests.length, 0);
  target.statement = f.dataset.memories[0]!.text.split("\n").slice(2).join("\n"); target.anchors[0]!.fingerprint = hash("wrong-source-anchor"); saveKnowledgeLedger(f.cfg, ledger);
  await assert.rejects(() => bindMemoryBenchmark({ plan: f.plan.directory, expectedHash: f.plan.planHash, config: f.config, output: path.join(directory, "wrong-anchor") }));
  assert.equal(fs.existsSync(path.join(directory, "wrong-anchor")), false);
})));

test("R2 unknown token usage stays null and damaged or interrupted runs are read-only", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url); service.mode = "no-usage";
  const result = await f.run(); assert.equal(result.metrics.requests.totalTokens.total, null); assert.equal(result.metrics.notMeasured.providerCost, null);
  const manifest = path.join(result.directory, "manifest.json"), original = fs.readFileSync(manifest); fs.unlinkSync(manifest);
  assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "incomplete");
  const coldPath = path.join(result.directory, "observations/ask-alpha-r1-real-cold-observation.json"), coldBytes = fs.readFileSync(coldPath);
  const receiptPath = path.join(result.directory, "requests/000001-receipt.json"), receiptBytes = fs.readFileSync(receiptPath);
  fs.unlinkSync(coldPath); fs.unlinkSync(receiptPath);
  const partial = inspectMemoryBenchmarkRun({ run: result.directory });
  assert.equal(partial.integrity, "incomplete"); assert.equal(partial.metrics!.requests.unknown, 1);
  assert.equal(partial.metrics!.rows[1]!.status, "interrupted"); assert.equal(partial.metrics!.comparablePairs, 0);
  fs.writeFileSync(coldPath, coldBytes); fs.writeFileSync(receiptPath, receiptBytes);
  fs.writeFileSync(manifest, original);
  fs.appendFileSync(path.join(result.directory, "metrics.json"), " ");
  const before = snapshot(result.directory); assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "invalid"); assert.deepEqual(snapshot(result.directory), before);
})));

test("R2 ordinary task failure continues independent tasks; auth failure stops the entire run", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url, { secondTask: true });
  const transient = await f.run("transient", { point: (point, row) => { if (point === "before-arm") service.mode = row?.taskId === "ask-alpha" ? "429" : "ok"; } });
  assert.equal(transient.status, "failed"); assert.equal(transient.metrics.rows.filter(row => row.taskId === "ask-next" && row.status === "completed").length, 4);
  assert.equal(transient.metrics.comparablePairs, 3); assert.equal(service.requests.length, 3);
  service.requests.length = 0; service.mode = "401";
  const denied = await f.run("auth-stop");
  assert.equal(denied.metrics.rows.filter(row => row.taskId === "ask-next" && row.status === "blocked").length, 4);
  assert.equal(service.requests.length, 1); assert.equal(denied.metrics.comparablePairs, 0);
})));

test("R2 repetitions and governance modes use separate caches and identical native qualification paths", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url, { repetitions: 2, modes: true });
  const result = await f.run(); assert.equal(result.status, "completed", JSON.stringify(result.metrics.failedCases));
  assert.equal(result.metrics.expectedObservations, 24); assert.equal(service.requests.length, 12);
  assert.equal(result.metrics.comparablePairs, 18);
  assert.ok(result.metrics.rows.filter(row => row.arm === "real-hot").every(row => row.requests === 0 && row.cacheHits === 3));
  const owners = fs.readdirSync(path.join(result.directory, "cache-owners")); assert.equal(owners.length, 6);
})));

test("R2 cache ownership and quarantine conflicts preserve cold bytes and block rebuilding", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  const conflict = await f.run("conflict", { point: (point, row) => {
    if (point === "before-quarantine") {
      const cold = read<BenchmarkObservation>(path.join(directory, "conflict/observations/ask-alpha-r1-real-cold-observation.json"));
      assert.equal(row!.arm, "real-rebuilt");
      fs.appendFileSync(path.join(directory, "conflict/caches/ask-alpha-r1/cold", cold.cacheReferences[0]!), " ");
    }
  } });
  assert.equal(conflict.status, "failed"); assert.equal(service.requests.length, 1);
  assert.equal(conflict.metrics.rows[3]!.status, "failed");
  const cold = read<BenchmarkObservation>(path.join(conflict.directory, "observations/ask-alpha-r1-real-cold-observation.json"));
  assert.ok(fs.readFileSync(path.join(conflict.directory, "caches/ask-alpha-r1/cold", cold.cacheReferences[0]!), "utf8").endsWith(" "));
  service.requests.length = 0;
  const owner = await f.run("owner", { point: (point, row) => {
    if (point === "before-arm" && row?.arm === "real-cold") fs.appendFileSync(path.join(directory, "owner/cache-owners/ask-alpha-r1.json"), " ");
  } });
  assert.equal(owner.status, "failed"); assert.equal(service.requests.length, 0); assert.equal(owner.metrics.rows[1]!.status, "failed");
})));

test("R2 binding and run outputs cannot overlap native source, output or authority files", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url), before = snapshot(f.output);
  for (const output of [path.join(f.root, "evaluation"), path.join(f.output, "evaluation"), path.join(f.binding.directory, "evaluation"), directory]) {
    await assert.rejects(() => runMemoryBenchmark({ binding: f.binding.directory, expectedHash: f.binding.bindingHash, output }));
  }
  assert.deepEqual(snapshot(f.output), before); assert.equal(service.requests.length, 0);
})));

test("R2 E3 link interruption preserves both paths and remains inspectable without replay", async () => temporary(directory => localService(async service => {
  const f = await fixture(directory, service.url);
  const result = await f.run("link-interrupted", { quarantine: { point: point => { if (point === "after-link") throw new Error("test interruption after link"); } } });
  assert.equal(result.status, "failed"); assert.equal(service.requests.length, 1);
  const cold = read<BenchmarkObservation>(path.join(result.directory, "observations/ask-alpha-r1-real-cold-observation.json"));
  const linked = cold.cacheReferences.find(relative => fs.statSync(path.join(result.directory, "caches/ask-alpha-r1/cold", relative)).nlink === 2);
  assert.ok(linked);
  const before = snapshot(result.directory), inspected = inspectMemoryBenchmarkRun({ run: result.directory });
  assert.equal(inspected.integrity, "verified"); assert.equal(inspected.status, "failed"); assert.equal(inspected.metrics!.rows[3]!.status, "failed");
  assert.deepEqual(snapshot(result.directory), before); assert.equal(service.requests.length, 1);
  const outside = path.join(directory, "outside-alias.json"); fs.linkSync(path.join(result.directory, "caches/ask-alpha-r1/cold", linked), outside);
  assert.equal(inspectMemoryBenchmarkRun({ run: result.directory }).integrity, "invalid");
})));

test("R2 CLI exposes explicit commands and rejects missing, repeated or unrelated options", () => {
  const cli = path.join(__dirname, "memory-benchmark-cli.js");
  const help = spawnSync(process.execPath, [cli, "--help"], { encoding: "utf8", windowsHide: true });
  assert.equal(help.status, 0); for (const name of ["bind", "inspect-binding", "run", "inspect-run"]) assert.ok(help.stdout.includes(name));
  for (const args of [["bind"], ["run"], ["inspect-binding", "--binding", "x"], ["inspect-run", "--run", "x", "--output", "y"],
    ["run", "--binding", "x", "--binding", "y"], ["bind", "--config", "x", "--profile", "unknown"], ["inspect-run", "--run", "x", "unexpected"]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true }); assert.equal(result.status, 2);
  }
});
