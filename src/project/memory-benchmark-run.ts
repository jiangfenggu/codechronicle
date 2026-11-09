/**
 * E4b-R2 显式执行入口。运行仅写新目录，原生项目始终只读；失败请求绝不自动重放。
 * 每个观测开始、请求尝试和完成分别独占落盘，进程退出也保留未完成覆盖。
 */
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { benchmarkDigest, benchmarkObject } from "./memory-benchmark-data";
import { benchmarkInventory, createBenchmarkDirectory, writeBenchmarkFile } from "./memory-benchmark-storage";
import { benchmarkSerialize, loadBenchmarkBinding, readBenchmarkBinding } from "./memory-benchmark-binding";
import { assertBenchmarkOutput } from "./memory-benchmark-native";
import { BenchmarkRequestJournal } from "./memory-benchmark-requests";
import { benchmarkCacheConfig, createBenchmarkCache, executeBenchmarkArm, quarantineBenchmarkCache, type BenchmarkRunHooks } from "./memory-benchmark-execute";
import { BENCHMARK_ARMS, BenchmarkStop, type BenchmarkObservation } from "./memory-benchmark-runtime-types";
import { EmbeddingError } from "./embedding-execution";
import { scoreSealedMemoryBenchmark } from "./memory-benchmark-score";
import { sealBenchmarkRun } from "./memory-benchmark-run-storage";

/** 失败类别固定，绝不把底层文件内容、代理地址、密钥或服务响应正文记录为错误。 */
export function benchmarkFailure(error: unknown, signal?: AbortSignal): string {
  if (signal?.aborted) return "cancelled";
  if (error instanceof BenchmarkStop) return error.reason;
  if (error instanceof EmbeddingError) return error.httpStatus ? `${error.category}-${error.httpStatus}` : error.category;
  return "native-or-cache-operation-failed";
}

/**
 * 显式执行四组，只有此入口可以把 R1 的提供器配置交给网络客户端。
 * @param options 精确 bindingHash 和未存在的独立运行目录。
 * @param hooks 内部故障注入及取消；CLI 不接受这些字段。
 * @returns 运行状态、位置与独立指标；任务失败作为完整观测保存，不抛掉其他结果。
 * @throws 启动绑定不符、输出边界或持久化失败时拒绝，已有现场不会清理。
 */
