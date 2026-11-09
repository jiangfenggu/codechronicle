/** E1/E2 实际缓存、原生引用和审核回归；仅本地固定向量服务，不移动或删除用户缓存。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { cacheSettings, parseCacheMaintenance } from "./cache-config";
import { recordNewMemoryCache, parseCacheManifest } from "./cache-manifest-store";
import { writeCacheFile } from "./cache-storage";
import { inspectCacheMaintenance } from "./retained-reference-closure";
import { planCacheMaintenance, reviewCacheMaintenance, listCacheMaintenance, parseCachePlanRecord } from "./cache-maintenance-plan";
import { rankMemories } from "./memory-retrieval";
import { bindEvidence, saveKnowledgeLedger } from "./domain-store";
import { appendEvents } from "./events";
import { bindExperience, saveExperiences } from "./experience-store";
import { projectIdentity } from "./identity";
import { parseScenarioRule } from "./scenario-rules";
import { hash } from "./paths";
import { projectMain } from "./cli";
import { run } from "../exec";
import { parseJobInput } from "./service-actions";
import { parseServerConfig } from "./server-config";
import { developProject } from "./review";
import type { CacheDependency } from "./cache-types";
import type { MemoryCandidate, ProjectConfig, ProjectIndex } from "./types";

/** 临时混合语言项目；清理前核对绝对临时目录边界。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex, directory: string) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cache-e12-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "main.py"), "def boundary():\n    return 1\n");
    fs.writeFileSync(path.join(root, "main.go"), "package boundary\nfunc Check() int { return 1 }\n");
    fs.writeFileSync(path.join(root, "custom.xyz"), "custom boundary => 1\n");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fixture", version: "0.1.0" }));
    const cfg = parseProjectConfig({ root, output: path.join(directory, "out"), cacheMaintenance: { enabled: true } });
    await action(cfg, await buildProjectIndex(cfg), directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("cache-e12-")); fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 本地固定向量 API，用实际客户端验收生产入口；记录请求数，禁止访问外部服务。 */
async function vectors(cfg: ProjectConfig, action: (requests: () => number) => Promise<void>) {
  let count = 0;
  const server = http.createServer(async (request, response) => {
    let data = ""; for await (const part of request) data += part;
    const inputs = JSON.parse(data).input as string[]; count++;
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ data: inputs.map((input, index) => ({ index, embedding: [1, input.length % 3] })) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cfg.rag = { maxChunks: 20, memory: { enabled: true, maxEntries: 100, minSimilarity: 0.35 },
    embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "fixed-local-vector", timeoutMs: 2000 } };
  try { await action(() => count); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

/** 为实际源码创建已审核 K，保留完整修订以检查缓存依赖保护不依赖语言。 */
function seed(cfg: ProjectConfig, index: ProjectIndex): MemoryCandidate[] {
  const rule = parseScenarioRule({ version: 1, mode: "scope-only" });
  const revisions = index.files.map(file => ({ id: hash(file.id).slice(0, 24), revision: 1, kind: "rule" as const,
    title: `boundary ${file.path}`, statement: `check boundary ${file.path}`, evidence: [`F:${file.id}`], uncertainties: [],
    lifecycle: "active" as const, scenarioRule: rule, origin: "human" as const, decision: "accepted" as const,
    rationale: "fixture reviewed", createdAt: "2026-11-04T00:00:00.000Z", anchors: bindEvidence(index, [`F:${file.id}`]) }));
  saveKnowledgeLedger(cfg, { version: 2, revisions, appliedOperations: [] });
  const artifact = "reports/seeding-audit.txt"; fs.mkdirSync(path.join(cfg.output, "reports"), { recursive: true });
  fs.writeFileSync(path.join(cfg.output, artifact), "fixture reviewed source boundaries\n");
  const events = appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: artifact, summary: "fixture boundaries",
    outcome: "reviewed-not-validation", occurredAt: "2026-11-04T00:00:00.000Z", evidence: [],
    artifact: { path: artifact, hash: hash(fs.readFileSync(path.join(cfg.output, artifact))) } }]);
  const experiences = index.files.map(file => {
    const draft = { title: `boundary ${file.path}`, problem: `verify ${file.path}`, solution: `read boundary ${file.path}`,
      conditions: ["current source"], contraindications: ["unrelated source"], repositories: ["root"], sourceEvents: [events[0]!.id],
      evidence: [`F:${file.id}`], lifecycle: "active" as const, scenarioRule: rule };
    return { ...draft, ...bindExperience(draft, index, cfg), id: hash(`${file.id}:X`).slice(0, 24), revision: 1,
      project: projectIdentity(cfg), origin: "human" as const, decision: "accepted" as const, rationale: "fixture reviewed",
      createdAt: "2026-11-04T00:00:00.000Z" };
  });
  saveExperiences(cfg, { version: 2, revisions: experiences, appliedOperations: [] });
  return [...revisions.map(revision => ({ reference: `K:${revision.id}:1`, kind: "knowledge" as const, text: revision.statement, lexicalScore: 1 })),
    ...experiences.map(revision => ({ reference: `X:${revision.id}:1`, kind: "experience" as const, text: revision.solution, lexicalScore: 1 }))];
}

