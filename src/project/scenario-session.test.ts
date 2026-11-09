/** B 阶段真实检索路径反例；模型向量只使用本机回环协议，不调用远程服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, acceptedKnowledgeContext, loadKnowledgeLedger, saveKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, acceptedExperienceContext, saveExperiences, type ExperienceRevision } from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { projectIdentity } from "./identity";
import { projectContext } from "./context";
import { ragContext } from "./rag";
import { createScenarioSession, type ScenarioSession } from "./scenario-session";
import { loadScenarioDeclaration } from "./scenario-config";
import { collectMemoryEligibility, directMemoryEligibility, type MemoryEligibility } from "./memory-eligibility";
import type { ProjectConfig, ProjectIndex, ScenarioCondition, ScenarioRule, ScenarioTaskDeclaration } from "./types";

const predicate = (id: string, field: ScenarioCondition["field"], value: string): ScenarioCondition =>
  ({ id, field, operator: field === "scope.languages" ? "contains" : "eq", value });
const rule = (task = "ask", forbidden: ScenarioCondition[] = []): ScenarioRule =>
  ({ version: 1, mode: "conditions", requiresAll: [predicate("task", "task.kind", task)], forbidsAny: forbidden, prefersAll: [] });
const scopeOnly: ScenarioRule = { version: 1, mode: "scope-only", requiresAll: [], forbidsAny: [], prefersAll: [] };

/** 临时工程固定输出边界；长 JS 文件使首轮前三个片段均来自同一实际观察文件。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex, base: string) => Promise<void> | void,
  mode: "off" | "observe" | "enforce" = "observe", java = false): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-scenario-session-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "payment.js"), Array.from({ length: 180 }, (_, i) => `// payment boundary ${i}`).join("\n") + "\nexport const payment = 1;\n");
    if (java) fs.writeFileSync(path.join(root, "Legacy.java"), "class Legacy { int amount; }\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "scenario-session-fixture", contextChars: 22000,
      maxReadFiles: 1, memoryGovernance: { scenario: { mode, maxEntries: 2000, maxFacts: 128 } } });
    const index = await buildProjectIndex(cfg);
    const artifact = path.join(cfg.output, "audit.json"); fs.writeFileSync(artifact, "{}");
    recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "scenario-session-fixture",
      summary: "payment boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
    await action(cfg, index, base);
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-scenario-session-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

function knowledge(index: ProjectIndex, digit: string, label: string, scenarioRule?: ScenarioRule): KnowledgeRevision {
  return { id: digit.repeat(24), revision: 1, kind: "rule", title: `payment ${label}`, statement: `${label}: validate payment boundaries.`,
    evidence: ["F:root/payment.js"], uncertainties: [], decision: "accepted", origin: "human", rationale: "checked source and rule",
    createdAt: "2026-11-03T00:00:00Z", anchors: bindEvidence(index, ["F:root/payment.js"]), lifecycle: "active",
    ...(scenarioRule ? { scenarioRule } : {}) };
}
function experience(cfg: ProjectConfig, index: ProjectIndex, digit: string, label: string, scenarioRule?: ScenarioRule): ExperienceRevision {
  const draft = { title: `payment ${label}`, problem: `payment ${label}`, conditions: ["current payment implementation"],
    solution: "Validate the lower boundary.", contraindications: [], repositories: ["root"],
    sourceEvents: [loadEvents(cfg)[0]!.id], evidence: ["F:root/payment.js"] };
  return { ...draft, ...bindExperience(draft, index, cfg), id: digit.repeat(24), revision: 1, project: projectIdentity(cfg),
    decision: "accepted", origin: "human", rationale: "checked current event and rule", createdAt: "2026-11-03T00:00:00Z",
    lifecycle: "active", ...(scenarioRule ? { scenarioRule } : {}) };
}

/** 本机固定向量服务记录实际请求，允许在记忆批次等待期间注入真实文件变化。 */
async function embeddingServer(action: (baseUrl: string, sent: string[][]) => Promise<void>,
  onMemory?: (inputs: string[]) => void): Promise<void> {
  const sent: string[][] = [];
  const server = http.createServer((request, response) => {
    let body = ""; request.setEncoding("utf8"); request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { input: string[] }; sent.push(payload.input);
      if (payload.input.some((input) => /NETWORK_MEMORY/.test(input))) onMemory?.(payload.input);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: payload.input.map((_input, index) => ({ index, embedding: [1, 0] })) }));
    });
  });
  server.keepAliveTimeout = 1;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address(); assert.ok(address && typeof address === "object");
    await action(`http://127.0.0.1:${address.port}/v1`, sent);
  } finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

