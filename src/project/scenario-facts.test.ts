/** 可信事实采集的边界测试；仅合成索引和变更 DTO，不执行目标代码或模型。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { ProjectIndex } from "./types";
import type { ChangeSelection } from "./changes";
import { collectTaskScenario, type CollectTaskScenarioInput } from "./scenario-facts";
import { evaluateScenarioRule, parseScenarioRule, scenarioSnapshotHash } from "./scenario-rules";

const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const MEMORY = `K:${"b".repeat(24)}:1`;

/** 两仓库索引防止语言和检索范围被默认扩展到全项目。 */
function input(): CollectTaskScenarioInput {
  const index: ProjectIndex = { version: 1, projectId: "facts-test", root: "unused", generatedAt: "unused", repositories: [
    { id: "root", root: "unused", git: true, head: "a".repeat(40) }, { id: "other", root: "unused", git: false, head: null },
  ], inventory: { root: ["A.java"], other: ["B.py"] }, files: [
    { id: "root/A.java", repo: "root", path: "A.java", hash: digest("java"), bytes: 0, language: "Java", kind: "code", text: "", truncated: false, symbols: [], imports: [] },
    { id: "other/B.py", repo: "other", path: "B.py", hash: digest("python"), bytes: 0, language: "Python", kind: "code", text: "", truncated: false, symbols: [], imports: [] },
  ], history: {}, omissions: [], reusedFiles: 0 };
  return { index, taskKind: "ask", inputHash: digest("question-mentions-audit"), sourceBaseline: digest("baseline"), retrievalRepositories: ["root"] };
}

/** 按现有 ChangeSelection 的真实指纹算法建立测试材料。 */
function changes(excludedPaths = 0): ChangeSelection {
  const result: ChangeSelection = { mode: "base-to-worktree", repo: "root", base: "b".repeat(40), head: "a".repeat(40),
    files: [{ file: "root/A.java", status: "M", indexed: true }], excludedPaths, focusReads: [], unavailable: [], fingerprint: "" };
  result.fingerprint = digest(JSON.stringify({ ...result, fingerprint: undefined }));
  return result;
}

test("scenario facts: actual task and retrieval scope remain separate from explicit user selection", () => {
  const snapshot = collectTaskScenario(input());
  assert.equal(snapshot.taskKind, "ask");
  assert.deepEqual(snapshot.explicitRepositories, []); assert.deepEqual(snapshot.retrievalRepositories, ["root"]);
  const language = snapshot.facts.find((fact) => fact.key === "scope.languages")!;
  assert.equal(language.status, "known"); assert.deepEqual(language.value, ["java"]);
  assert.deepEqual(language.coverage.fileIds, ["root/A.java"]);
  assert.deepEqual(snapshot.facts.find((fact) => fact.key === "task.intent")!.reasons, ["missing-operator-intent"]);
  assert.equal(snapshot.facts.find((fact) => fact.key === "task.kind")!.value, "ask");
});

test("scenario facts: explicit operator intent is declared; guessed/source-tagged facts are rejected", () => {
  const data = input(); data.intent = "online-refund";
  const snapshot = collectTaskScenario(data); const fact = snapshot.facts.find((item) => item.key === "task.intent")!;
  assert.equal(fact.source, "declared"); assert.equal(fact.value, "online-refund");
  assert.throws(() => collectTaskScenario({ ...data, facts: [{ key: "task.intent", source: "observed", value: "guessed" }] } as unknown as CollectTaskScenarioInput));
  assert.throws(() => collectTaskScenario({ ...data, source: "observed" } as unknown as CollectTaskScenarioInput));
  assert.throws(() => collectTaskScenario({ ...data, modelOutput: "transaction verified" } as unknown as CollectTaskScenarioInput));
});

test("scenario facts: unknown language or unindexed inventory prevents negative language claims", () => {
  const data = input(); data.index.inventory!.root!.push("missing.java");
  const snapshot = collectTaskScenario(data); const languages = snapshot.facts.find((fact) => fact.key === "scope.languages")!;
  assert.equal(languages.coverage.complete, false); assert.ok(languages.coverage.reasons.includes("unindexed-files-in-scope"));
  const condition = parseScenarioRule({ version: 1, mode: "conditions", requiresAll: [
    { id: "kind", field: "task.kind", operator: "eq", value: "ask" },
  ], forbidsAny: [{ id: "python", field: "scope.languages", operator: "contains", value: "python" }] });
  assert.equal(evaluateScenarioRule(MEMORY, condition, snapshot).result, "unknown");
  delete data.index.inventory;
  assert.ok(collectTaskScenario(data).facts.find((fact) => fact.key === "scope.languages")!.coverage.reasons.includes("missing-source-inventory"));
  data.index.files[0]!.language = "Text/unknown";
  assert.ok(collectTaskScenario(data).facts.find((fact) => fact.key === "scope.languages")!.coverage.reasons.includes("unsupported-language-metadata"));
});

