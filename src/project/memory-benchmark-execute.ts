/** 单组原生对照：BM25 观察、共用资格、K/X 排序与同一上下文装配器。 */
import * as fs from "node:fs";
import { hash } from "./paths";
import { knowledgeMemoryCandidates } from "./domain-store";
import { experienceMemoryCandidates } from "./experience-store";
import { sourceChunks, lexicalChunks } from "./chunks";
import { prepareMemoryContext, assembleContext, retrievalScope, type RetrievalBoundary } from "./context";
import { createScenarioSession } from "./scenario-session";
import { rankMemories } from "./memory-retrieval";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { CACHE_DEFAULTS } from "./cache-config";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance, type CacheOperationHooks } from "./cache-quarantine-operations";
import { writeBenchmarkFile, createBenchmarkDirectory } from "./memory-benchmark-storage";
import { benchmarkSerialize, type loadBenchmarkBinding } from "./memory-benchmark-binding";
import { benchmarkTaskConfig } from "./memory-benchmark-native";
import { BenchmarkStop, type BenchmarkObservation } from "./memory-benchmark-runtime-types";
import type { BenchmarkTask } from "./memory-benchmark-types";
import type { BenchmarkRequestJournal } from "./memory-benchmark-requests";
import type { ProjectConfig } from "./types";

export type LoadedBenchmarkBinding = Awaited<ReturnType<typeof loadBenchmarkBinding>>;
export interface BenchmarkRunHooks {
  signal?: AbortSignal;
  point?: (point: "before-arm" | "after-arm" | "before-request" | "before-quarantine" | "before-publish", row?: BenchmarkObservation) => void | Promise<void>;
  quarantine?: CacheOperationHooks;
}

/** 每次任务/重复的缓存都由执行器独占创建，所有权描述放在 E3 扫描根之外。 */
export function benchmarkCacheConfig(loaded: LoadedBenchmarkBinding, task: BenchmarkTask, output: string): ProjectConfig {
  return { ...benchmarkTaskConfig(loaded.cfg, loaded.provider, task), output, projectId: loaded.snapshot.projectId,
    cacheMaintenance: { ...CACHE_DEFAULTS, enabled: true, allowQuarantine: true } };
}

/** 隔离完整冷组缓存后使用新的生产目录，保留旧 manifest，允许真实向量重建后变化。 */
export async function quarantineBenchmarkCache(directory: string, cfg: ProjectConfig, row: BenchmarkObservation,
  cold: BenchmarkObservation, runId: string, hooks: BenchmarkRunHooks): Promise<void> {
  if (!cold.cacheReferences.length) { row.quarantine = "not-needed"; return; }
  row.quarantine = "failed";
  await hooks.point?.("before-quarantine", row);
  assertCacheRoot(cfg.output);
  for (const vector of cold.vectorHashes) if (readCacheFile(cfg.output, vector.path, 1000000).hash !== vector.sha256) throw new Error("E4b 专属冷缓存发生冲突");
  const plan = await planCacheMaintenance(cfg);
  if (JSON.stringify(plan.plan.items.map(item => item.sourceRelative).sort()) !== JSON.stringify([...cold.cacheReferences].sort())) throw new Error("E4b 隔离清单包含非本次缓存或遗漏");
  writeBenchmarkFile(directory, `cache-operations/${row.id}-planned.json`, benchmarkSerialize({ version: 1,
    runner: "memory-benchmark/e4b-r2", runId, observationId: row.id, purpose: "isolated-evaluation-cache-rebuild", plan }));
  const reviewed = await reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "accept",
    note: `memory-benchmark/e4b-r2 执行器 ${runId}：显式 run 授权隔离本次专属派生缓存，用于重建对照；不是人工知识审核。` });
  const applied = await applyCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash,
    approvalHash: reviewed.reviews.at(-1)!.approvalHash, operationId: plan.plan.id }, hooks.quarantine);
  writeBenchmarkFile(directory, `cache-operations/${row.id}-result.json`, benchmarkSerialize({ version: 1,
    runner: "memory-benchmark/e4b-r2", runId, observationId: row.id, planHash: plan.planHash, journal: applied.journal }));
  if (applied.journal.status !== "complete" || cold.cacheReferences.some(relative => fs.existsSync(`${cfg.output}/${relative}`))) throw new Error("E4b 专属缓存隔离未完成");
  row.quarantine = "completed";
}

/**
 * 执行一次对照，不接收 Gold。
 * @param revalidate 每批和装配边界全量只读检查原生绑定。
 * @returns 观测通过引用原地填充，并保存上下文与完整场景轨迹。
 * @throws 资格、绑定、预算、网络、取消或缓存异常时保留外层已写的开始记录。
 */
