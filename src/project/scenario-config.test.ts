/** 场景 B 阶段输入边界测试：严格配置、声明来源、CLI 和固定项目 HTTP；不调用外部模型。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { fetch } from "undici";
import {
  loadScenarioDeclaration, parseMemoryGovernance, parseScenarioDeclaration, scenarioDeclarationHash,
  scenarioDeclarationSource, scenarioGovernance, verifyScenarioDeclaration,
} from "./scenario-config";
import { parseProjectConfig } from "./config";
import { taskFingerprint } from "./policies";
import { projectMain } from "./cli";
import { parseJobInput, type JobInput } from "./service-actions";
import { parseServerConfig } from "./server-config";
import { startProjectServer } from "./server";
import { run } from "../exec";
import type { ProjectConfig, ScenarioTaskDeclaration } from "./types";
import { buildProjectIndex } from "./index";
import { inspectScenario } from "./scenario-inspect";
import { bindEvidence, saveKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, saveExperiences, type ExperienceRevision } from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { projectIdentity } from "./identity";
import { parseScenarioRule } from "./scenario-rules";

/** 独占临时范围；清理只针对已核对的测试目录。 */
async function fixture(action: (directory: string, cfg: ProjectConfig) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "scenario-config-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "app.ts"), "export const value = 1;\n");
    const policy = path.join(directory, "policy.md"); fs.writeFileSync(policy, "只报告有证据的结论。\n");
    await action(directory, parseProjectConfig({ root, output: path.join(directory, "out"), policies: { review: policy, retrieval: policy } }));
  } finally {
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith("scenario-config-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("scenario config: explicit governance defaults off independently of embedding", async () => fixture(async (_directory, cfg) => {
  assert.equal(parseMemoryGovernance(undefined), undefined);
  assert.deepEqual(scenarioGovernance(cfg), { mode: "off", maxFacts: 128, maxEntries: 2000 });
  assert.deepEqual(parseMemoryGovernance({}), { scenario: { mode: "off", maxFacts: 128, maxEntries: 2000 } });
  const parsed = parseProjectConfig({ root: cfg.root, output: cfg.output, memoryGovernance: { scenario: { mode: "enforce" } } });
  assert.equal(parsed.memoryGovernance!.scenario.mode, "enforce"); assert.equal(parsed.rag?.embedding, undefined);
  assert.deepEqual(parseMemoryGovernance({ scenario: { mode: "observe", maxFacts: 1, maxEntries: 20000 } }),
    { scenario: { mode: "observe", maxFacts: 1, maxEntries: 20000 } });
}));

test("scenario config: explicit null, invalid budgets and unknown maintenance fields fail", () => {
  for (const raw of [
    null, [], { scenario: null }, { maintenance: { future: false } }, { scenario: { maintenance: false } },
    { scenario: { mode: null } }, { scenario: { mode: "shadow" } }, { scenario: { mode: true } },
    ...[null, 0, 129, "128", NaN, 1.5].map((maxFacts) => ({ scenario: { maxFacts } })),
    ...[null, 0, 20001, "2000", Infinity, 1.5].map((maxEntries) => ({ scenario: { maxEntries } })),
  ]) assert.throws(() => parseMemoryGovernance(raw));
});

test("scenario config: mode and budget changes alter task fingerprints", async () => fixture(async (_directory, cfg) => {
  const original = taskFingerprint(cfg);
  for (const scenario of [
    { mode: "observe", maxFacts: 128, maxEntries: 2000 }, { mode: "off", maxFacts: 127, maxEntries: 2000 },
    { mode: "off", maxFacts: 128, maxEntries: 1999 },
  ] as const) {
    cfg.memoryGovernance = { scenario: { ...scenario } }; assert.notEqual(taskFingerprint(cfg), original);
  }
  cfg.memoryGovernance = parseMemoryGovernance({}); assert.equal(taskFingerprint(cfg), original);
}));