/** 构造本生产器的新 JSON 缓存并登记，供不需要 HTTP 的边界用例使用。 */
function fresh(cfg: ProjectConfig, input: string, dependencies?: CacheDependency[]) {
  const key = hash(input), relative = `rag/vectors/${hash("fixture-vectors")}/${key}.json`;
  writeCacheFile(cfg.output, relative, JSON.stringify({ hash: key, vector: [1, 0] }));
  const manifestPath = recordNewMemoryCache(cfg, relative, hash("fixed-config-and-dimensions"),
    dependencies ?? [{ kind: "query", reference: null, hash: key }])!;
  return { relative, manifestPath };
}

/** 读取全部普通产物的字节摘要，不跟随 junction，用于证明查询与审核未改权威资料。 */
function snapshot(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const walk = (directory: string) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(file);
      else if (entry.isFile()) result[path.relative(root, file)] = hash(fs.readFileSync(file));
    }
  };
  walk(root); return result;
}

test("E config: independent disabled default and strict bounded fields", async () => fixture(async cfg => {
  assert.equal(cacheSettings({ ...cfg, cacheMaintenance: undefined }).enabled, false);
  for (const raw of [null, [], { enabled: "false" }, { enabled: null }, { apply: true }, { maxFiles: 0 },
    { maxScanBytes: null }, { maxPlanFiles: 1001 }, { maxReferences: 1.1 }, { maxFiles: "10" }]) assert.throws(() => parseCacheMaintenance(raw));
  const before = snapshot(cfg.output);
  await assert.rejects(planCacheMaintenance({ ...cfg, cacheMaintenance: undefined }), /默认关闭/);
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("E1 manifest: actual paths and content binding reject spoofed versions, producers, identities and dependency shapes", async () => fixture(async cfg => {
  const created = fresh(cfg, "fixture input");
  const raw = JSON.parse(fs.readFileSync(path.join(cfg.output, created.manifestPath), "utf8"));
  assert.equal(parseCacheManifest(raw).files[0]!.path, created.relative);
  for (const corrupt of [{ ...raw, extra: true }, { ...raw, projectId: undefined }, { ...raw, producer: "repository-script" },
    { ...raw, producerVersion: "future" }, { ...raw, namespace: "a".repeat(64) }, { ...raw, version: 2 },
    { ...raw, files: [{ ...raw.files[0], path: "../outside.json" }] }, { ...raw, files: [{ ...raw.files[0], path: "knowledge/domain.json" }] },
    { ...raw, dependencies: [{ kind: "query", reference: "K:fake", hash: hash("fixture input") }] },
    { ...raw, dependencies: [...raw.dependencies, ...raw.dependencies] }, { ...raw, generation: { ...raw.generation, hash: "b".repeat(64) } }]) {
    assert.throws(() => parseCacheManifest(corrupt));
  }
}));

test("E1 writer: new K/X query and revision vectors receive ownership; history hits are read without adoption", async () => fixture(async (cfg, index) => {
  const candidates = seed(cfg, index);
  await vectors(cfg, async requests => {
    const result = await rankMemories(cfg, "fixture private query", candidates);
    assert.ok(result); assert.equal(result.trace.cacheReferenceVersion, 1);
    assert.equal(result.trace.cacheReferences!.length, candidates.length + 1);
    assert.equal(fs.readdirSync(path.join(cfg.output, "rag/cache-manifests")).length, candidates.length + 1);
    const before = snapshot(cfg.output);
    const cached = await rankMemories(cfg, "fixture private query", candidates);
    assert.equal(requests(), 1); assert.equal(cached!.trace.cacheHits, candidates.length + 1);
    assert.deepEqual(snapshot(cfg.output), before);
    for (const file of fs.readdirSync(path.join(cfg.output, "rag/cache-manifests"))) {
      const text = fs.readFileSync(path.join(cfg.output, "rag/cache-manifests", file), "utf8");
      assert.ok(!text.includes("fixture private query") && !text.includes(cfg.rag!.embedding!.baseUrl));
    }
    const report = inspectCacheMaintenance(cfg);
    assert.equal(report.complete, true, report.blockers.join(";"));
    assert.equal(report.files.filter(file => file.status === "managed").length, 1);
    assert.equal(report.closure.edges.filter(edge => edge.reason.startsWith("原生保留修订")).length, candidates.length);
    assert.ok(report.closure.edges.some(edge => edge.reason.startsWith("原生保留修订 X:")));
  });
}));

test("E1 writer: enabling governance after legacy generation does not backfill ownership", async () => fixture(async (cfg, index) => {
  const candidates = seed(cfg, index); cfg.cacheMaintenance!.enabled = false;
  await vectors(cfg, async requests => {
    await rankMemories(cfg, "legacy query", candidates);
    assert.equal(fs.existsSync(path.join(cfg.output, "rag/cache-manifests")), false);
    cfg.cacheMaintenance!.enabled = true;
    await rankMemories(cfg, "legacy query", candidates); assert.equal(requests(), 1);
    assert.equal(fs.existsSync(path.join(cfg.output, "rag/cache-manifests")), false);
    const report = inspectCacheMaintenance(cfg);
    assert.equal(report.files.filter(file => file.status === "managed").length, 0);
    assert.ok(report.files.some(file => file.path.startsWith("rag/vectors/") && file.status === "unmanaged"));
  });
}));

test("E2 closure: actual engineering artifact references recurse into cache refs; authority and SQLite/WAL remain protected", async () => fixture(async cfg => {
  const free = fresh(cfg, "unreferenced query"), used = fresh(cfg, "retained query");
  const artifact = "reports/nested.json";
  const body = JSON.stringify({ version: 1, cacheReferenceVersion: 1, cacheReferences: [used.relative] });
  fs.mkdirSync(path.join(cfg.output, "reports")); fs.writeFileSync(path.join(cfg.output, artifact), body);
  appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: artifact, summary: "fixture", outcome: "reviewed",
    occurredAt: "2026-11-04T00:00:00.000Z", evidence: [], artifact: { path: artifact, hash: hash(body) } }]);
  for (const file of ["rag/vectors.sqlite", "rag/vectors.sqlite-wal", "rag/vectors.sqlite-shm"]) fs.writeFileSync(path.join(cfg.output, file), Buffer.from([0, 1, 255]));
  fs.mkdirSync(path.join(cfg.output, "reviews/fixture/workspace/root/.git"), { recursive: true });
  fs.writeFileSync(path.join(cfg.output, "reviews/fixture/workspace/root/.git/index"), Buffer.from([0, 255]));
  const before = snapshot(cfg.output), report = inspectCacheMaintenance(cfg);
  assert.equal(report.complete, true, report.blockers.join(";"));
  assert.equal(report.files.find(file => file.path === free.relative)!.status, "managed");
  assert.equal(report.files.find(file => file.path === used.relative)!.status, "protected");
  assert.ok(report.closure.edges.some(edge => edge.from === "knowledge/engineering-events.json" && edge.to === artifact));
  assert.ok(report.closure.edges.some(edge => edge.from === artifact && edge.to === used.relative));
  assert.ok(report.files.filter(file => file.path.includes("sqlite")).every(file => file.status === "protected"));
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("E2 closure: retained Markdown local links protect an indirectly referenced JSON cache", async () => fixture(async cfg => {
  const used = fresh(cfg, "Markdown retained query");
  fs.mkdirSync(path.join(cfg.output, "reports"));
  fs.writeFileSync(path.join(cfg.output, "reports/cache-reference.json"), JSON.stringify({ version: 1, cacheReferenceVersion: 1, cacheReferences: [used.relative] }));
  fs.writeFileSync(path.join(cfg.output, "curated.md"), "[retained artifact](reports/cache-reference.json)\n");
  const report = inspectCacheMaintenance(cfg);
  assert.equal(report.complete, true, report.blockers.join(";"));
  assert.equal(report.files.find(file => file.path === used.relative)!.status, "protected");
  assert.ok(report.closure.edges.some(edge => edge.from === "curated.md" && edge.to === "reports/cache-reference.json"));
}));

test("E1/E2 actual develop: retained semantic traces protect caches; copied source JSON is data rather than a format version", async () => fixture(async (cfg, index) => {
  seed(cfg, index);
  await vectors(cfg, async () => {
    let calls = 0;
    const result = await developProject(index, cfg, "document Python boundary", async () => ++calls === 1 ? JSON.stringify({
      summary: "inspect Python boundary", questions: [], readFiles: [{ id: "root/main.py" }] }) : JSON.stringify({
      summary: "document Python boundary", questions: [], edits: [{ file: "root/main.py", operation: "replace", search: "return 1",
        replace: "return 1 # reviewed boundary", reason: "clarify boundary", evidence: ["F:root/main.py"] }] }));
    assert.equal(result.status, "unverified", result.error);
    const before = snapshot(cfg.output), report = inspectCacheMaintenance(cfg);
    assert.equal(report.complete, true, report.blockers.join(";"));
    assert.ok(report.closure.edges.some(edge => edge.from.endsWith("retrieval.json") && edge.reason.includes("cacheReferences")));
    assert.ok(report.files.filter(file => file.manifestPath).every(file => file.status === "protected"));
    assert.deepEqual(snapshot(cfg.output), before);
  });
}));

test("E2 plan and human review: complete exact paths, approval history and currentness; approval performs no physical moves", async () => fixture(async (cfg, index) => {
  seed(cfg, index);
  const cache = fresh(cfg, "review query"), source = fs.readFileSync(path.join(cfg.output, cache.relative));
  const authority = fs.readFileSync(path.join(cfg.output, "knowledge/domain.json"));
  const plan = await planCacheMaintenance(cfg); assert.equal(plan.plan.items.length, 1);
  assert.equal(plan.plan.items[0]!.sourceRelative, cache.relative);
  assert.equal(plan.plan.items[0]!.targetRelative, `maintenance/quarantine/${plan.plan.id}/files/${cache.relative}`);
  await assert.rejects(reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: "a".repeat(64), decision: "accept", note: "review" }), /planHash/);
  const approved = await reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "accept", note: "核对路径、内容和保护闭包" });
  assert.equal(approved.reviews[0]!.decision, "approved");
  const rejected = await reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "reject", note: "保留缓存" });
  assert.equal(rejected.reviews.length, 2); assert.equal(listCacheMaintenance(cfg, plan.plan.id)[0]!.state, "rejected");
  assert.equal(listCacheMaintenance({ ...cfg, cacheMaintenance: undefined }, plan.plan.id)[0]!.current, false);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, cache.relative)), source);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/domain.json")), authority);
  assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/quarantine")), false);
  for (const corrupt of [{ ...approved, state: "approved" }, { ...approved, planHash: "f".repeat(64) },
    { ...approved, reviews: approved.reviews.map(review => ({ ...review, note: "different" })) },
    { ...approved, plan: { ...approved.plan, items: [{ ...approved.plan.items[0], targetRelative: "outside.json" }] } }]) {
    assert.throws(() => parseCachePlanRecord(corrupt));
  }
}));