export async function executeBenchmarkArm(loaded: LoadedBenchmarkBinding, task: BenchmarkTask, row: BenchmarkObservation,
  cacheConfig: ProjectConfig, directory: string, journal: BenchmarkRequestJournal, revalidate: () => Promise<void>, hooks: BenchmarkRunHooks): Promise<void> {
  const cfg = benchmarkTaskConfig(loaded.cfg, loaded.provider, task), index = loaded.index;
  const manifest = loaded.inputs.tasks.find(item => item.taskId === task.id)!;
  // R1 保守清单先缩小范围；之后还必须通过原生最新修订、关系和场景门禁。
  const boundary: RetrievalBoundary = { repositories: [...task.repositories],
    files: loaded.dataset.sources.filter(source => task.repositories.includes(source.repository)).map(source => `${source.repository}/${source.path}`),
    memoryReferences: manifest.candidates.map(item => item.reference) };
  const session = createScenarioSession(index, cfg, task.kind, task.query, undefined, { explicitRepositories: [...task.repositories] });
  const chunked = sourceChunks({ ...index, files: index.files.filter(file => boundary.files.includes(file.id)) });
  const ranked = lexicalChunks(chunked.chunks, task.query);
  const options = { boundary, priorityFiles: [...boundary.files], task: task.kind, scenarioSession: session, lexicalOnly: row.arm === "lexical" };
  const scope = retrievalScope(index, cfg, ranked, options.priorityFiles, [], boundary);
  const eligibility = prepareMemoryContext(index, task.query, cfg, [], ranked, chunked.chunks.length, chunked.oversizedLines, options);
  const candidatesNow = () => [...knowledgeMemoryCandidates(index, cfg, task.query, eligibility),
    ...experienceMemoryCandidates(index, cfg, task.query, scope.repositories, eligibility)];
  const candidates = candidatesNow();
  row.eligible = candidates.map(item => item.reference).sort();
  row.baseAllowed = session.trace().evaluations.map(item => item.memoryRef).sort();
  row.classifications = session.trace().evaluations.map(item => ({ reference: item.memoryRef, result: item.result }));
  row.candidates = candidates.map(item => ({ reference: item.reference, textHash: hash(item.text), lexicalScore: item.lexicalScore }));
  const authorized = [{ input: manifest.query, text: task.query }, ...candidates.map(candidate => {
    const input = manifest.candidates.find(item => item.reference === candidate.reference);
    if (!input || input.sha256 !== hash(candidate.text) || input.inputBytes !== Buffer.byteLength(candidate.text)) throw new BenchmarkStop("input-invalid");
    return { input, text: candidate.text };
  })];
  writeBenchmarkFile(directory, `observations/${row.id}-prepared.json`, benchmarkSerialize(row));
  writeBenchmarkFile(directory, `observations/${row.id}-scenario.json`, benchmarkSerialize(session.report()));
  const control = journal.control(row.id, authorized, async () => {
    await hooks.point?.("before-request", row);
    await revalidate();
    try {
      eligibility.assert(index, cfg, task.query, scope.repositories);
      if (JSON.stringify(candidatesNow()) !== JSON.stringify(candidates)) throw new Error("changed");
    } catch { throw new BenchmarkStop("binding-invalid"); }
  }, hooks.signal);
  const memory = row.arm === "lexical" ? undefined : await rankMemories(cfg, task.query, candidates, { cacheConfig, control });
  row.cacheHits = memory?.trace.cacheHits ?? 0;
  row.cacheReferences = [...memory?.trace.cacheReferences ?? []].sort();
  row.vectorHashes = row.cacheReferences.map(relative => ({ path: relative, sha256: readCacheFile(cacheConfig.output, relative, 1000000).hash }));
  await revalidate();
  eligibility.assert(index, cfg, task.query, scope.repositories);
  const context = assembleContext(index, task.query, cfg, [], ranked, chunked.chunks.length, chunked.oversizedLines,
    { ...options, memory, memoryEligibility: eligibility });
  row.sourceObservationHash = hash(JSON.stringify(context.trace.selected));
  row.contextHash = hash(context.text); row.contextChars = context.text.length;
  row.selected = [...context.evidence].filter(ref => /^[KX]:/.test(ref)).sort();
  row.budgetOmitted = [...context.trace.memoryBudgetOmitted ?? []].sort();
  if (row.selected.some(ref => !row.eligible.includes(ref)) || context.files.some(id => !boundary.files.includes(id))) throw new BenchmarkStop("input-invalid");
  writeBenchmarkFile(directory, `observations/${row.id}-context.json`, benchmarkSerialize({ text: context.text, trace: context.trace, scenario: session.report() }));
  await hooks.point?.("after-arm", row);
  await revalidate();
  row.status = "completed";
}

/** 只在空的新生产目录中建立缓存；历史缓存或别名不能被执行器认领。 */
export function createBenchmarkCache(root: string): void { createBenchmarkDirectory(root); }
