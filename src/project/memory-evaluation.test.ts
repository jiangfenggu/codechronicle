/** E4a 反例与实际管线验收；Java 对照：纯指标测试加隔离集成测试。 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { hash } from "./paths";
import { createMemoryControl } from "./memory-evaluation-data";
import { prepareMemoryEvaluation, inspectMemoryEvaluation, parseControlCorpus, parseControlTasks, parseControlGold } from "./memory-evaluation-bundle";
import { runMemoryEvaluation, fixedControlVector } from "./memory-evaluation-run";
import { parseMemoryControlObservation, scoreMemoryControl, EVALUATION_ARMS } from "./memory-evaluation-score";
import { memoryEvaluationMain } from "./memory-evaluation-cli";
import type { MemoryControlObservation } from "./memory-evaluation-score";
import type { ControlGold } from "./memory-evaluation-data";

async function temporary(action: (directory: string) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e4a-"));
  try { await action(directory); }
  finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith("memory-e4a-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
function snapshot(directory: string) { return Object.fromEntries(fs.readdirSync(directory).map(file => [file, hash(fs.readFileSync(path.join(directory, file)))])); }
const relevantRef = `K:${"1".repeat(24)}:1`, deniedRef = `X:${"2".repeat(24)}:1`;
function gold(): ControlGold { return { version: 1, kind: "fixture-author-spec", independentHumanReview: false,
  tasks: [{ taskId: "case", memories: [
    { reference: relevantRef, baseAllowed: true, scenario: "matched", eligible: true, relevant: true, oversized: false, marker: "ev-a" },
    { reference: deniedRef, baseAllowed: false, scenario: "blocked", eligible: false, relevant: false, oversized: false, marker: "ev-b" },
  ] }] }; }
function rows(): MemoryControlObservation[] { return EVALUATION_ARMS.map(arm => ({ version: 1, taskId: "case", arm, status: "completed", error: null,
  eligible: [relevantRef], classifications: [{ reference: relevantRef, result: "matched" }], selected: [relevantRef], material: [relevantRef], presentMarkers: ["ev-a"],
  candidates: [{ reference: relevantRef, textHash: hash("body"), lexicalScore: 0 }], sourceHash: hash("source"), corpusHash: hash("corpus"), scopeHash: hash("scope"), taskHash: hash("task"), resultHash: hash("result"),
  contextChars: 1000, budget: 3000, elapsedMs: 1, embedding: { requests: 0, inputBytes: 0, inputHashes: [], encodedReferences: [], cacheHits: 0, cacheReferences: [], kind: arm === "lexical" ? "none" : "fixed-local-feature-v1" }, quarantine: "not-run" })); }

test("E4a control specification covers 16 languages/text and independent fixture gold", () => {
  const data = createMemoryControl(); assert.equal(data.corpus.sources.length, 16); assert.equal(data.tasks.tasks.length, 23);
  assert.equal(data.gold.independentHumanReview, false); assert.equal(data.gold.tasks.length, data.tasks.tasks.length);
  assert.ok(data.corpus.sources.some(source => source.language === "python")); assert.ok(data.corpus.sources.some(source => source.language === "text"));
  assert.deepEqual(parseControlCorpus(data.corpus), data.corpus); assert.deepEqual(parseControlTasks(data.tasks, data.corpus), data.tasks); assert.deepEqual(parseControlGold(data.gold, data.corpus, data.tasks), data.gold);
});

test("E4a local feature vector uses public text features and cannot consume gold labels", () => {
  assert.equal(fixedControlVector("refund amount").length, 6);
  assert.deepEqual(fixedControlVector("refund boundary"), fixedControlVector("reimbursement threshold"));
  assert.deepEqual(fixedControlVector("neutral ev-aaaaaaaaaaaaaaaa"), fixedControlVector("neutral ev-bbbbbbbbbbbbbbbb"));
});

test("E4a prepare is exclusive, plan binds all bytes and inspect never writes", async () => temporary(async directory => {
  const output = path.join(directory, "bundle"), prepared = prepareMemoryEvaluation({ output, caseIds: ["control-python"] }), before = snapshot(output);
  assert.equal(prepared.plan.cases, 1); assert.equal(inspectMemoryEvaluation(output, prepared.planHash).bundleHash, prepared.bundleHash);
  assert.deepEqual(snapshot(output), before); assert.throws(() => prepareMemoryEvaluation({ output })); assert.deepEqual(snapshot(output), before);
  assert.throws(() => inspectMemoryEvaluation(output, hash("other")));
}));

for (const file of ["corpus.json", "tasks.json", "gold.json", "plan.json"]) test(`E4a ${file} tampering blocks run before creating outputs`, async () => temporary(async directory => {
  const output = path.join(directory, "bundle"), prepared = prepareMemoryEvaluation({ output, caseIds: ["control-python"] });
  if (file === "plan.json") {
    const record = JSON.parse(fs.readFileSync(path.join(output, file), "utf8")); record.plan.id = "0".repeat(32); fs.writeFileSync(path.join(output, file), JSON.stringify(record));
  } else fs.appendFileSync(path.join(output, file), " ");
  const runs = path.join(directory, "runs");
  assert.throws(() => inspectMemoryEvaluation(output)); await assert.rejects(runMemoryEvaluation({ bundle: output, expectedHash: prepared.planHash, output: runs }));
  assert.equal(fs.existsSync(runs), false);
}));

test("E4a unknown bundle material and missing files are not silently ignored", async () => temporary(async directory => {
  const output = path.join(directory, "bundle"); prepareMemoryEvaluation({ output });
  fs.writeFileSync(path.join(output, "other.json"), "{}"); assert.throws(() => inspectMemoryEvaluation(output), /未知/);
  fs.unlinkSync(path.join(output, "other.json")); fs.unlinkSync(path.join(output, "gold.json")); assert.throws(() => inspectMemoryEvaluation(output));
}));

test("E4a runtime inputs reject unknown fields, fake origin, unsafe sources and unbounded tasks", () => {
  const data = createMemoryControl();
  for (const bad of [null, [], { ...data.corpus, kind: "deidentified-real" }, { ...data.corpus, extra: true }, { ...data.corpus, sources: [] }]) assert.throws(() => parseControlCorpus(bad));
  for (const path of ["../x.py", "a/main.py", ".env", "CON.py", "x:stream", ".git"]) assert.throws(() => parseControlCorpus({ ...data.corpus, sources: [{ ...data.corpus.sources[0], path }] }));
  for (const patch of [{ task: "unregistered" }, { contextChars: NaN }, { contextChars: 1 }, { linked: "true" }, { language: "missing" }]) assert.throws(() => parseControlTasks({ version: 1, tasks: [{ ...data.tasks.tasks[0], ...patch }] }, data.corpus));
  assert.throws(() => parseControlTasks({ version: 1, tasks: [data.tasks.tasks[0], data.tasks.tasks[0]] }, data.corpus));
  assert.throws(() => parseControlGold({ ...data.gold, independentHumanReview: true }, data.corpus, data.tasks));
  assert.throws(() => parseControlGold({ ...data.gold, tasks: data.gold.tasks.slice(1) }, data.corpus, data.tasks));
});

test("E4a precise API rejects implicit hash and external service/config fields", async () => temporary(async directory => {
  assert.throws(() => prepareMemoryEvaluation({ output: path.join(directory, "x"), model: "real" } as never));
  await assert.rejects(runMemoryEvaluation({ bundle: directory, output: directory, expectedHash: undefined } as never));
  await assert.rejects(runMemoryEvaluation({ bundle: directory, output: directory, expectedHash: hash("x"), endpoint: "http://outside" } as never));
}));

test("E4a score counts actual material, phantom selection, encoded leaks and budget violations", () => {
  const observations = rows(); observations[0]!.selected.push(deniedRef); observations[0]!.embedding.encodedReferences.push(deniedRef); observations[0]!.eligible.push(deniedRef); observations[0]!.contextChars = 3001;
  observations[0]!.presentMarkers.push("ev-b"); observations[0]!.material = [];
  const summary = scoreMemoryControl(observations, gold()), lexical = summary.arms[0]!;
  assert.equal(lexical.relevantRecall.count, 0); assert.equal(lexical.relevantRecall.denominator, 1); assert.equal(lexical.materialPrecision.rate, null);
  assert.equal(lexical.phantomSelected, 2); assert.equal(lexical.excludedMemoryEmbeddingLeaks, 1); assert.equal(lexical.excludedMarkerLeaks, 1); assert.equal(lexical.baseGateLeaks, 1); assert.equal(lexical.budgetViolations, 1);
});

test("E4a missing/duplicate tasks and invalid measured values cannot yield a complete report", () => {
  assert.throws(() => scoreMemoryControl(rows().slice(1), gold())); assert.throws(() => scoreMemoryControl([...rows(), rows()[0]!], gold()));
  for (const patch of [{ elapsedMs: NaN }, { contextChars: null }, { sourceHash: "bad" }, { selected: [relevantRef, relevantRef] }, { version: 2 }]) assert.throws(() => parseMemoryControlObservation({ ...rows()[0], ...patch }));
  assert.throws(() => scoreMemoryControl(rows(), { ...gold(), independentHumanReview: true } as never));
});

test("E4a failed rows remain in coverage and invalid pairs cannot be treated as improvements", () => {
  const observations = rows(); observations[1] = { ...observations[1]!, status: "failed", error: "failure", sourceHash: null, corpusHash: null, scopeHash: null, taskHash: null, resultHash: null, contextChars: null };
  const summary = scoreMemoryControl(observations, gold()); assert.equal(summary.failedObservations, 1); assert.equal(summary.arms[1]!.coverage.failed, 1);
  assert.equal(summary.validPairs, 0); assert.equal(summary.pairs[0]!.rebuiltEqual, null);
  assert.equal(summary.pairedRecall.lexical.rate, null); assert.equal(summary.pairedRecall.fixedSemantic.rate, null);
  assert.equal(summary.arms[1]!.relevantRecall.rate, null); assert.equal(summary.notMeasured.providerCost, null);
});

test("E4a already encoded excluded memory remains a leak even if publication failed", () => {
  const observations = rows(); observations[1]!.status = "failed"; observations[1]!.error = "publication failed"; observations[1]!.embedding.encodedReferences = [deniedRef];
  assert.equal(scoreMemoryControl(observations, gold()).arms[1]!.excludedMemoryEmbeddingLeaks, 1);
});

test("E4a source or corpus changes invalidate comparisons even if recall appears perfect", () => {
  for (const key of ["sourceHash", "corpusHash", "scopeHash", "taskHash"] as const) {
    const observations = rows(); observations[1]![key] = hash("different"); assert.equal(scoreMemoryControl(observations, gold()).validPairs, 0);
  }
  const observations = rows(); observations[1]!.candidates[0]!.textHash = hash("different-body"); assert.equal(scoreMemoryControl(observations, gold()).validPairs, 0);
});

test("E4a actual native pipeline: language parity, scope, original gates, zero lexical, budgets and rebuilt cache", async () => temporary(async directory => {
  const bundle = path.join(directory, "bundle"), prepared = prepareMemoryEvaluation({ output: bundle,
    caseIds: ["control-python", "control-go", "control-text", "scope-linked", "legacy-off", "budget-tight", "task-blocked", "no-eligible"] });
  const before = snapshot(bundle), result = await runMemoryEvaluation({ bundle, expectedHash: prepared.planHash, output: path.join(directory, "runs") });
  assert.equal(result.status, "completed"); assert.equal(result.summary.validPairs, 8); assert.equal(result.summary.observations, 32); assert.deepEqual(snapshot(bundle), before);
  for (const arm of result.summary.arms) {
    assert.equal(arm.coverage.failed, 0); assert.equal(arm.baseGateLeaks, 0); assert.equal(arm.excludedMemoryEmbeddingLeaks, 0); assert.equal(arm.excludedMarkerLeaks, 0);
    assert.equal(arm.falseAllowance.count, 0); assert.equal(arm.eligibilityMiss.count, 0); assert.equal(arm.phantomSelected, 0); assert.equal(arm.budgetViolations, 0);
  }
  assert.equal(result.summary.arms[0]!.zeroLexicalRecall.count, 0); assert.ok(result.summary.arms[1]!.zeroLexicalRecall.count > 0);
  assert.equal(result.summary.arms[2]!.embeddingRequests, 0); assert.ok(result.summary.pairs.every(pair => pair.coldHotEqual && pair.rebuiltEqual));
  const observations = JSON.parse(fs.readFileSync(path.join(result.directory, "observations.json"), "utf8")) as MemoryControlObservation[];
  assert.ok(observations.filter(row => row.taskId === "no-eligible").every(row => row.embedding.requests === 0 && row.eligible.length === 0));
  assert.equal(observations.find(row => row.taskId === "no-eligible" && row.arm === "fixed-rebuilt")!.quarantine, "not-needed");
  const python = observations.find(row => row.taskId === "control-python" && row.arm === "fixed-cold")!, go = observations.find(row => row.taskId === "control-go" && row.arm === "fixed-cold")!;
  assert.deepEqual(python.selected, go.selected); assert.equal(result.summary.notMeasured.realEmbedding, null);
}));

test("E4a actual source mutation prevents success and retains raw failed observations", async () => temporary(async directory => {
  const bundle = path.join(directory, "bundle"), output = path.join(directory, "runs"), prepared = prepareMemoryEvaluation({ output: bundle, caseIds: ["control-python"] });
  await assert.rejects(runMemoryEvaluation({ bundle, expectedHash: prepared.planHash, output }, { point(point, _id, arm) {
    if (point === "after-arm" && arm === "lexical") {
      const run = fs.readdirSync(output)[0]!; fs.writeFileSync(path.join(output, run, "control-python/source/api/main.py"), "def changed(): return 0\n");
    }
  } }));
  const run = path.join(output, fs.readdirSync(output)[0]!);
  assert.ok(fs.existsSync(path.join(run, "failure.json"))); assert.ok(fs.existsSync(path.join(run, "control-python/lexical-observation.json")));
}));

test("E4a late source changes after completed cases cannot publish stale metrics", async () => temporary(async directory => {
  const bundle = path.join(directory, "bundle"), output = path.join(directory, "runs"), prepared = prepareMemoryEvaluation({ output: bundle, caseIds: ["no-eligible"] });
  await assert.rejects(runMemoryEvaluation({ bundle, expectedHash: prepared.planHash, output }, { point(point) {
    if (point === "before-publish") { const run = fs.readdirSync(output)[0]!; fs.writeFileSync(path.join(output, run, "no-eligible/source/api/main.py"), "def changed(): return 0\n"); }
  } }));
  const run = path.join(output, fs.readdirSync(output)[0]!); assert.ok(fs.existsSync(path.join(run, "failure.json"))); assert.equal(fs.existsSync(path.join(run, "metrics.json")), false);
}));

test("E4a execution output cannot pollute the immutable input bundle", async () => temporary(async directory => {
  const bundle = path.join(directory, "bundle"), prepared = prepareMemoryEvaluation({ output: bundle, caseIds: ["no-eligible"] }), before = snapshot(bundle);
  await assert.rejects(runMemoryEvaluation({ bundle, expectedHash: prepared.planHash, output: path.join(bundle, "runs") }), /原任务包/); assert.deepEqual(snapshot(bundle), before);
}));

test("E4a task bundle changed at publication preserves failure artifact and refuses success", async () => temporary(async directory => {
  const bundle = path.join(directory, "bundle"), output = path.join(directory, "runs"), prepared = prepareMemoryEvaluation({ output: bundle, caseIds: ["no-eligible"] });
  await assert.rejects(runMemoryEvaluation({ bundle, expectedHash: prepared.planHash, output }, { point(point) { if (point === "before-publish") fs.appendFileSync(path.join(bundle, "gold.json"), " "); } }));
  const run = path.join(output, fs.readdirSync(output)[0]!); assert.ok(fs.existsSync(path.join(run, "failure.json"))); assert.equal(fs.existsSync(path.join(run, "manifest.json")), false);
}));

test("E4a junction input/output boundaries are refused without visiting outside files", async () => temporary(async directory => {
  const outside = path.join(directory, "outside"), link = path.join(directory, "link"); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside, "keep"), "keep");
  fs.symlinkSync(outside, link, "junction"); assert.throws(() => prepareMemoryEvaluation({ output: path.join(link, "bundle") }));
  assert.equal(fs.readFileSync(path.join(outside, "keep"), "utf8"), "keep");
}));

test("E4a CLI prepare/inspect emits JSON, help/version/completions work, external flags are rejected", async () => temporary(async directory => {
  await assert.rejects(memoryEvaluationMain(["run", "--live", "--config", "missing.json"]));
  await assert.rejects(memoryEvaluationMain(["run", "--bundle", "missing", "--expected-hash", hash("x"), "--cases", "no-eligible"]));
  const command = (args: string[]) => spawnSync(process.execPath, [path.join(__dirname, "memory-evaluation-cli.js"), ...args], { encoding: "utf8", windowsHide: true, timeout: 15000 });
  const bundle = path.join(directory, "bundle"), prepared = command(["prepare", "--output", bundle, "--cases", "no-eligible"]);
  assert.equal(prepared.status, 0, prepared.stderr); const record = JSON.parse(prepared.stdout); assert.equal(record.plan.cases, 1);
  const before = snapshot(bundle), inspected = command(["inspect", "--bundle", bundle]); assert.equal(inspected.status, 0); assert.equal(JSON.parse(inspected.stdout).planHash, record.planHash); assert.deepEqual(snapshot(bundle), before);
  for (const flag of ["--help", "--version", "completions"]) assert.equal(command([flag]).status, 0);
  assert.equal(command(["prepare", "--output", bundle]).status, 2);
}));