test("scenario declarations: strict frozen DTO keeps case and repository IDs, including Unicode", () => {
  const raw = { intent: "Online-refund", repositories: ["root", "订单服务"] };
  const declaration = parseScenarioDeclaration(raw);
  assert.deepEqual(declaration, raw); assert.ok(Object.isFrozen(declaration)); assert.ok(Object.isFrozen(declaration.repositories));
  raw.repositories.push("another"); assert.deepEqual(declaration.repositories, ["root", "订单服务"]);
  assert.throws(() => { declaration.intent = "changed"; });
  assert.throws(() => { declaration.repositories!.push("changed"); });
  assert.deepEqual(parseScenarioDeclaration(undefined), {});
  assert.equal(scenarioDeclarationHash({ repositories: ["a", "b"] }), scenarioDeclarationHash({ repositories: ["b", "a"] }));
  assert.notEqual(scenarioDeclarationHash({}), scenarioDeclarationHash({ repositories: [] }));
  assert.notEqual(scenarioDeclarationHash({ intent: "Refund" }), scenarioDeclarationHash({ intent: "refund" }));
});

test("scenario declarations: rejected fields cannot introduce verified facts, source, rules or local paths", () => {
  for (const raw of [
    null, [], { intent: null }, { intent: "" }, { intent: "x".repeat(257) }, { intent: "secret\nline" },
    { repositories: null }, { repositories: ["root", "root"] }, { repositories: Array.from({ length: 201 }, (_, i) => `r${i}`) },
    { repositories: [1] }, ...["../root", "root/src", "root\\src", "C:\\source", "/source", "CON", ".git", "root.", "root\x7f"].map((id) => ({ repositories: [id] })),
    ...["facts", "source", "providerVersion", "paths", "rules", "evaluations", "confidence", "verified"].map((field) => ({ [field]: "forged" })),
    JSON.parse('{"__proto__":{"verified":true}}'),
  ]) assert.throws(() => parseScenarioDeclaration(raw));
});

test("scenario declaration files: origin hash survives normalization and rejects changes before publication", async () => fixture(async (directory) => {
  const file = path.join(directory, "scenario.json"); fs.writeFileSync(file, '{"intent":"online-refund","repositories":["root"]}');
  const declaration = loadScenarioDeclaration(file); const source = scenarioDeclarationSource(declaration)!;
  assert.equal(source.path, file); assert.match(source.sourceHash, /^[a-f0-9]{64}$/); assert.deepEqual(Object.keys(declaration), ["intent", "repositories"]);
  verifyScenarioDeclaration(declaration);
  const normalized = parseScenarioDeclaration(declaration); assert.deepEqual(scenarioDeclarationSource(normalized), source);
  fs.writeFileSync(file, '{"intent":"offline-reconciliation","repositories":["root"]}');
  assert.throws(() => verifyScenarioDeclaration(declaration), /已变化/); assert.throws(() => verifyScenarioDeclaration(normalized), /已变化/);
  fs.unlinkSync(file); assert.throws(() => verifyScenarioDeclaration(declaration), /读取/);
  verifyScenarioDeclaration(parseScenarioDeclaration({ intent: "http-input" })); verifyScenarioDeclaration(undefined);
}));

test("scenario declaration files: size, UTF-8, malformed JSON and nonfiles fail without leaking contents", async () => fixture(async (directory) => {
  const file = path.join(directory, "scenario.json");
  fs.writeFileSync(file, '{"intent":"private-marker",broken}');
  assert.throws(() => loadScenarioDeclaration(file), (error: Error) => /JSON/.test(error.message) && !error.message.includes("private-marker"));
  fs.writeFileSync(file, Buffer.from([0xff, 0xfe, 0x7b])); assert.throws(() => loadScenarioDeclaration(file), /UTF-8/);
  fs.writeFileSync(file, "x".repeat(16385)); assert.throws(() => loadScenarioDeclaration(file), /16KB/);
  fs.writeFileSync(file, '{"intent":"ok","facts":[]}'); assert.throws(() => loadScenarioDeclaration(file), /仅支持/);
  assert.throws(() => loadScenarioDeclaration(directory));
}));