function enableMemoryVectors(cfg: ProjectConfig, baseUrl: string): void {
  cfg.rag = { maxChunks: 2000, maxIndexChunks: 20000, embedding: { baseUrl, model: "scenario-fixture", timeoutMs: 3000 },
    memory: { enabled: true, maxEntries: 2000, minSimilarity: 0.35 } };
}

test("off/observe/enforce真实词法路径执行相同基础门禁和各自legacy策略", async () => {
  for (const mode of ["off", "observe", "enforce"] as const) await fixture(async (cfg, index) => {
    const k = [knowledge(index, "1", "MATCHED", rule()), knowledge(index, "2", "BLOCKED", rule("develop")),
      knowledge(index, "3", "UNKNOWN", rule("ask", [predicate("intent", "task.intent", "refund")])),
      knowledge(index, "4", "LEGACY"), knowledge(index, "5", "SCOPE", scopeOnly),
      { ...knowledge(index, "6", "ARCHIVED", scopeOnly), lifecycle: "archived" as const },
      { ...knowledge(index, "7", "CANDIDATE", rule()), decision: "candidate" as const }];
    const x = [experience(cfg, index, "8", "X_MATCHED", rule()), experience(cfg, index, "9", "X_UNKNOWN", rule("ask", [predicate("intent", "task.intent", "refund")])),
      experience(cfg, index, "a", "X_LEGACY"), experience(cfg, index, "b", "X_SCOPE", scopeOnly)];
    saveKnowledgeLedger(cfg, { version: 2, revisions: k, appliedOperations: [] });
    saveExperiences(cfg, { version: 2, revisions: x, appliedOperations: [] });
    const context = await ragContext(index, "payment", cfg);
    assert.equal(context.evidence.has(`K:${k[0]!.id}:1`), mode !== "off");
    assert.equal(context.evidence.has(`X:${x[0]!.id}:1`), mode !== "off");
    assert.equal(context.evidence.has(`K:${k[3]!.id}:1`), mode !== "enforce");
    assert.equal(context.evidence.has(`X:${x[2]!.id}:1`), mode !== "enforce");
    assert.equal(context.evidence.has(`K:${k[4]!.id}:1`), true); assert.equal(context.evidence.has(`X:${x[3]!.id}:1`), true);
    for (const i of [1, 2, 5, 6]) assert.equal(context.evidence.has(`K:${k[i]!.id}:1`), false);
    assert.equal(context.evidence.has(`X:${x[1]!.id}:1`), false);
    assert.deepEqual(context.trace.scenario!.selected.slice().sort(), [...context.evidence].filter((ref) => /^[KX]:/.test(ref)).sort());
  }, mode);
});

test("同步store和context不接受伪造资格或高分映射绕过强制条件", async () => fixture(async (cfg, index) => {
  const k = knowledge(index, "1", "BLOCKED", rule("develop"));
  const x = experience(cfg, index, "2", "BLOCKED_X", rule("develop"));
  saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [] }); saveExperiences(cfg, { version: 2, revisions: [x], appliedOperations: [] });
  const ranking = new Map([[`K:${k.id}:1`, 100], [`X:${x.id}:1`, 100]]);
  assert.equal(acceptedKnowledgeContext(index, cfg, "payment", 4000, ranking).evidence.length, 0);
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000, ranking).evidence.length, 0);
  assert.throws(() => acceptedKnowledgeContext(index, cfg, "payment", 4000, ranking, {} as MemoryEligibility), /伪造/);
  assert.equal(projectContext(index, "payment", cfg).trace.scenario!.selected.length, 0);
  const fake = { evaluate: () => true, assertCurrent: () => {}, begin: () => 1, currentRound: 1 } as unknown as ScenarioSession;
  assert.throws(() => collectMemoryEligibility(index, cfg, "payment", new Set(["root"]), fake), /伪造/);
  await assert.rejects(() => ragContext(index, "payment", cfg, [], { scenarioSession: fake }), /伪造/);
  assert.throws(() => projectContext(index, "payment", cfg, [], { scenarioSession: fake }), /伪造/);
  const real = createScenarioSession(index, cfg, "ask", "payment");
  assert.throws(() => Object.assign(real, { evaluate: () => true }), TypeError);
}, "enforce"));