test("E2 plan stale: new cache reference blocks old approval without rebinding its plan hash", async () => fixture(async cfg => {
  const cache = fresh(cfg, "soon retained"), plan = await planCacheMaintenance(cfg);
  fs.mkdirSync(path.join(cfg.output, "runs/retained"), { recursive: true });
  fs.writeFileSync(path.join(cfg.output, "runs/retained/retrieval.json"), JSON.stringify([{ memory: {
    strategy: "lexical+embedding-rrf", cacheReferenceVersion: 1, cacheReferences: [cache.relative] } }]));
  const before = snapshot(cfg.output);
  await assert.rejects(reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "accept", note: "old review" }), /过期/);
  assert.equal(listCacheMaintenance(cfg, plan.plan.id)[0]!.state, "obsolete");
  assert.deepEqual(snapshot(cfg.output), before);
  await assert.rejects(planCacheMaintenance(cfg), /没有可维护/);
}));

for (const failure of ["legacy-trace", "unknown-version", "dangling-reference", "broken-pointer", "corrupt-events"] as const) {
  test(`E2 closure incomplete (${failure}): refuse plan and preserve all caches`, async () => fixture(async cfg => {
    fresh(cfg, "free query"); fs.mkdirSync(path.join(cfg.output, "runs/fixture"), { recursive: true });
    const raw = failure === "legacy-trace" ? [{ memory: { strategy: "lexical+embedding-rrf", generation: hash("old") } }]
      : failure === "unknown-version" ? { version: 99, cacheReferences: [] }
      : { cacheReferenceVersion: 1, cacheReferences: [`rag/vectors/${hash("missing")}/${hash("query")}.json`] };
    fs.writeFileSync(path.join(cfg.output, failure === "broken-pointer" ? "latest-ask.json" : failure === "corrupt-events" ? "knowledge/engineering-events.json" : "runs/fixture/retrieval.json"),
      JSON.stringify(failure === "broken-pointer" ? { file: "runs/missing/answer.md" } : failure === "corrupt-events" ? { version: 1, events: [{ id: "fake-event" }] } : raw));
    const before = snapshot(cfg.output), report = inspectCacheMaintenance(cfg);
    assert.equal(report.complete, false); assert.ok(report.blockers.length);
    await assert.rejects(planCacheMaintenance(cfg), /不完整/); assert.deepEqual(snapshot(cfg.output), before);
  }));
}