test("scenario HTTP input: declarations accepted only by generation and explicitly named inspection actions", () => {
  for (const raw of [
    { action: "ask", question: "q" }, { action: "explain" }, { action: "audit", scope: "root" },
    { action: "develop", requirement: "r" }, { action: "knowledge-extract" }, { action: "experience-extract", scope: "root" },
    { action: "scenario-inspect", question: "q", taskKind: "develop" },
  ]) {
    const input = parseJobInput({ ...raw, scenario: { intent: "online-refund", repositories: ["root"] } });
    assert.equal(input.scenario!.intent, "online-refund"); assert.ok(Object.isFrozen(input.scenario));
  }
  for (const raw of [
    { action: "index", scenario: {} }, { action: "sync", scenario: {} }, { action: "knowledge-list", scenario: {} },
    { action: "ask", question: "q", taskKind: "audit" }, { action: "ask", question: "q", scenario: { source: "observed" } },
    { action: "ask", question: "q", scenario: null }, { action: "scenario-inspect", question: "q" },
    { action: "scenario-inspect", question: "q", taskKind: "deploy" }, { action: "scenario-inspect", taskKind: "ask" },
  ]) assert.throws(() => parseJobInput(raw));
  const defaultServer = parseServerConfig({ tokenEnv: "TOKEN" }); assert.equal(defaultServer.allowedActions.includes("scenario-inspect"), false);
  assert.deepEqual(parseServerConfig({ tokenEnv: "TOKEN", allowedActions: ["scenario-inspect"] }).allowedActions, ["scenario-inspect"]);
});

test("scenario CLI input: new flags are scoped and mutually exclusive before source/model access", async () => {
  for (const args of [
    ["index", "--intent", "x"], ["completions", "--intent", "x"], ["knowledge-list", "--scenario-file", "missing.json"],
    ["ask", "--question", "q", "--task-kind", "audit"], ["scenario-inspect", "--question", "q"],
    ["scenario-inspect", "--question", "q", "--task-kind", "deploy"], ["scenario-inspect", "--task-kind", "ask"],
    ["ask", "--question", "q", "--intent", "x", "--scenario-file", "missing.json"],
    ["ask", "--question", "q", "--intent", ""], ["scenario-inspect", "--task-kind", "ask", "--question", "q", "--base", "HEAD"],
  ]) await assert.rejects(projectMain(args));
});

test("scenario config-check: summaries expose mode without network or declaration contents", async () => fixture(async (directory, cfg) => {
  const file = path.join(directory, "config.json");
  fs.writeFileSync(file, JSON.stringify({ root: cfg.root, output: cfg.output, memoryGovernance: { scenario: { mode: "observe" } } }));
  const result = await run(process.execPath, [path.join(__dirname, "cli.js"), "config-check", "--config", file], { timeoutMs: 15000 });
  assert.equal(result.code, 0); assert.equal(JSON.parse(result.stdout).scenarioMode, "observe");
}));