test("直接经验过滤未知仓库保持空召回，与索引交集一致且声明仍严格拒绝未知仓库", async () => fixture((cfg, index) => {
  const x = experience(cfg, index, "1", "FILTER_SCOPE", scopeOnly);
  saveExperiences(cfg, { version: 2, revisions: [x], appliedOperations: [] });
  const ranking = new Map([[`X:${x.id}:1`, 100]]);
  assert.deepEqual(acceptedExperienceContext(index, cfg, "payment", new Set(["another-service"]), 4000, ranking).evidence, []);
  assert.deepEqual(acceptedExperienceContext(index, cfg, "payment", new Set(), 4000, ranking).evidence, []);
  assert.deepEqual(acceptedExperienceContext(index, cfg, "payment", new Set(["root", "another-service"]), 4000, ranking).evidence, [`X:${x.id}:1`]);
  assert.deepEqual(directMemoryEligibility(index, cfg, "payment", new Set(["another-service"])).session.report().rounds, []);
  const unobserved = directMemoryEligibility(index, cfg, "payment", new Set(["root"])).session.report().rounds[0]!.snapshot;
  assert.equal(unobserved.facts.find((fact) => fact.key === "scope.languages")!.coverage.complete, false);
  assert.throws(() => createScenarioSession(index, cfg, "ask", "payment", { repositories: ["another-service"] }), /未索引/);
}, "enforce"));

test("实际观察范围首轮部分语言缺失unknown，补读禁止语言后blocked且不继承旧事实", async () => fixture(async (cfg, index) => {
  const k = knowledge(index, "1", "NO_JAVA", rule("ask", [predicate("java", "scope.languages", "java")]));
  saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [] });
  const session = createScenarioSession(index, cfg, "ask", "payment");
  const first = await ragContext(index, "payment", cfg, [], { scenarioSession: session });
  assert.equal(first.trace.scenario!.evaluations[0]!.result, "unknown");
  assert.deepEqual(first.files, ["root/payment.js"]);
  const second = await ragContext(index, "payment", cfg, [{ id: "root/Legacy.java" }], { scenarioSession: session });
  assert.equal(second.trace.scenario!.evaluations[0]!.result, "blocked");
  assert.deepEqual(second.files, ["root/Legacy.java"]); assert.equal(second.evidence.has(`K:${k.id}:1`), false);
  const report = session.report();
  assert.equal(report.currentRound, 2);
  assert.deepEqual(report.rounds[1]!.snapshot.selectedFileIds, ["root/Legacy.java"]);
  assert.deepEqual(report.rounds[1]!.snapshot.facts.find((fact) => fact.key === "scope.languages")!.coverage.fileIds, ["root/Legacy.java"]);
  assert.equal(second.evidence.has("F:root/payment.js"), false);
  assert.equal(report.rounds[0]!.snapshot.facts.find((fact) => fact.key === "scope.languages")!.coverage.complete, false);
  await session.verify();
}, "observe", true));

test("未匹配替代者不能复活已被其显式替代的旧知识", async () => fixture(async (cfg, index) => {
  const old = knowledge(index, "1", "OLD", scopeOnly), next = { ...knowledge(index, "2", "REPLACEMENT", rule("develop")), supersedes: [old.id] };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [old, next], appliedOperations: [] });
  const context = await ragContext(index, "payment", cfg);
  assert.equal(context.evidence.has(`K:${old.id}:1`), false); assert.equal(context.evidence.has(`K:${next.id}:1`), false);
  assert.equal(context.trace.scenario!.evaluations.length, 1);
}, "enforce"));

test("embedding只收到场景matched候选，向量高相似度不放行blocked与unknown", async () => fixture(async (cfg, index) => {
  const allowed = knowledge(index, "1", "NETWORK_MEMORY_ALLOWED", rule()), denied = knowledge(index, "2", "NETWORK_MEMORY_DENIED", rule("develop"));
  const unknown = experience(cfg, index, "3", "NETWORK_MEMORY_UNKNOWN", rule("ask", [predicate("intent", "task.intent", "refund")]));
  saveKnowledgeLedger(cfg, { version: 2, revisions: [allowed, denied], appliedOperations: [] });
  saveExperiences(cfg, { version: 2, revisions: [unknown], appliedOperations: [] });
  await embeddingServer(async (baseUrl, sent) => {
    enableMemoryVectors(cfg, baseUrl);
    const context = await ragContext(index, "payment", cfg);
    const texts = sent.flat(); assert.ok(texts.some((text) => text.includes("NETWORK_MEMORY_ALLOWED")));
    assert.equal(texts.some((text) => text.includes("NETWORK_MEMORY_DENIED")), false);
    assert.equal(texts.some((text) => text.includes("NETWORK_MEMORY_UNKNOWN")), false);
    assert.deepEqual(context.trace.memory!.selected.map((item) => item.reference), [`K:${allowed.id}:1`]);
  });
}, "enforce"));

