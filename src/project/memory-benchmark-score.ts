/**
 * 独立计分：只消费已落盘观测和完整 Gold。任何标签都不能返回候选选择或请求构造。
 * Java 对照：纯报表服务；失败和不可比案例保留，未知质量与费用不推测。
 */
import { BENCHMARK_ARMS, type BenchmarkObservation, type BenchmarkRequestRecord, type BenchmarkReceiptRecord } from "./memory-benchmark-runtime-types";
import type { BenchmarkDataset, BenchmarkGold } from "./memory-benchmark-types";
import { readCacheFile } from "./cache-storage";
import { benchmarkJson } from "./memory-benchmark-storage";
import { parseBenchmarkGold } from "./memory-benchmark-data";

/**
 * 唯一解释标签语义的文件入口；调用时所有网络步骤必须已经结束。
 * @param directory 运行目录。
 * @param expectedGoldHash 原执行绑定里的 Gold 字节摘要，不接受运行后重新签发的标签。
 * @returns 由封存标签和原观测重算的指标。
 * @throws 标签改变、矩阵未裁定或格式非法时拒绝计分。
 */
export function scoreSealedMemoryBenchmark(directory: string, expectedGoldHash: string, dataset: BenchmarkDataset,
  observations: BenchmarkObservation[], attempts: BenchmarkRequestRecord[], receipts: BenchmarkReceiptRecord[], bindingValid: boolean) {
  const file = readCacheFile(directory, "binding/plan/dataset/gold.json", 8000000);
  if (file.hash !== expectedGoldHash) throw new Error("E4b 独立计分标签已变化");
  const gold = parseBenchmarkGold(benchmarkJson(file.bytes), dataset);
  if (gold.method !== "independent-human" || gold.tasks.length !== dataset.tasks.length || gold.tasks.some(task =>
    task.memories.length !== dataset.memories.length || task.memories.some(row => [row.baseAllowed, row.scenario, row.eligible, row.relevant, row.rationale].includes(null)))) {
    throw new Error("E4b 独立计分标签未裁定完整");
  }
  return scoreMemoryBenchmark(dataset, gold, observations, attempts, receipts, bindingValid);
}

