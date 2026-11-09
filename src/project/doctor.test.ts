/**
 * RELEASE-1 协议验收：使用临时项目、真实文件和本地 HTTP 服务，不访问真实供应商。
 * 核心断言是“不探测就没有副作用”“不兼容就不写”，而不是报告中存在几个预期字符串。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { diagnoseProject } from "./doctor";
import { parseProjectConfig } from "./config";
import { initializeProjectIdentity } from "./identity";
import { assertWritableStorage, inspectStorageCompatibility, parseStorageCompatibilityMarker, STORAGE_FORMATS } from "./storage-compatibility";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger } from "./domain-store";
import { saveExperiences } from "./experience-store";
import { appendEvents } from "./events";
import { writeCacheFile } from "./cache-storage";
import { withProjectLock } from "./paths";
import { startProjectServer } from "./server";
import { projectMain } from "./cli";
import { inspectProjectStorage } from "./storage-inspect";
import { withCancellation } from "../cancellation";
import type { ProjectConfig } from "./types";

async function fixture(action: (cfg: ProjectConfig, directory: string) => void | Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "doctor-test-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "app.py"), "def fixture(): return 1\n");
    await action(parseProjectConfig({ root, output: path.join(directory, "output") }), directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("doctor-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 每个文件的原字节和 mtime 都比较，发现日志/锁/数据库被偷偷初始化。 */
function snapshot(root: string): unknown {
  if (!fs.existsSync(root)) return null;
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(item => item.isFile()).map(item => {
    const full = path.join(item.parentPath, item.name);
    return [path.relative(root, full), fs.readFileSync(full).toString("hex"), fs.statSync(full).mtimeMs];
  });
}

function marker(cfg: ProjectConfig, patch: Record<string, unknown> = {}): string {
  const projectId = initializeProjectIdentity(cfg);
  const target = path.join(cfg.output, "storage-compatibility.json");
  fs.writeFileSync(target, JSON.stringify({ version: 1, kind: "project-storage-compatibility", projectId,
    schemaEpoch: 1, minReaderEpoch: 1, minWriterEpoch: 1, formats: { "knowledge-ledger": 2, "semantic-graph": 2 }, ...patch }));
  return target;
}

test("doctor default performs no tool calls, does not touch credentials, create output, index or locks", async () => fixture(async (cfg, directory) => {
  const configured = parseProjectConfig({ root: cfg.root, output: cfg.output, gitExe: path.join(directory, "missing-git.exe"),
    ai: { type: "chat-completions", baseUrl: "http://127.0.0.1:1/v1", model: "not-called", apiKeyEnv: "DOCTOR_TEST_ABSENT_KEY" },
    validation: { root: [{ command: "never-run", args: [] }] },
    semanticAnalysis: { enabled: true, providers: ["python"], python: { pythonExe: path.join(directory, "missing-python.exe") } } });
  const report = await diagnoseProject(configured);
  assert.equal(report.status, "ok"); assert.equal(report.observations.toolProbes, 0); assert.equal(report.observations.assetStatusProbes, 0);
  assert.ok(report.tools.every(row => row.status === "not-probed")); assert.equal(report.configured.validationCommands, 1);
  assert.equal(report.services[0]!.status, "not-probed"); assert.equal(fs.existsSync(cfg.output), false);
  const probed = await diagnoseProject(configured, { probeTools: true });
  assert.equal(probed.status, "attention"); assert.ok(probed.tools.every(row => row.status === "unavailable"));
  assert.equal(fs.existsSync(cfg.output), false); assert.ok(!JSON.stringify(probed).includes("missing-python.exe"));
}));

test("doctor reports actual Git/Python handshake only on explicit probe and keeps raw native output unchanged", async () => fixture(async cfg => {
  const configured = parseProjectConfig({ root: cfg.root, output: cfg.output, semanticAnalysis: { enabled: true, providers: ["python"] } });
  await buildProjectIndex(configured);
  const before = snapshot(cfg.output), source = snapshot(cfg.root);
  const report = await diagnoseProject(configured, { probeTools: true });
  assert.equal(report.status, "ok"); assert.equal(report.observations.toolProbes, 2);
  assert.match(report.tools.find(row => row.id === "git")!.version!, /^git version /);
  assert.match(report.tools.find(row => row.id === "python")!.version!, /^3\.(11|12)\./);
  assert.deepEqual(snapshot(cfg.output), before); assert.deepEqual(snapshot(cfg.root), source);
}));