test("记忆向量等待期间规则修订或源码变化拒绝旧结果", async () => {
  for (const changed of ["rule", "source"] as const) await fixture(async (cfg, index) => {
    const k = knowledge(index, "1", "NETWORK_MEMORY_ALLOWED", rule());
    saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [] });
    let injected = false;
    await embeddingServer(async (baseUrl) => {
      enableMemoryVectors(cfg, baseUrl);
      await assert.rejects(() => ragContext(index, "payment", cfg), /规则|依据|源码已变化/);
      assert.equal(injected, true);
    }, () => {
      if (injected) return; injected = true;
      if (changed === "source") fs.appendFileSync(path.join(cfg.root, "payment.js"), "// source changed during embedding\n");
      else { const ledger = loadKnowledgeLedger(cfg); saveKnowledgeLedger(cfg, { ...ledger, revisions: [...ledger.revisions,
        { ...k, revision: 2, scenarioRule: rule("develop") }] }); }
    });
  }, "enforce");
});

test("独立场景条目与事实预算不依赖embedding且不能跳过强制规则", async () => fixture(async (cfg, index) => {
  saveKnowledgeLedger(cfg, { version: 2, revisions: [knowledge(index, "1", "ONE", rule()), knowledge(index, "2", "TWO", rule())], appliedOperations: [] });
  cfg.memoryGovernance!.scenario.maxEntries = 1;
  await assert.rejects(() => ragContext(index, "payment", cfg), /maxEntries/);
  cfg.memoryGovernance!.scenario.maxEntries = 2000; cfg.memoryGovernance!.scenario.maxFacts = 1;
  assert.throws(() => projectContext(index, "payment", cfg), /maxFacts/);
}, "enforce"));

test("发布复核原声明对象文件和配置，报告副本不能篡改许可或掩盖来源变化", async () => fixture(async (cfg, index, base) => {
  const k = knowledge(index, "1", "MATCHED", rule()); saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [] });
  const declaration: ScenarioTaskDeclaration = { intent: "purchase", repositories: ["root"] };
  const session = createScenarioSession(index, cfg, "ask", "payment", declaration);
  await ragContext(index, "payment", cfg, [], { scenarioSession: session });
  const report = session.report(); report.rounds[0]!.selected = ["forged"];
  assert.notDeepEqual(session.report().rounds[0]!.selected, ["forged"]);
  declaration.intent = "refund"; await assert.rejects(() => session.verify(), /声明/);
  const file = path.join(base, "declaration.json"); fs.writeFileSync(file, JSON.stringify({ intent: "purchase" }));
  const fromFile = loadScenarioDeclaration(file), fileSession = createScenarioSession(index, cfg, "ask", "payment", fromFile);
  await ragContext(index, "payment", cfg, [], { scenarioSession: fileSession });
  assert.match(fileSession.report().declarationSourceHash!, /^[a-f0-9]{64}$/);
  fs.writeFileSync(file, JSON.stringify({ intent: "refund" })); await assert.rejects(() => fileSession.verify(), /声明/);
  const configSession = createScenarioSession(index, cfg, "ask", "payment");
  await ragContext(index, "payment", cfg, [], { scenarioSession: configSession });
  cfg.memoryGovernance!.scenario.mode = "off"; await assert.rejects(() => configSession.verify(), /配置/);
  assert.equal(configSession.report().mode, "enforce");
}, "enforce"));

test("来源与选中相同的不同轮次hash稳定，输入和未知声明仓库仍独立拒绝", async () => fixture(async (cfg, index) => {
  const k = knowledge(index, "1", "MATCHED", rule()); saveKnowledgeLedger(cfg, { version: 2, revisions: [k], appliedOperations: [] });
  assert.throws(() => createScenarioSession(index, cfg, "ask", "payment", { repositories: ["unknown"] }, { explicitRepositories: ["root"] }), /未索引/);
  const session = createScenarioSession(index, cfg, "ask", "payment");
  await ragContext(index, "payment", cfg, [], { scenarioSession: session }); const first = session.selectedMemoryHash();
  await ragContext(index, "payment", cfg, [], { scenarioSession: session }); assert.equal(session.selectedMemoryHash(), first);
  await assert.rejects(() => ragContext(index, "changed input", cfg, [], { scenarioSession: session }), /输入/);
}, "enforce"));