test("E1 invalid ownership: changed cache bytes, forged manifest name and duplicate owners cannot enter a plan", async () => fixture(async cfg => {
  const cache = fresh(cfg, "changed bytes");
  fs.writeFileSync(path.join(cfg.output, cache.relative), JSON.stringify({ hash: hash("changed bytes"), vector: [0, 1] }));
  let report = inspectCacheMaintenance(cfg); assert.equal(report.complete, false);
  assert.equal(report.files.find(file => file.path === cache.relative)!.status, "invalid");
  const second = fresh(cfg, "duplicate owners");
  recordNewMemoryCache(cfg, second.relative, hash("another registered config"), [{ kind: "query", reference: null, hash: hash("duplicate owners") }]);
  report = inspectCacheMaintenance(cfg); assert.ok(report.blockers.some(message => message.includes(second.relative)));
  fs.writeFileSync(path.join(cfg.output, `rag/cache-manifests/${"a".repeat(64)}.json`), fs.readFileSync(path.join(cfg.output, second.manifestPath)));
  assert.equal(inspectCacheMaintenance(cfg).complete, false); await assert.rejects(planCacheMaintenance(cfg), /不完整/);
}));

test("E2 finite budgets: enumeration, bytes, references and complete plan capacity cannot silently truncate", async () => fixture(async cfg => {
  fresh(cfg, "one"); fresh(cfg, "two");
  for (const patch of [{ maxFiles: 1 }, { maxScanBytes: 1024 }, { maxReferences: 1 }]) {
    const report = inspectCacheMaintenance({ ...cfg, cacheMaintenance: { ...cfg.cacheMaintenance!, ...patch } });
    assert.equal(report.complete, false);
  }
  await assert.rejects(planCacheMaintenance({ ...cfg, cacheMaintenance: { ...cfg.cacheMaintenance!, maxPlanFiles: 1 } }), /完整清单预算/);
  assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/cache-plans")), false);
}));

