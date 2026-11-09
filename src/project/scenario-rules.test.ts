/** 场景纯规则的固定反例测试；合成 DTO 不调用模型、网络或项目文件。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import type { ScenarioCondition, ScenarioFact, ScenarioOperator, ScenarioRule, ScenarioValue, TaskScenario } from "./types";
import { collectTaskScenario } from "./scenario-facts";
import {
  evaluateScenarioRule, parseScenarioRule, scenarioRuleHash, scenarioRuleSemanticHash, scenarioSnapshotHash, validateScenarioFacts,
} from "./scenario-rules";
import { createHash } from "node:crypto";

/** 固定完整引用，不能用只有 ID 的检索缓存引用。 */
const MEMORY = `X:${"a".repeat(24)}:1`;
/** 测试专用 SHA-256。 */
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** 最小完整观察范围：两个已索引文件，并明确声明业务意图。 */
function scenario(): TaskScenario {
  return collectTaskScenario({
    index: { version: 1, projectId: "rules-test", root: "unused", generatedAt: "unused", repositories: [{ id: "root", root: "unused", git: false, head: null }],
      inventory: { root: ["A.java", "B.ts"] }, history: {}, omissions: [], reusedFiles: 0,
      files: ["A.java", "B.ts"].map((path, i) => ({ id: `root/${path}`, repo: "root", path, language: i === 0 ? "Java" : "TypeScript",
        hash: digest(path), bytes: 0, text: "", kind: "code", truncated: false, symbols: [], imports: [] })) },
    taskKind: "develop", inputHash: digest("task"), sourceBaseline: digest("baseline"), retrievalRepositories: ["root"],
    explicitRepositories: ["root"], intent: "online-refund",
  });
}

/** 从明确条件创建规则，不包含默认人工批准逻辑。 */
function rule(requiresAll: ScenarioCondition[], forbidsAny: ScenarioCondition[] = [], prefersAll: ScenarioCondition[] = []): ScenarioRule {
  return parseScenarioRule({ version: 1, mode: "conditions", requiresAll, forbidsAny, prefersAll });
}

/** 唯一 ID 的任务条件。 */
function kind(id = "kind"): ScenarioCondition { return { id, field: "task.kind", operator: "in", value: ["audit", "develop"] }; }

test("scenario rules: valid conditions match; matching does not claim verification passed", () => {
  const result = evaluateScenarioRule(MEMORY, rule([kind(), { id: "java", field: "scope.languages", operator: "contains", value: "java" }]), scenario());
  assert.equal(result.result, "matched");
  assert.deepEqual(result.reasons, ["hard-conditions-satisfied"]);
  assert.equal(result.conditions.length, 2);
});

test("scenario rules: forbidden truth overrides an unknown required condition and preferred truth", () => {
  const snapshot = scenario(); snapshot.facts = snapshot.facts.filter((fact) => fact.key !== "change.fileCount");
  const result = evaluateScenarioRule(MEMORY, rule([
    kind(), { id: "count", field: "change.fileCount", operator: "gte", value: 1 },
  ], [{ id: "exclude", field: "task.intent", operator: "eq", value: "online-refund" }], [
    { id: "prefer", field: "task.kind", operator: "eq", value: "develop" },
  ]), snapshot);
  assert.equal(result.result, "blocked"); assert.deepEqual(result.reasons, ["forbidden-condition"]);
  assert.ok(result.missingFacts.includes("change.fileCount"));
});

test("scenario rules: missing forbidden facts are unknown rather than permission", () => {
  const snapshot = scenario(); snapshot.facts = snapshot.facts.filter((fact) => fact.key !== "task.intent");
  const result = evaluateScenarioRule(MEMORY, rule([kind()], [{ id: "exclude", field: "task.intent", operator: "eq", value: "offline" }]), snapshot);
  assert.equal(result.result, "unknown"); assert.deepEqual(result.missingFacts, ["task.intent"]);
});

