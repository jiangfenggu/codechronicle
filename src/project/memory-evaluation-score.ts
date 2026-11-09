/** E4a 纯评分器；Java 对照：离线领域计算，检索/向量代码从不读取 Gold。 */
import { evaluationObject } from "./memory-evaluation-bundle";
import type { ControlGold } from "./memory-evaluation-data";
import type { ScenarioResult } from "./types";
export const EVALUATION_ARMS = ["lexical", "fixed-cold", "fixed-hot", "fixed-rebuilt"] as const;
export type EvaluationArm = typeof EVALUATION_ARMS[number];
export interface MemoryControlObservation {
  version: 1; taskId: string; arm: EvaluationArm; status: "completed" | "failed"; error: string | null;
  eligible: string[]; classifications: { reference: string; result: ScenarioResult }[];
  selected: string[]; material: string[]; presentMarkers: string[];
  candidates: { reference: string; textHash: string; lexicalScore: number }[];
  sourceHash: string | null; corpusHash: string | null; scopeHash: string | null; taskHash: string | null; resultHash: string | null;
  contextChars: number | null; budget: number; elapsedMs: number;
  embedding: { requests: number; inputBytes: number; inputHashes: string[]; encodedReferences: string[]; cacheHits: number; cacheReferences: string[]; kind: "none" | "fixed-local-feature-v1" };
  quarantine: "not-run" | "query-isolated" | "not-needed";
}
export interface EvaluationRate { count: number; denominator: number; rate: number | null }
const rate = (count: number, denominator: number): EvaluationRate => ({ count, denominator, rate: denominator ? count / denominator : null });
const ref = (value: unknown) => typeof value === "string" && /^[KX]:[a-f0-9]{24}:[1-9]\d{0,5}$/.test(value);
const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const strings = (value: unknown) => Array.isArray(value) && value.length <= 4096 && value.every(item => typeof item === "string") && new Set(value).size === value.length;

/**
 * 校验离线观测，不允许 NaN、未知版本、重复行或用失败行伪装完整结果。
 * @param raw 未校验的观测 JSON。
 * @returns 实际测量 DTO；Java 对照：观测导入边界。
 * @throws 字段、摘要、引用、容量或完整性无效时拒绝。
 */
export function parseMemoryControlObservation(raw: unknown): MemoryControlObservation {
  const o = evaluationObject(raw, ["version", "taskId", "arm", "status", "error", "eligible", "classifications", "selected", "material", "presentMarkers", "candidates",
    "sourceHash", "corpusHash", "scopeHash", "taskHash", "resultHash", "contextChars", "budget", "elapsedMs", "embedding", "quarantine"]);
  if (o.version !== 1 || typeof o.taskId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(o.taskId) || !EVALUATION_ARMS.includes(o.arm as EvaluationArm) ||
    !["completed", "failed"].includes(o.status as string) || o.error !== null && (typeof o.error !== "string" || o.error.length > 1000) ||
    ["eligible", "selected", "material", "presentMarkers"].some(key => !strings(o[key])) ||
    ["eligible", "selected", "material"].some(key => (o[key] as unknown[]).some(item => !ref(item))) ||
    !Number.isSafeInteger(o.budget) || (o.budget as number) < 2000 || (o.budget as number) > 32000 ||
    typeof o.elapsedMs !== "number" || !Number.isFinite(o.elapsedMs) || o.elapsedMs < 0 ||
    o.contextChars !== null && (!Number.isSafeInteger(o.contextChars) || (o.contextChars as number) < 0) ||
    !["not-run", "query-isolated", "not-needed"].includes(o.quarantine as string)) throw new Error("评测观测字段无效");
  for (const key of ["sourceHash", "corpusHash", "scopeHash", "taskHash", "resultHash"]) if (o[key] !== null && !digest(o[key])) throw new Error("评测观测摘要无效");
  if (o.status === "completed" && (o.error !== null || o.contextChars === null || ["sourceHash", "corpusHash", "scopeHash", "taskHash", "resultHash"].some(key => o[key] === null))) throw new Error("评测完成行缺少实际测量");
  const classifications = new Set<string>(), candidates = new Set<string>();
  if (!Array.isArray(o.classifications) || o.classifications.length > 64 || !Array.isArray(o.candidates) || o.candidates.length > 64) throw new Error("评测观测列表超限");
  for (const rawItem of o.classifications) { const item = evaluationObject(rawItem, ["reference", "result"]);
    if (!ref(item.reference) || classifications.has(item.reference as string) || !["matched", "blocked", "unknown"].includes(item.result as string)) throw new Error("评测分类重复或无效"); classifications.add(item.reference as string); }
  for (const rawItem of o.candidates) { const item = evaluationObject(rawItem, ["reference", "textHash", "lexicalScore"]);
    if (!ref(item.reference) || candidates.has(item.reference as string) || !digest(item.textHash) || typeof item.lexicalScore !== "number" || !Number.isFinite(item.lexicalScore) || item.lexicalScore < 0) throw new Error("评测候选重复或无效"); candidates.add(item.reference as string); }
  const embedding = evaluationObject(o.embedding, ["requests", "inputBytes", "inputHashes", "encodedReferences", "cacheHits", "cacheReferences", "kind"]);
  for (const key of ["requests", "inputBytes", "cacheHits"]) if (!Number.isSafeInteger(embedding[key]) || (embedding[key] as number) < 0) throw new Error("评测向量计数无效");
  if (!strings(embedding.inputHashes) || (embedding.inputHashes as unknown[]).some(item => !digest(item)) || !strings(embedding.encodedReferences) ||
    (embedding.encodedReferences as unknown[]).some(item => !ref(item)) || !strings(embedding.cacheReferences) ||
    !["none", "fixed-local-feature-v1"].includes(embedding.kind as string)) throw new Error("评测向量观测格式无效");
  return o as unknown as MemoryControlObservation;
}