test("scenario facts: explicit file observation has its own scope and does not read neighboring files", () => {
  const data = input(); data.retrievalRepositories = ["root", "other"]; data.selectedFileIds = ["root/A.java"];
  const snapshot = collectTaskScenario(data);
  assert.deepEqual(snapshot.selectedFileIds, ["root/A.java"]);
  assert.deepEqual(snapshot.facts.find((fact) => fact.key === "scope.languages")!.value, ["java"]);
  assert.throws(() => collectTaskScenario({ ...input(), selectedFileIds: ["other/B.py"] }));
  assert.throws(() => collectTaskScenario({ ...input(), selectedFileIds: ["root/missing.java"] }));
  assert.throws(() => collectTaskScenario({ ...input(), retrievalRepositories: ["unknown"] }));
});

test("scenario facts: verified change fingerprint produces exact count; excluded paths keep count unknown", () => {
  const data = input(); data.changes = changes();
  const snapshot = collectTaskScenario(data);
  assert.equal(snapshot.facts.find((fact) => fact.key === "change.fileCount")!.value, 1);
  assert.deepEqual(snapshot.facts.find((fact) => fact.key === "change.files")!.value, ["root/A.java"]);
  data.changes = changes(1);
  const partial = collectTaskScenario(data);
  assert.equal(partial.facts.find((fact) => fact.key === "change.fileCount")!.status, "unknown");
  assert.equal(partial.facts.find((fact) => fact.key === "change.files")!.coverage.complete, false);
  data.changes.files.push({ file: "root/forged.java", status: "A", indexed: false });
  assert.throws(() => collectTaskScenario(data), /指纹/);
  data.changes = changes(); data.changes.focusReads = [{ id: "root/A.java", startLine: 0, endLine: 1 }];
  data.changes.fingerprint = digest(JSON.stringify({ ...data.changes, fingerprint: undefined }));
  assert.throws(() => collectTaskScenario(data), /补读范围/);
});

test("scenario facts: changed HEAD invalidates old change facts; missing changes never become zero", () => {
  const data = input(); data.changes = changes(); data.index.repositories[0]!.head = "c".repeat(40);
  const snapshot = collectTaskScenario(data); const fact = snapshot.facts.find((item) => item.key === "change.fileCount")!;
  assert.equal(fact.status, "unknown"); assert.equal(fact.current, false);
  const missing = collectTaskScenario(input()).facts.find((item) => item.key === "change.fileCount")!;
  assert.equal(missing.status, "unknown"); assert.equal(missing.value, undefined);
});

test("scenario facts: fact budget records incomplete collection without fabricating missing fields", () => {
  const snapshot = collectTaskScenario({ ...input(), maxFacts: 2 });
  assert.equal(snapshot.facts.length, 2); assert.equal(snapshot.complete, false); assert.deepEqual(snapshot.reasons, ["fact-budget-exceeded"]);
  const rule = parseScenarioRule({ version: 1, mode: "conditions", requiresAll: [
    { id: "language", field: "scope.languages", operator: "contains", value: "java" },
  ] });
  assert.equal(evaluateScenarioRule(MEMORY, rule, snapshot).result, "unknown");
  for (const maxFacts of [0, 129, NaN, 1.5]) assert.throws(() => collectTaskScenario({ ...input(), maxFacts }));
  assert.throws(() => collectTaskScenario({ ...input(), maxFacts: null } as unknown as CollectTaskScenarioInput));
});

test("scenario facts: clones isolate source collections; declaration changes alter full snapshot hash", () => {
  const data = input(); data.explicitRepositories = ["root"];
  const snapshot = collectTaskScenario(data); const original = scenarioSnapshotHash(snapshot);
  data.explicitRepositories.push("other"); data.index.files[0]!.language = "Python";
  assert.deepEqual(snapshot.explicitRepositories, ["root"]); assert.deepEqual(snapshot.facts.find((fact) => fact.key === "scope.languages")!.value, ["java"]);
  assert.equal(scenarioSnapshotHash(snapshot), original);
  assert.notEqual(scenarioSnapshotHash(collectTaskScenario({ ...input(), intent: "online-refund" })), original);
});

test("scenario facts: invalid identity, task, digest, null input and injected provider metadata fail explicitly", () => {
  for (const mutate of [
    (data: CollectTaskScenarioInput) => { data.index.projectId = undefined; },
    (data: CollectTaskScenarioInput) => { data.inputHash = "not-a-hash"; },
    (data: CollectTaskScenarioInput) => { data.intent = "\nsecret"; },
    (data: CollectTaskScenarioInput) => { (data as { taskKind: string }).taskKind = "deploy"; },
  ]) { const data = input(); mutate(data); assert.throws(() => collectTaskScenario(data)); }
  assert.throws(() => collectTaskScenario(null as unknown as CollectTaskScenarioInput));
  assert.throws(() => collectTaskScenario({ ...input(), providerVersion: "trusted" } as unknown as CollectTaskScenarioInput));
});
