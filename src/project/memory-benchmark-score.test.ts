/** 独立计分反例：用固定手工观测验证错误分类与可比性，不运行被测检索器生成 Gold。 */
import test from "node:test";
import assert from "node:assert/strict";
import { scoreMemoryBenchmark } from "./memory-benchmark-score";
import { BENCHMARK_ARMS, type BenchmarkObservation } from "./memory-benchmark-runtime-types";
import type { BenchmarkDataset, BenchmarkGold } from "./memory-benchmark-types";

const ref = (n: number) => `K:${String(n).padStart(24, "0")}:2`;
function fixture() {
  const dataset: BenchmarkDataset = { version: 1, kind: "memory-benchmark", origin: "synthetic-example", projectId: "score-test", title: "测试", author: "test-author",
    permission: { localUse: true, externalEmbeddingUse: false, reviewedBy: "test", reviewedAt: "2026-11-04T00:00:00.000Z", note: "test-only" },
    repositories: ["api"], sources: [], memories: [], tasks: [{ id: "task", query: "test-only", kind: "ask", repositories: ["api"], mode: "enforce", contextChars: 8000, originNote: "test-only" }] };
  const gold: BenchmarkGold = { version: 1, kind: "independent-annotations", materialHash: "a".repeat(64), method: "independent-human",
    annotator: "test-gold", reviewedAt: "2026-11-04T00:00:00.000Z", note: "固定合成标签", tasks: [{ taskId: "task", expectedAnswer: "GOLD",
      memories: [1, 2, 3, 4].map(n => ({ reference: ref(n), baseAllowed: n !== 4, scenario: n === 3 ? "blocked" : "matched",
        eligible: n <= 2, relevant: n <= 2, rationale: "预先指定测试标签" })) }] };
  const observations: BenchmarkObservation[] = BENCHMARK_ARMS.map(arm => ({ version: 1, id: `task-r1-${arm}`, taskId: "task", repetition: 1, arm,
    status: "completed", error: null, bindingHash: "b".repeat(64), comparisonHash: "c".repeat(64), sourceObservationHash: "d".repeat(64), contextHash: "e".repeat(64),
    contextChars: 300, budget: 8000, baseAllowed: [ref(1), ref(2), ref(3)], classifications: [{ reference: ref(1), result: "matched" }, { reference: ref(2), result: "matched" }, { reference: ref(3), result: "blocked" }],
    eligible: [ref(1), ref(2)], selected: [ref(1)], budgetOmitted: [ref(2)], candidates: [], requests: 0, inputBytes: 0, cacheHits: 0,
    cacheReferences: [], vectorHashes: [], elapsedMs: 1, quarantine: "not-run" }));
  return { dataset, gold, observations };
}

test("R2 scoring distinguishes eligibility mistakes, scenario errors and relevant body budget omissions", () => {
  const f = fixture(), row = f.observations[0]!;
  row.baseAllowed.push(ref(4)); row.eligible = [ref(1), ref(3), ref(4)]; row.classifications[2]!.result = "matched";
  const result = scoreMemoryBenchmark(f.dataset, f.gold, f.observations, [], [], true), score = result.rows[0]!;
  assert.deepEqual(score.baseClassificationErrors, [ref(4)]);
  assert.deepEqual(score.scenarioErrors, [ref(3)]);
  assert.deepEqual(score.falseAllowed, [ref(3), ref(4)]);
  assert.deepEqual(score.falseExcluded, [ref(2)]);
  assert.equal(score.recall, 0.5); assert.deepEqual(score.relevantBudgetOmitted, [ref(2)]);
  assert.equal(result.comparablePairs, 0);
});

test("R2 comparisons require successful matching binding/task/scope/budget/source and eligibility", () => {
  const mutations: ((row: BenchmarkObservation) => void)[] = [row => { row.status = "failed"; }, row => { row.bindingHash = "f".repeat(64); },
    row => { row.comparisonHash = "f".repeat(64); }, row => { row.budget++; }, row => { row.sourceObservationHash = "f".repeat(64); }, row => { row.eligible = []; }];
  for (const mutate of mutations) {
    const f = fixture(); mutate(f.observations[3]!);
    const result = scoreMemoryBenchmark(f.dataset, f.gold, f.observations, [], [], true);
    assert.equal(result.comparablePairs, 2); assert.equal(result.pairs[2]!.comparable, false); assert.equal(result.pairs[2]!.recallDelta, null);
    assert.equal(result.rebuilds[0]!.comparable, false); assert.equal(result.rebuilds[0]!.vectorBytesEqual, null);
  }
  const f = fixture(); assert.equal(scoreMemoryBenchmark(f.dataset, f.gold, f.observations, [], [], false).comparablePairs, 0);
});

test("R2 failures remain unknown, full coverage is explicit and real quality metrics stay unmeasured", () => {
  const f = fixture(); f.observations[1]!.status = "failed"; f.observations[2]!.status = "blocked"; f.observations[3]!.status = "interrupted";
  const result = scoreMemoryBenchmark(f.dataset, f.gold, f.observations, [], [], true);
  assert.equal(result.completeCoverage, false); assert.equal(result.expectedObservations, 4); assert.equal(result.completedObservations, 1);
  assert.equal(result.failedCases.length, 3); assert.equal(result.comparablePairs, 0);
  for (const row of result.rows.slice(1)) { assert.equal(row.recall, null); assert.equal(row.falseAllowed, null); assert.equal(row.budgetOmitted, null); }
  assert.ok(Object.values(result.notMeasured).every(value => value === null));
});

test("R2 paired recall improvement and changed rebuild vectors are reported without fabricated equality", () => {
  const f = fixture(); f.observations[1]!.selected.push(ref(2));
  f.observations[3]!.vectorHashes = [{ path: "test", sha256: "f".repeat(64) }]; f.observations[3]!.contextHash = "f".repeat(64);
  const result = scoreMemoryBenchmark(f.dataset, f.gold, f.observations, [], [], true);
  assert.equal(result.comparablePairs, 3); assert.equal(result.pairs[0]!.recallDelta, 0.5);
  assert.equal(result.rebuilds[0]!.vectorBytesEqual, false); assert.equal(result.rebuilds[0]!.contextEqual, false);
});