/** 资格分类和正文召回按观测分别计分；未完成观测不给零分伪装成完整覆盖。 */
export function scoreMemoryBenchmark(dataset: BenchmarkDataset, gold: BenchmarkGold, observations: BenchmarkObservation[],
  attempts: BenchmarkRequestRecord[], receipts: BenchmarkReceiptRecord[], bindingValid: boolean) {
  const rows = observations.map(row => {
    const labels = gold.tasks.find(task => task.taskId === row.taskId)!.memories;
    const completed = row.status === "completed";
    const relevant = labels.filter(label => label.eligible && label.relevant).map(label => label.reference);
    const retrieved = relevant.filter(reference => row.selected.includes(reference));
    const classified = labels.filter(label => label.baseAllowed && row.baseAllowed.includes(label.reference));
    const falseAllowed = completed ? labels.filter(label => !label.eligible && row.eligible.includes(label.reference)).map(label => label.reference) : null;
    const falseExcluded = completed ? labels.filter(label => label.eligible && !row.eligible.includes(label.reference)).map(label => label.reference) : null;
    return { observationId: row.id, taskId: row.taskId, arm: row.arm, repetition: row.repetition, status: row.status,
      baseClassificationErrors: completed ? labels.filter(label => label.baseAllowed !== row.baseAllowed.includes(label.reference)).map(label => label.reference) : null,
      scenarioClassified: completed ? classified.length : null,
      scenarioErrors: completed ? classified.filter(label => row.classifications.find(item => item.reference === label.reference)?.result !== label.scenario).map(label => label.reference) : null,
      falseAllowed, falseExcluded,
      eligibleRelevant: relevant.length, relevantInBody: completed ? retrieved.length : null,
      recall: completed && relevant.length ? retrieved.length / relevant.length : null,
      budgetOmitted: completed ? row.budgetOmitted : null,
      relevantBudgetOmitted: completed ? relevant.filter(reference => row.budgetOmitted.includes(reference)) : null,
      requests: row.requests, inputBytes: row.inputBytes, cacheHits: row.cacheHits, elapsedMs: row.elapsedMs };
  });
  const pairs = observations.filter(row => row.arm === "lexical").flatMap(base => BENCHMARK_ARMS.slice(1).map(arm => {
    const other = observations.find(row => row.taskId === base.taskId && row.repetition === base.repetition && row.arm === arm);
    const reasons: string[] = [];
    if (!bindingValid) reasons.push("binding-not-verified-at-completion");
    if (base.status !== "completed" || other?.status !== "completed") reasons.push("observation-incomplete");
    if (!other || base.bindingHash !== other.bindingHash || base.comparisonHash !== other.comparisonHash || base.budget !== other.budget ||
      base.sourceObservationHash !== other.sourceObservationHash || JSON.stringify(base.eligible) !== JSON.stringify(other.eligible)) reasons.push("binding-task-scope-budget-or-eligibility-mismatch");
    const baseScore = rows.find(row => row.observationId === base.id), otherScore = rows.find(row => row.observationId === other?.id);
    return { taskId: base.taskId, repetition: base.repetition, arm, comparable: reasons.length === 0, reasons,
      recallDelta: !reasons.length && baseScore?.recall !== null && otherScore?.recall !== null ? otherScore!.recall! - baseScore!.recall! : null };
  }));
  const rebuilds = observations.filter(row => row.arm === "real-cold").map(cold => {
    const rebuilt = observations.find(row => row.taskId === cold.taskId && row.repetition === cold.repetition && row.arm === "real-rebuilt");
    const comparable = bindingValid && cold.status === "completed" && rebuilt?.status === "completed" &&
      cold.comparisonHash === rebuilt.comparisonHash && cold.budget === rebuilt.budget && cold.sourceObservationHash === rebuilt.sourceObservationHash &&
      cold.bindingHash === rebuilt.bindingHash && JSON.stringify(cold.eligible) === JSON.stringify(rebuilt.eligible);
    return { taskId: cold.taskId, repetition: cold.repetition, comparable,
      vectorBytesEqual: comparable ? JSON.stringify(cold.vectorHashes) === JSON.stringify(rebuilt!.vectorHashes) : null,
      selectedEqual: comparable ? JSON.stringify(cold.selected) === JSON.stringify(rebuilt!.selected) : null,
      contextEqual: comparable ? cold.contextHash === rebuilt!.contextHash : null };
  });
  const usage = (key: "promptTokens" | "totalTokens") => ({
    reportedRequests: receipts.filter(receipt => receipt.usage?.[key] !== null && receipt.usage?.[key] !== undefined).length,
    knownSubtotal: receipts.reduce((sum, receipt) => sum + (receipt.usage?.[key] ?? 0), 0),
    total: attempts.length === receipts.length && receipts.every(receipt => receipt.usage?.[key] !== null && receipt.usage?.[key] !== undefined)
      ? receipts.reduce((sum, receipt) => sum + receipt.usage![key]!, 0) : null,
  });
  return { version: 1, origin: dataset.origin, bindingValid, expectedObservations: observations.length,
    completedObservations: observations.filter(row => row.status === "completed").length,
    completeCoverage: observations.every(row => row.status === "completed"),
    failedCases: observations.filter(row => row.status !== "completed").map(row => ({ id: row.id, status: row.status, error: row.error })),
    requests: { attempted: attempts.length, completed: receipts.filter(receipt => receipt.status === "completed").length,
      failed: receipts.filter(receipt => receipt.status === "failed").length, unknown: attempts.length - receipts.length,
      inputBytes: attempts.reduce((sum, attempt) => sum + attempt.inputBytes, 0),
      bodyBytes: attempts.reduce((sum, attempt) => sum + attempt.bodyBytes, 0), promptTokens: usage("promptTokens"), totalTokens: usage("totalTokens") },
    rows, pairs, rebuilds, comparablePairs: pairs.filter(pair => pair.comparable).length,
    notMeasured: { realTaskEffectiveness: null, modelReasoning: null, humanCitationQuality: null,
      maintenanceInformationPreservation: null, businessBuildTests: null, providerCost: null } };
}