export async function runMemoryBenchmark(options: { binding: string; expectedHash: string; output: string }, hooks: BenchmarkRunHooks = {}) {
  const o = benchmarkObject(options, ["binding", "expectedHash", "output"]);
  if (typeof o.binding !== "string" || !o.binding.trim() || typeof o.output !== "string" || !o.output.trim() || !benchmarkDigest(o.expectedHash)) throw new Error("E4b run 需要绑定、新目录和精确 bindingHash");
  const loaded = await loadBenchmarkBinding({ binding: options.binding, expectedHash: options.expectedHash });
  const directory = path.resolve(options.output);
  assertBenchmarkOutput(directory, [options.binding, loaded.cfg.root, loaded.cfg.output, loaded.snapshot.configPath]);
  const runId = randomUUID(), startedAt = new Date().toISOString();
  createBenchmarkDirectory(directory);
  for (const relative of benchmarkInventory(options.binding).files) {
    writeBenchmarkFile(directory, `binding/${relative}`, readCacheFile(options.binding, relative, 8000000).bytes);
  }
  const observations: BenchmarkObservation[] = [];
  for (const task of loaded.dataset.tasks) for (let repetition = 1; repetition <= loaded.provider.budget.repetitions; repetition++) for (const arm of BENCHMARK_ARMS) {
    observations.push({ version: 1, id: `${task.id}-r${repetition}-${arm}`, taskId: task.id, repetition, arm, status: "pending", error: null,
      bindingHash: loaded.bindingHash, comparisonHash: hash(JSON.stringify([loaded.bindingHash, task, loaded.snapshot.baselineHash, loaded.provider.budget])),
      sourceObservationHash: null, contextHash: null, contextChars: null, budget: task.contextChars,
      baseAllowed: [], classifications: [], eligible: [], selected: [], budgetOmitted: [], candidates: [],
      requests: 0, inputBytes: 0, cacheHits: null, cacheReferences: [], vectorHashes: [], elapsedMs: 0, quarantine: "not-run" });
  }
  writeBenchmarkFile(directory, "run-start.json", benchmarkSerialize({ version: 1, kind: "memory-benchmark-run", runId, startedAt,
    bindingHash: loaded.bindingHash, protocolHash: loaded.binding.protocolHash, observations }));
  const journal = new BenchmarkRequestJournal(directory, loaded.provider);
  let stop: string | null = null, bindingValid = true;
  const revalidate = async () => {
    if (hooks.signal?.aborted) throw new BenchmarkStop("cancelled");
    try {
      await loadBenchmarkBinding({ binding: options.binding, expectedHash: options.expectedHash });
      // 实际执行使用封存副本；原绑定与运行副本任一变化都必须停止。
      readBenchmarkBinding(path.join(directory, "binding"), options.expectedHash);
    } catch { bindingValid = false; throw new BenchmarkStop("binding-invalid"); }
    if (hooks.signal?.aborted) throw new BenchmarkStop("cancelled");
  };
  const owners = new Map<string, { cold: string; rebuilt: string; sha256: string }>();
  for (const row of observations) {
    const task = loaded.dataset.tasks.find(task => task.id === row.taskId)!;
    const caseId = `${task.id}-r${row.repetition}`;
    const cold = observations.find(item => item.taskId === row.taskId && item.repetition === row.repetition && item.arm === "real-cold")!;
    const dependent = row.arm === "real-hot" || row.arm === "real-rebuilt";
    if (stop || dependent && cold.status !== "completed") {
      row.status = "blocked"; row.error = stop ? `run-stopped:${stop}` : "cold-observation-unavailable";
      writeBenchmarkFile(directory, `observations/${row.id}-observation.json`, benchmarkSerialize(row)); continue;
    }
    row.status = "running";
    writeBenchmarkFile(directory, `observations/${row.id}-start.json`, benchmarkSerialize(row));
    const start = performance.now();
    try {
      await hooks.point?.("before-arm", row); await revalidate();
      if (!owners.has(caseId)) {
        const owner = { version: 1, runner: "memory-benchmark/e4b-r2", runId, caseId, bindingHash: loaded.bindingHash,
          purpose: "isolated-evaluation-cache", cold: `caches/${caseId}/cold`, rebuilt: `caches/${caseId}/rebuilt` };
        const text = benchmarkSerialize(owner);
        writeBenchmarkFile(directory, `cache-owners/${caseId}.json`, text);
        owners.set(caseId, { cold: path.join(directory, owner.cold), rebuilt: path.join(directory, owner.rebuilt), sha256: hash(text) });
      }
      const owner = owners.get(caseId)!;
      if (readCacheFile(directory, `cache-owners/${caseId}.json`, 10000).hash !== owner.sha256) throw new BenchmarkStop("storage-invalid");
      const coldConfig = benchmarkCacheConfig(loaded, task, owner.cold);
      if (row.arm === "real-cold") createBenchmarkCache(owner.cold);
      if (row.arm === "real-hot") for (const vector of cold.vectorHashes) {
        if (readCacheFile(owner.cold, vector.path, 1000000).hash !== vector.sha256) throw new Error("E4b 热组缓存冲突");
      }
      if (row.arm === "real-rebuilt") {
        try { await quarantineBenchmarkCache(directory, coldConfig, row, cold, runId, hooks); }
        catch (error) {
          writeBenchmarkFile(directory, `cache-operations/${row.id}-failure.json`, benchmarkSerialize({ version: 1,
            runner: "memory-benchmark/e4b-r2", runId, observationId: row.id, status: "failed", error: benchmarkFailure(error, hooks.signal) }));
          throw error;
        }
        createBenchmarkCache(owner.rebuilt);
      }
      const cache = row.arm === "real-rebuilt" ? benchmarkCacheConfig(loaded, task, owner.rebuilt) : coldConfig;
      await executeBenchmarkArm(loaded, task, row, cache, directory, journal, revalidate, hooks);
    } catch (error) {
      row.error = benchmarkFailure(error, hooks.signal); row.status = row.error === "cancelled" ? "interrupted" : "failed";
      if (error instanceof BenchmarkStop || error instanceof EmbeddingError && error.category === "auth" || hooks.signal?.aborted) stop = row.error;
      if (error instanceof BenchmarkStop && error.reason === "binding-invalid") bindingValid = false;
    } finally {
      const calls = journal.attempts.filter(attempt => attempt.observationId === row.id);
      row.requests = calls.length; row.inputBytes = calls.reduce((sum, call) => sum + call.inputBytes, 0);
      row.elapsedMs = performance.now() - start;
      writeBenchmarkFile(directory, `observations/${row.id}-observation.json`, benchmarkSerialize(row));
    }
  }
  try { await hooks.point?.("before-publish"); await revalidate(); }
  catch (error) { stop = benchmarkFailure(error, hooks.signal); bindingValid = false; }
  // 唯一解释 Gold 的步骤在所有请求完成以后。执行、资格、缓存与请求模块都没有标签参数。
  writeBenchmarkFile(directory, "observations.json", benchmarkSerialize(observations));
  const goldHash = loaded.binding.files.find(file => file.path === "plan/dataset/gold.json")!.sha256;
  const metrics = scoreSealedMemoryBenchmark(directory, goldHash, loaded.dataset, observations, journal.attempts, journal.receipts, bindingValid);
  writeBenchmarkFile(directory, "metrics.json", benchmarkSerialize(metrics));
  const status = stop === "cancelled" ? "interrupted" : stop || !metrics.completeCoverage ? "failed" : "completed";
  const finishedAt = new Date().toISOString();
  sealBenchmarkRun(directory, { version: 1, kind: "memory-benchmark-run", runId, startedAt, finishedAt, status,
    bindingHash: loaded.bindingHash, bindingValid, error: stop });
  return { directory, runId, status, bindingHash: loaded.bindingHash, metrics };
}