test("scenario HTTP server: inspector is disabled by default; permitted declarations reach fixed executor", async () => fixture(async (_directory, cfg) => {
  const env = "CC_SCENARIO_HTTP_TEST_TOKEN"; const previous = process.env[env]; process.env[env] = "synthetic-scenario-token-at-least-32-characters";
  cfg.server = parseServerConfig({ tokenEnv: env, port: 0, maxBodyBytes: 2048 });
  const received: JobInput[] = [];
  const service = await startProjectServer(cfg, async (input) => { received.push(input); return { ok: true }; });
  const url = `http://127.0.0.1:${(service.server.address() as AddressInfo).port}/v1/jobs`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env[env]}` }, body: JSON.stringify(body) });
  try {
    const disabled = await post({ action: "scenario-inspect", question: "q", taskKind: "ask" }); assert.equal(disabled.status, 403); await disabled.arrayBuffer();
    const invalid = await post({ action: "ask", question: "q", scenario: { facts: [], source: "observed" } }); assert.equal(invalid.status, 400); await invalid.arrayBuffer();
    const accepted = await post({ action: "ask", question: "q", scenario: { intent: "online-refund", repositories: ["root"] } });
    assert.equal(accepted.status, 202); await accepted.arrayBuffer();
    for (let i = 0; i < 100 && received.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(received.length, 1); assert.deepEqual(received[0]!.scenario, { intent: "online-refund", repositories: ["root"] } satisfies ScenarioTaskDeclaration);
  } finally {
    await service.close(); if (previous === undefined) delete process.env[env]; else process.env[env] = previous;
  }
}));

test("scenario-inspect: enabled memory/embedding still make zero requests and preserve K/X bytes and vector cache absence", async () => fixture(async (directory, cfg) => {
  let requests = 0;
  const endpoint = http.createServer((request, response) => {
    requests++; request.resume(); response.statusCode = 500; response.end("diagnostic-must-not-call-provider");
  });
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  try {
    const baseUrl = `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`;
    cfg.rag = { maxChunks: 20, embedding: { baseUrl, model: "synthetic-embedding", timeoutMs: 1000 },
      memory: { enabled: true, maxEntries: 2000, minSimilarity: 0.35 } };
    cfg.ai = { type: "chat-completions", baseUrl, model: "synthetic-model", timeoutMs: 1000 };
    cfg.memoryGovernance = { scenario: { mode: "observe", maxFacts: 128, maxEntries: 2000 } };
    cfg.graph!.enabled = false;
    const index = await buildProjectIndex(cfg);
    const evidence = ["F:root/app.ts"];
    const scenarioRule = parseScenarioRule({ version: 1, mode: "scope-only" });
    const knowledge: KnowledgeRevision = { id: "a".repeat(24), revision: 1, kind: "rule", title: "value inspection",
      statement: "Inspect the current value definition.", evidence, uncertainties: [], decision: "accepted", origin: "human",
      rationale: "Synthetic reviewer checked the source.", createdAt: "2026-11-03T00:00:00.000Z", lifecycle: "active",
      scenarioRule, anchors: bindEvidence(index, evidence) };
    saveKnowledgeLedger(cfg, { version: 2, revisions: [knowledge], appliedOperations: [] });
    const artifact = path.join(cfg.output, "inspection-event.json"); fs.writeFileSync(artifact, "{}");
    recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic-value-inspection",
      summary: "value inspection", outcome: "needs-verification", evidence }]);
    const draft = { title: "value inspection lesson", problem: "value inspection", conditions: ["current root source"],
      solution: "Read the value definition before proposing a change.", contraindications: ["unread source"], repositories: ["root"],
      sourceEvents: [loadEvents(cfg)[0]!.id], evidence };
    const experience: ExperienceRevision = { ...draft, ...bindExperience(draft, index, cfg), id: "b".repeat(24), revision: 1,
      project: projectIdentity(cfg), decision: "accepted", origin: "human", rationale: "Synthetic reviewer checked the event.",
      createdAt: "2026-11-03T00:00:00.000Z", lifecycle: "active", scenarioRule };
    saveExperiences(cfg, { version: 2, revisions: [experience], appliedOperations: [] });
    const ledgerPaths = [path.join(cfg.output, "knowledge/domain.json"), path.join(cfg.output, "knowledge/experiences.json")];
    const originalBytes = ledgerPaths.map((file) => fs.readFileSync(file));
    const ragDirectory = path.join(cfg.output, "rag"); assert.equal(fs.existsSync(ragDirectory), false);
    const result = await inspectScenario(index, cfg, "ask", "value inspection", "root", parseScenarioDeclaration({ intent: "value-inspection" })) as {
      directory: string; retrieval: { memory?: unknown; embedding?: unknown };
    };
    assert.ok(fs.existsSync(path.join(result.directory, "scenario.json")));
    assert.equal(result.retrieval.memory, undefined); assert.equal(result.retrieval.embedding, undefined);
    const configFile = path.join(directory, "inspection.config.json"); fs.writeFileSync(configFile, JSON.stringify(cfg));
    const declarationFile = path.join(directory, "inspection.scenario.json"); fs.writeFileSync(declarationFile, '{"intent":"value-inspection","repositories":["root"]}');
    const cli = await run(process.execPath, [path.join(__dirname, "cli.js"), "scenario-inspect", "--config", configFile,
      "--task-kind", "ask", "--question", "value inspection", "--scope", "root", "--scenario-file", declarationFile], { timeoutMs: 15000 });
    assert.equal(cli.code, 0, cli.stderr);
    assert.ok(fs.existsSync(path.join((JSON.parse(cli.stdout) as { directory: string }).directory, "scenario.json")));
    assert.equal(requests, 0, "诊断不能调用配置中的模型或向量端点");
    assert.equal(fs.existsSync(ragDirectory), false, "诊断不能创建源码SQLite或K/X JSON向量缓存");
    ledgerPaths.forEach((file, i) => assert.deepEqual(fs.readFileSync(file), originalBytes[i], "诊断不能改写K/X权威账本"));
  } finally {
    endpoint.closeAllConnections(); await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  }
}));