/**
 * 对完整计划评分，每个案例必须含全部四组观测；失败不从覆盖分母消失。
 * @param observations 原观测，包含错误和实际正文引用。
 * @param gold 已独立严格解析的完整作者规范。
 * @returns 有分母的指标、配对有效性、冷／热／重建一致性和未测范围。
 * @throws 重复、缺失或未知任务行时拒绝，不能截取成功案例形成完整报告。
 */
export function scoreMemoryControl(observations: readonly MemoryControlObservation[], gold: ControlGold) {
  const goldRoot = evaluationObject(gold, ["version", "kind", "independentHumanReview", "tasks"]), goldIds = new Set<string>();
  if (goldRoot.version !== 1 || goldRoot.kind !== "fixture-author-spec" || goldRoot.independentHumanReview !== false ||
    !Array.isArray(goldRoot.tasks) || !goldRoot.tasks.length || goldRoot.tasks.length > 64) throw new Error("评测评分Gold无效");
  for (const rawTask of goldRoot.tasks) {
    const task = evaluationObject(rawTask, ["taskId", "memories"]), refs = new Set<string>();
    if (typeof task.taskId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(task.taskId) || goldIds.has(task.taskId) || !Array.isArray(task.memories) || !task.memories.length || task.memories.length > 64) throw new Error("评测评分Gold任务无效");
    goldIds.add(task.taskId);
    for (const rawMemory of task.memories) {
      const memory = evaluationObject(rawMemory, ["reference", "baseAllowed", "scenario", "eligible", "relevant", "oversized", "marker"]);
      if (!ref(memory.reference) || refs.has(memory.reference as string) || !["matched", "blocked", "unknown"].includes(memory.scenario as string) ||
        ["baseAllowed", "eligible", "relevant", "oversized"].some(key => typeof memory[key] !== "boolean") || typeof memory.marker !== "string" || memory.marker.length > 128 ||
        memory.eligible && !memory.baseAllowed) throw new Error("评测评分Gold记忆无效"); refs.add(memory.reference as string);
    }
  }
  if (!Array.isArray(observations) || observations.length > 256) throw new Error("评测观测容量无效");
  const rows = observations.map(parseMemoryControlObservation), seen = new Set<string>();
  for (const row of rows) {
    if (!gold.tasks.some(task => task.taskId === row.taskId) || seen.has(`${row.taskId}:${row.arm}`)) throw new Error("评测观测重复或包含未知任务"); seen.add(`${row.taskId}:${row.arm}`);
  }
  if (gold.tasks.some(task => EVALUATION_ARMS.some(arm => !seen.has(`${task.taskId}:${arm}`)))) throw new Error("评测观测未完整覆盖所有计划组");
  const arms = EVALUATION_ARMS.map(arm => {
    const armRows = rows.filter(row => row.arm === arm), completed = armRows.filter(row => row.status === "completed");
    const confusion = Object.fromEntries(["matched", "blocked", "unknown"].map(expected => [expected, { matched: 0, blocked: 0, unknown: 0 }])) as Record<ScenarioResult, Record<ScenarioResult, number>>;
    let classifications = 0, missingClassifications = 0, denied = 0, falseAllowance = 0, expectedEligible = 0, eligibilityMiss = 0;
    let relevant = 0, retrieved = 0, materialCount = 0, selectedRelevant = 0, baseLeaks = 0, phantom = 0, markerLeaks = 0, oversized = 0, zeroLexical = 0, zeroLexicalSelected = 0;
    const encodingLeaks = armRows.reduce((count, row) => count + row.embedding.encodedReferences.filter(reference =>
      gold.tasks.find(task => task.taskId === row.taskId)!.memories.find(memory => memory.reference === reference)?.eligible !== true).length, 0);
    for (const row of completed) {
      const spec = gold.tasks.find(task => task.taskId === row.taskId)!;
      const expectedRefs = new Map(spec.memories.map(memory => [memory.reference, memory]));
      materialCount += row.material.length;
      baseLeaks += row.eligible.filter(reference => expectedRefs.get(reference)?.baseAllowed !== true).length;
      phantom += row.selected.filter(reference => !row.material.includes(reference)).length;
      selectedRelevant += row.material.filter(reference => expectedRefs.get(reference)?.eligible && expectedRefs.get(reference)?.relevant).length;
      for (const memory of spec.memories) {
        if (memory.baseAllowed) {
          const actual = row.classifications.find(item => item.reference === memory.reference);
          if (actual) { confusion[memory.scenario][actual.result]++; classifications++; } else missingClassifications++;
          if (!memory.eligible) { denied++; if (row.eligible.includes(memory.reference)) falseAllowance++; }
        }
        if (memory.eligible) {
          expectedEligible++; if (!row.eligible.includes(memory.reference)) eligibilityMiss++;
          if (memory.relevant) {
            relevant++; if (row.material.includes(memory.reference)) retrieved++;
            if (row.candidates.find(candidate => candidate.reference === memory.reference)?.lexicalScore === 0) { zeroLexical++; if (row.material.includes(memory.reference)) zeroLexicalSelected++; }
          }
        }
        if (!memory.eligible && row.presentMarkers.includes(memory.marker)) markerLeaks++;
        if (memory.oversized && row.material.includes(memory.reference)) oversized++;
      }
    }
    return { arm, coverage: { planned: armRows.length, completed: completed.length, failed: armRows.length - completed.length }, confusion, classifications, missingClassifications,
      falseAllowance: rate(falseAllowance, denied), eligibilityMiss: rate(eligibilityMiss, expectedEligible), relevantRecall: rate(retrieved, relevant),
      materialPrecision: rate(selectedRelevant, materialCount), zeroLexicalRecall: rate(zeroLexicalSelected, zeroLexical),
      baseGateLeaks: baseLeaks, phantomSelected: phantom, excludedMarkerLeaks: markerLeaks, excludedMemoryEmbeddingLeaks: encodingLeaks, oversizedSelected: oversized,
      budgetViolations: completed.filter(row => row.contextChars! > row.budget).length,
      embeddingRequests: armRows.reduce((sum, row) => sum + row.embedding.requests, 0), embeddingInputBytes: armRows.reduce((sum, row) => sum + row.embedding.inputBytes, 0),
      cacheHits: armRows.reduce((sum, row) => sum + row.embedding.cacheHits, 0), elapsedMs: armRows.reduce((sum, row) => sum + row.elapsedMs, 0) };
  });
  const pairs = gold.tasks.map(task => {
    const all = EVALUATION_ARMS.map(arm => rows.find(row => row.taskId === task.taskId && row.arm === arm)!);
    const [lexical, cold, hot, rebuilt] = all;
    const valid = all.every(row => row.status === "completed") && ["sourceHash", "corpusHash", "scopeHash", "taskHash", "budget"].every(key =>
      all.every(row => row[key as keyof MemoryControlObservation] === lexical![key as keyof MemoryControlObservation])) &&
      all.every(row => JSON.stringify(row.candidates) === JSON.stringify(lexical!.candidates));
    return { taskId: task.taskId, valid, coldHotEqual: valid ? cold!.resultHash === hot!.resultHash : null,
      rebuiltEqual: valid ? cold!.resultHash === rebuilt!.resultHash : null, quarantine: rebuilt!.quarantine };
  });
  let pairedRelevant = 0, pairedLexical = 0, pairedSemantic = 0;
  for (const pair of pairs.filter(pair => pair.valid)) {
    const expected = gold.tasks.find(task => task.taskId === pair.taskId)!.memories.filter(memory => memory.eligible && memory.relevant);
    const lexical = rows.find(row => row.taskId === pair.taskId && row.arm === "lexical")!, semantic = rows.find(row => row.taskId === pair.taskId && row.arm === "fixed-cold")!;
    pairedRelevant += expected.length; pairedLexical += expected.filter(memory => lexical.material.includes(memory.reference)).length;
    pairedSemantic += expected.filter(memory => semantic.material.includes(memory.reference)).length;
  }
  return { version: 1, kind: "synthetic-control", cases: gold.tasks.length, observations: rows.length,
    failedObservations: rows.filter(row => row.status === "failed").length, arms, pairs, validPairs: pairs.filter(pair => pair.valid).length,
    pairedRecall: { lexical: rate(pairedLexical, pairedRelevant), fixedSemantic: rate(pairedSemantic, pairedRelevant),
      delta: pairedRelevant ? (pairedSemantic - pairedLexical) / pairedRelevant : null },
    notMeasured: { realTasks: null, realEmbedding: null, modelReasoning: null, maintenanceInformationPreservation: null, providerTokenUsage: null, providerCost: null },
    limitations: ["Fixture author specification, no independent human blind review", "Fixed feature vectors measure mechanics, not real semantic quality", "Metrics over completed rows require the reported coverage; failed cases are not successes", "Source BM25 is held fixed; full source-vector/graph/model pipeline is not evaluated"] };
}