test("E2 changing scan: content or directory membership changes invalidate the whole report", async () => fixture(async cfg => {
  const cache = fresh(cfg, "changed during scan");
  const body = fs.readFileSync(path.join(cfg.output, cache.relative));
  const changed = inspectCacheMaintenance(cfg, () => fs.appendFileSync(path.join(cfg.output, cache.relative), " "));
  assert.equal(changed.complete, false); assert.ok(changed.blockers.some(message => /扫描期间/.test(message)));
  fs.writeFileSync(path.join(cfg.output, cache.relative), body);
  const added = inspectCacheMaintenance(cfg, () => fs.writeFileSync(path.join(cfg.output, "new-output.txt"), "new"));
  assert.equal(added.complete, false);
}));

test("E storage: junction cache parent and linked output root reject reads/writes without touching destination", { skip: process.platform !== "win32" },
  async () => fixture(async (cfg, _index, directory) => {
    const outside = path.join(directory, "other"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "marker"), "preserve");
    fs.mkdirSync(path.join(cfg.output, "rag")); fs.symlinkSync(outside, path.join(cfg.output, "rag/vectors"), "junction");
    const before = snapshot(outside);
    assert.equal(inspectCacheMaintenance(cfg).complete, false);
    assert.throws(() => fresh(cfg, "linked"), /链接/);
    const linked = path.join(directory, "linked-output"); fs.symlinkSync(cfg.output, linked, "junction");
    assert.throws(() => inspectCacheMaintenance({ ...cfg, output: linked }), /链接/);
    assert.deepEqual(snapshot(outside), before);
  }));