test("scenario rules: incomplete collections prove presence but cannot prove absence", () => {
  const snapshot = scenario();
  const languages = snapshot.facts.find((fact) => fact.key === "scope.languages")!;
  languages.coverage.complete = false; languages.coverage.reasons = ["unindexed-files-in-scope"];
  assert.equal(evaluateScenarioRule(MEMORY, rule([{ id: "yes", field: "scope.languages", operator: "contains", value: "java" }]), snapshot).result, "matched");
  const result = evaluateScenarioRule(MEMORY, rule([kind()], [{ id: "no", field: "scope.languages", operator: "intersects", value: ["python"] }]), snapshot);
  assert.equal(result.result, "unknown"); assert.ok(result.conditions[1]!.reasons.includes("incomplete-coverage"));
  languages.coverage.complete = true;
  assert.equal(evaluateScenarioRule(MEMORY, rule([kind()], [{ id: "no", field: "scope.languages", operator: "contains", value: "python" }]), snapshot).result, "matched");
});

test("scenario rules: model suggested or wrong provider facts cannot satisfy hard conditions", () => {
  for (const mutate of [
    (fact: ScenarioFact) => { fact.source = "suggested"; },
    (fact: ScenarioFact) => { fact.providerVersion = "model-guessed-v1"; },
    (fact: ScenarioFact) => { fact.anchors = []; },
    (fact: ScenarioFact) => { fact.current = false; },
    (fact: ScenarioFact) => { fact.baselineHash = digest("previous"); },
    (fact: ScenarioFact) => { if (fact.status === "known") fact.value = "forged-intent"; },
  ]) {
    const snapshot = scenario(); mutate(snapshot.facts.find((fact) => fact.key === "task.intent")!);
    assert.equal(evaluateScenarioRule(MEMORY, rule([{ id: "intent", field: "task.intent", operator: "eq", value: "online-refund" }]), snapshot).result, "unknown");
  }
});

test("scenario rules: source scope and task anchors cannot be reused across another task", () => {
  const snapshot = scenario(); const languages = snapshot.facts.find((fact) => fact.key === "scope.languages")!;
  languages.coverage.repositories = ["another"];
  assert.equal(evaluateScenarioRule(MEMORY, rule([{ id: "java", field: "scope.languages", operator: "contains", value: "java" }]), snapshot).result, "unknown");
  snapshot.inputHash = digest("another-task");
  assert.equal(evaluateScenarioRule(MEMORY, rule([kind()]), snapshot).result, "unknown");
});

test("scenario rules: conflicting trusted indexed facts are retained as unknown", () => {
  const snapshot = scenario(); const languages = snapshot.facts.find((fact) => fact.key === "scope.languages")!;
  snapshot.facts.push({ ...languages, status: "known", value: ["python"] });
  const result = evaluateScenarioRule(MEMORY, rule([{ id: "language", field: "scope.languages", operator: "contains", value: "java" }]), snapshot);
  assert.equal(result.result, "unknown"); assert.ok(result.reasons.includes("conflicting-facts"));
});

test("scenario rules: numeric eq/in/gte/lte never coerce string values", () => {
  const snapshot = scenario(); const count = snapshot.facts.find((fact) => fact.key === "change.fileCount")!;
  const changed: ScenarioFact = { ...count, anchors: [{ kind: "change", reference: "change:test", hash: digest("change") }],
    coverage: { repositories: ["root"], fileIds: [], complete: true, reasons: [] }, status: "known", value: 2, reasons: [] };
  snapshot.facts = snapshot.facts.map((fact) => fact.key === "change.fileCount" ? changed : fact);
  const comparisons: { operator: ScenarioOperator; value: ScenarioValue }[] = [
    { operator: "eq", value: 2 }, { operator: "in", value: [1, 2] }, { operator: "gte", value: 2 }, { operator: "lte", value: 3 },
  ];
  for (const { operator, value } of comparisons) {
    assert.equal(evaluateScenarioRule(MEMORY, rule([{ id: "count", field: "change.fileCount", operator, value }]), snapshot).result, "matched");
  }
  assert.throws(() => parseScenarioRule({ version: 1, mode: "conditions", requiresAll: [{ id: "count", field: "change.fileCount", operator: "gte", value: "2" }] }));
});