test("doctor reports damaged authority and rebuildable derived formats without repairing bytes or opening SQLite", async () => fixture(async cfg => {
  initializeProjectIdentity(cfg);
  fs.writeFileSync(path.join(cfg.output, "knowledge/domain.json"), '{"version":99,"revisions":[]}');
  fs.writeFileSync(path.join(cfg.output, "knowledge/experiences.json"), '{"version":2,"revisions":[{}]}');
  fs.writeFileSync(path.join(cfg.output, "index.json"), '{"version":88}');
  fs.mkdirSync(path.join(cfg.output, "rag")); fs.writeFileSync(path.join(cfg.output, "rag/vectors.sqlite"), "not sqlite");
  const before = snapshot(cfg.output), report = await diagnoseProject(cfg);
  assert.equal(report.status, "attention");
  assert.equal(report.formats.find(row => row.family === "knowledge-ledger")!.status, "unsupported");
  assert.equal(report.formats.find(row => row.family === "experience-ledger")!.status, "invalid");
  assert.equal(report.formats.find(row => row.family === "source-index")!.status, "rebuild-needed");
  assert.equal(report.formats.find(row => row.path === "rag/vectors.sqlite")!.status, "not-probed");
  assert.deepEqual(snapshot(cfg.output), before);
}));

test("compatibility marker accepts existing formats, rejects unknown families and permits read-only diagnosis of future epochs", async () => fixture(async cfg => {
  assert.equal(inspectStorageCompatibility(cfg.output).marker, "absent"); assert.equal(fs.existsSync(cfg.output), false);
  const file = marker(cfg); assert.equal(inspectStorageCompatibility(cfg.output).writable, true);
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const patch of [{ schemaEpoch: 4, minWriterEpoch: 4 }, { formats: { "unknown-database": 1 } }, { formats: { "knowledge-ledger": 4 } }]) {
    fs.writeFileSync(file, JSON.stringify({ ...data, ...patch }));
    const before = snapshot(cfg.output), result = inspectStorageCompatibility(cfg.output);
    assert.equal(result.writable, false); assert.throws(() => assertWritableStorage(cfg.output), /不兼容/);
    assert.equal((await diagnoseProject(cfg)).status, "attention"); assert.deepEqual(snapshot(cfg.output), before);
  }
  fs.writeFileSync(file, JSON.stringify({ ...data, schemaEpoch: 4, minWriterEpoch: 4 }));
  assert.equal(inspectStorageCompatibility(cfg.output).readable, true);
  assert.ok(STORAGE_FORMATS.find(row => row.family === "service-job")!.read.includes(0));
  for (const value of [{ ...data, extra: 1 }, { ...data, schemaEpoch: 0 }, { ...data, minReaderEpoch: 2 }, { ...data, formats: [] }]) {
    assert.throws(() => parseStorageCompatibilityMarker(value));
  }
}));

test("future marker stops index, authority saves, cache production and HTTP server before native writes", async () => fixture(async cfg => {
  marker(cfg, { schemaEpoch: 4, minWriterEpoch: 4 });
  const before = snapshot(cfg.output), source = snapshot(cfg.root);
  let called = false;
  await assert.rejects(() => withProjectLock(cfg.output, async () => { called = true; }), /不兼容/);
  assert.equal(called, false);
  await assert.rejects(() => buildProjectIndex(cfg), /不兼容/);
  assert.throws(() => saveKnowledgeLedger(cfg, { version: 1, revisions: [] }), /不兼容/);
  assert.throws(() => saveExperiences(cfg, { version: 1, revisions: [] }), /不兼容/);
  assert.throws(() => appendEvents(cfg, []), /不兼容/);
  assert.throws(() => writeCacheFile(cfg.output, `rag/vectors/${"a".repeat(64)}/${"b".repeat(64)}.json`, "{}"), /不兼容/);
  await assert.rejects(() => startProjectServer(parseProjectConfig({ root: cfg.root, output: cfg.output, server: { tokenEnv: "ABSENT_DOCTOR_TOKEN" } })), /不兼容/);
  assert.deepEqual(snapshot(cfg.output), before); assert.deepEqual(snapshot(cfg.root), source);
  assert.equal(fs.existsSync(path.join(cfg.output, ".project.lock")), false);
}));