test("E CLI and HTTP: strict local commands, read-only report and no application/restore actions", async () => fixture(async (cfg, _index, directory) => {
  fresh(cfg, "CLI query");
  for (const argv of [["cache-inspect", "--config", "missing.json", "--scope", "root"],
    ["cache-maintenance-plan", "--config", "missing.json", "--apply"],
    ["cache-maintenance-review", "--config", "missing.json", "--id", "a".repeat(32)], ["cache-maintenance-apply"], ["cache-maintenance-restore"]]) {
    await assert.rejects(projectMain(argv));
  }
  for (const action of ["cache-inspect", "cache-maintenance-plan", "cache-maintenance-review", "cache-maintenance-apply"]) {
    assert.throws(() => parseJobInput({ action })); assert.throws(() => parseServerConfig({ tokenEnv: "TOKEN", allowedActions: [action] }));
  }
  const config = path.join(directory, "project.json"); fs.writeFileSync(config, JSON.stringify({ root: cfg.root, output: cfg.output, cacheMaintenance: { enabled: true } }));
  const before = snapshot(cfg.output);
  const result = await run(process.execPath, [path.join(__dirname, "cli.js"), "cache-inspect", "--config", config]);
  assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).complete, true);
  assert.deepEqual(snapshot(cfg.output), before);
  const planned = await run(process.execPath, [path.join(__dirname, "cli.js"), "cache-maintenance-plan", "--config", config]);
  assert.equal(planned.code, 0, planned.stderr); const plan = JSON.parse(planned.stdout);
  const approved = await run(process.execPath, [path.join(__dirname, "cli.js"), "cache-maintenance-review", "--config", config,
    "--id", plan.plan.id, "--expected-hash", plan.planHash, "--decision", "accept", "--note", "reviewed CLI boundaries"]);
  assert.equal(approved.code, 0, approved.stderr); assert.equal(JSON.parse(approved.stdout).reviews[0].decision, "approved");
  assert.equal(fs.existsSync(path.join(cfg.output, "maintenance/quarantine")), false);
}));