test("scenario rules: legacy stays unknown; explicit scope-only matches without acquiring other permissions", () => {
  assert.equal(evaluateScenarioRule(MEMORY, undefined, scenario()).result, "unknown");
  assert.equal(evaluateScenarioRule(MEMORY, parseScenarioRule({ version: 1, mode: "scope-only" }), scenario()).result, "matched");
  assert.throws(() => parseScenarioRule({ version: 1, mode: "scope-only", requiresAll: [kind()] }));
  const snapshot = scenario(); snapshot.registryVersion = "future";
  assert.equal(evaluateScenarioRule(MEMORY, rule([kind()]), snapshot).result, "unknown");
});

test("scenario rules: semantic hashes ignore IDs/order/set duplicates but keep forbidden semantics and case", () => {
  const first = rule([kind(), { id: "intent", field: "task.intent", operator: "eq", value: "online-refund" }], [
    { id: "exclude", field: "scope.languages", operator: "intersects", value: ["python", "go", "go"] },
  ]);
  const reordered = rule([{ id: "renamed", field: "task.intent", operator: "eq", value: "online-refund" },
    { id: "new-kind", field: "task.kind", operator: "in", value: ["develop", "audit"] }], [
    { id: "new-exclude", field: "scope.languages", operator: "intersects", value: ["go", "python"] },
  ]);
  assert.equal(scenarioRuleSemanticHash(first), scenarioRuleSemanticHash(reordered));
  assert.notEqual(scenarioRuleHash(first), scenarioRuleHash(reordered));
  assert.notEqual(scenarioRuleSemanticHash(first), scenarioRuleSemanticHash(rule(first.requiresAll)));
  reordered.requiresAll[0]!.value = "ONLINE-REFUND";
  assert.notEqual(scenarioRuleSemanticHash(first), scenarioRuleSemanticHash(reordered));
});

test("scenario rules: snapshot hash covers declarations, anchors, input, scope, coverage and versions", () => {
  const original = scenario(); const expected = scenarioSnapshotHash(original);
  for (const mutate of [
    (snapshot: TaskScenario) => { snapshot.declarationHash = digest("other"); },
    (snapshot: TaskScenario) => { snapshot.facts[0]!.anchors[0]!.hash = digest("other"); },
    (snapshot: TaskScenario) => { snapshot.facts[0]!.coverage.complete = false; },
    (snapshot: TaskScenario) => { snapshot.inputHash = digest("other"); },
    (snapshot: TaskScenario) => { snapshot.retrievalRepositories = []; },
    (snapshot: TaskScenario) => { snapshot.engineVersion = "other"; },
  ]) { const copy = structuredClone(original); mutate(copy); assert.notEqual(scenarioSnapshotHash(copy), expected); }
});

test("scenario rules: invalid fields, executable syntax, nulls, IDs, values and capacities fail before evaluation", () => {
  for (const bad of [
    null, { version: 2, mode: "scope-only" }, { version: 1, mode: "conditions", requiresAll: [] },
    { version: 1, mode: "scope-only", script: "process.exit()" },
    { version: 1, mode: "conditions", requiresAll: [{ ...kind(), field: "__proto__" }] },
    { version: 1, mode: "conditions", requiresAll: [{ ...kind(), operator: "regex" }] },
    { version: 1, mode: "conditions", requiresAll: [{ ...kind(), value: ["develop", 1] }] },
    { version: 1, mode: "conditions", requiresAll: [kind()], forbidsAny: [kind()] },
    { version: 1, mode: "conditions", requiresAll: [kind()], forbidsAny: null },
    { version: 1, mode: "conditions", requiresAll: Array.from({ length: 25 }, (_, i) => kind(`id-${i}`)) },
    { version: 1, mode: "conditions", requiresAll: [{ ...kind(), value: Array(33).fill("develop") }] },
  ]) assert.throws(() => parseScenarioRule(bad));
  assert.throws(() => evaluateScenarioRule("X:only-id:1", rule([kind()]), scenario()));
  assert.throws(() => validateScenarioFacts(Array(129).fill(scenario().facts[0])));
  const snapshot = scenario(); (snapshot.facts[0] as unknown as { value: unknown }).value = 1;
  assert.throws(() => evaluateScenarioRule(MEMORY, rule([kind()]), snapshot));
});