test("invalid, mismatched and hardlinked compatibility markers cannot silently become legacy directories", async () => fixture(cfg => {
  const file = marker(cfg), original = fs.readFileSync(file, "utf8");
  for (const raw of ["{", original.replace('"schemaEpoch":1', '"schemaEpoch":"1"'), original.replace('"projectId":"', '"projectId":"wrong-')]) {
    fs.writeFileSync(file, raw); assert.equal(inspectStorageCompatibility(cfg.output).marker, "invalid"); assert.throws(() => assertWritableStorage(cfg.output));
  }
  fs.writeFileSync(file, original);
  const alias = path.join(cfg.root, "marker-alias"); fs.linkSync(file, alias);
  assert.equal(inspectStorageCompatibility(cfg.output).writable, false);
}));

test("storage inspection recognizes compatibility marker as retained authority without a new write permission", async () => fixture(cfg => {
  marker(cfg);
  const report = inspectProjectStorage(cfg);
  assert.equal(report.status, "complete", report.blockers.join(";"));
  assert.equal(report.files.find(file => file.path === "storage-compatibility.json")!.category, "authority");
  assert.equal(report.files.find(file => file.path === "storage-compatibility.json")!.protected, true);
}));

test("doctor services use only fixed status/get_info routes and never query, read pages or generate", async () => fixture(async cfg => {
  const calls: { url: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []; for await (const part of req) chunks.push(Buffer.from(part));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    calls.push({ url: req.url!, body }); res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ code: 0, data: req.url === "/tools/list"
      ? { knowledge_id: "asset", type: "wiki", status: "ready", tools: [{ name: "search" }, { name: "read_page" }] }
      : { wiki_id: "asset", status: "ready", version: "REMOTE_RESPONSE_BODY_MUST_NOT_LEAK" } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const configured = parseProjectConfig({ root: cfg.root, output: cfg.output,
      knowledgeServices: [{ id: "test", type: "tencentdb-agent-memory", enabled: true, baseUrl: url, namespace: "fixture",
        assets: [{ id: "asset", kind: "wiki", repositories: ["root"] }] }],
      ai: { type: "chat-completions", baseUrl: url, model: "never-generate" }, rag: { embedding: { baseUrl: url, model: "never-embed" } } });
    await diagnoseProject(configured); assert.equal(calls.length, 0);
    const report = await diagnoseProject(configured, { probeServices: true });
    assert.equal(report.services.find(row => row.id === "knowledge:test:asset")!.status, "ok");
    assert.equal(report.services.find(row => row.id === "generation")!.status, "unsupported");
    assert.equal(report.services.find(row => row.id === "embedding")!.status, "unsupported");
    assert.deepEqual(calls.map(call => call.url), ["/tools/list", "/tools/call"]);
    assert.equal(calls[1]!.body.tool_name, "get_info"); assert.ok(!JSON.stringify(report).includes("REMOTE_RESPONSE_BODY"));
    assert.ok(!JSON.stringify(report).includes(url)); assert.equal(fs.existsSync(cfg.output), false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}));

test("doctor cancellation and CLI argument errors do not run downstream work", async () => fixture(async (cfg, directory) => {
  const file = path.join(directory, "config.json"); fs.writeFileSync(file, JSON.stringify(cfg));
  for (const args of [["--apply"], ["--question", "no"], ["--probe-tools", "--probe-tools"], ["--config", file]]) {
    await assert.rejects(() => projectMain(["doctor", "--config", file, ...args]));
  }
  await assert.rejects(() => projectMain(["index", "--config", file, "--probe-tools"]));
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => withCancellation(controller.signal, () => diagnoseProject(cfg, { probeTools: true, probeServices: true })));
  assert.equal(await projectMain(["doctor", "--config", file]), 0); assert.equal(fs.existsSync(cfg.output), false);
}));

test("doctor service authentication failure is recorded without raw response, repeated calls or later asset probing", async () => fixture(async cfg => {
  let requests = 0;
  const server = http.createServer((_req, res) => { requests++; res.writeHead(401); res.end("SERVICE_PRIVATE_RESPONSE"); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const configured = parseProjectConfig({ root: cfg.root, output: cfg.output,
      knowledgeServices: [{ id: "failed", type: "tencentdb-agent-memory", enabled: true,
        baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, namespace: "test",
        assets: ["first", "second"].map(id => ({ id, kind: "wiki", repositories: ["root"] })) }] });
    const result = await diagnoseProject(configured, { probeServices: true });
    assert.equal(requests, 1); assert.equal(result.status, "attention");
    assert.equal(result.services[0]!.reason, "asset-status-http");
    assert.equal(result.services[1]!.reason, "prior-asset-probe-failed-no-retry");
    assert.ok(!JSON.stringify(result).includes("SERVICE_PRIVATE_RESPONSE")); assert.equal(fs.existsSync(cfg.output), false);
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}));
