/** 运行完整性与只读检查；没有完成清单的目录保留为中断现场，不续跑或重放请求。 */
import * as path from "node:path";
import * as fs from "node:fs";
import { hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { benchmarkDigest, benchmarkObject, parseBenchmarkDataset, parseBenchmarkProvider } from "./memory-benchmark-data";
import { benchmarkInventory, benchmarkJson, writeBenchmarkFile } from "./memory-benchmark-storage";
import { benchmarkSerialize } from "./memory-benchmark-binding";
import { BENCHMARK_ARMS, type BenchmarkBinding, type BenchmarkObservation, type BenchmarkRequestRecord, type BenchmarkReceiptRecord } from "./memory-benchmark-runtime-types";
import { scoreSealedMemoryBenchmark } from "./memory-benchmark-score";
import { parseCachePrepared } from "./cache-quarantine-store";

export interface BenchmarkRunManifest {
  version: 1; kind: "memory-benchmark-run"; runId: string; startedAt: string; finishedAt: string;
  status: "completed" | "failed" | "interrupted"; bindingHash: string; bindingValid: boolean; error: string | null;
}

/**
 * E3 在 link 后、unlink 前中断会留下本目录内的一对硬链接。
 * 只读检查允许且必须证明这两个物理路径恰为同次操作的源/隔离目标，拒绝外部别名。
 */
function runInventory(directory: string) {
  const vector = "rag/vectors/[a-f0-9]{64}/[a-f0-9]{64}\\.json";
  const permitted = new RegExp(`^caches/[a-z0-9-]+-r[1-5]/cold/(?:${vector}|maintenance/quarantine/[a-f0-9]{32}/files/${vector})$`);
  const inventory = benchmarkInventory(directory, 100000, relative => permitted.test(relative));
  const groups = new Map<string, { relative: string; links: number }[]>();
  for (const relative of inventory.files) {
    const stat = fs.lstatSync(path.join(directory, relative), { bigint: true });
    if (stat.nlink <= 1n) continue;
    const key = `${stat.dev}:${stat.ino}`, group = groups.get(key) ?? [];
    group.push({ relative, links: Number(stat.nlink) }); groups.set(key, group);
  }
  for (const group of groups.values()) {
    if (group.length !== 2 || group.some(item => item.links !== 2)) throw new Error("E4b 运行存在非 E3 内部硬链接");
    const target = group.find(item => item.relative.includes("/maintenance/quarantine/"));
    const source = target?.relative.replace(/\/maintenance\/quarantine\/[a-f0-9]{32}\/files\//, "/");
    if (!target || !group.some(item => item.relative === source)) throw new Error("E4b E3 双路径不匹配");
    const match = /^(caches\/[^/]+\/cold)\/maintenance\/quarantine\/([a-f0-9]{32})\/files\/(.+)$/.exec(target.relative)!;
    const prepared = parseCachePrepared(benchmarkJson(readCacheFile(directory, `${match[1]}/maintenance/quarantine/${match[2]}/prepared.json`, 16000000).bytes));
    const item = prepared.record.plan.items.find(item => item.sourceRelative === match[3] && item.targetRelative === `maintenance/quarantine/${match[2]}/files/${match[3]}`);
    if (!item || readCacheFile(directory, target.relative, item.bytes).hash !== item.sourceHash) throw new Error("E4b E3 双路径缺少固定计划依据");
  }
  return inventory;
}

/** 运行最多 100000 个目录项、512 MB；逐文件读取，避免一次加载所有向量。 */
function runFiles(directory: string) {
  const inventory = runInventory(directory);
  let bytes = 0;
  const files = inventory.files.filter(file => file !== "manifest.json").map(relative => {
    const file = readCacheFile(directory, relative, Math.min(16000000, 512000000 - bytes));
    bytes += file.bytes.length;
    return { path: relative, sha256: file.hash, bytes: file.bytes.length };
  });
  return { files, directories: inventory.directories };
}

/** 最后发布完整清单；保留冷组 E3 产物与重建新向量的不同摘要。 */
export function sealBenchmarkRun(directory: string, metadata: BenchmarkRunManifest): void {
  const snapshot = runFiles(directory);
  writeBenchmarkFile(directory, "manifest.json", benchmarkSerialize({ ...metadata, ...snapshot }));
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const integer = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/**
 * 只读检查原始观测、尝试与回执，重新独立计分，历史检查不要求旧原生项目仍存在。
 * @param options 显式运行目录；不接受重试、恢复或服务配置。
 * @returns 完整性、失败、中断、请求未知数和完整覆盖；损坏时返回 invalid。
 * @throws 命令参数或运行根无法安全枚举时拒绝；从不修改任何文件。
 */
export function inspectMemoryBenchmarkRun(options: { run: string }) {
  const o = benchmarkObject(options, ["run"]);
  if (typeof o.run !== "string" || !o.run.trim()) throw new Error("E4b inspect-run 需要运行目录");
  const directory = path.resolve(o.run);
  const read = (relative: string) => benchmarkJson(readCacheFile(directory, relative, 16000000).bytes);
  const issues: string[] = [];
  try {
    const inventory = runInventory(directory);
    const start = benchmarkObject(read("run-start.json"), ["version", "kind", "runId", "startedAt", "bindingHash", "protocolHash", "observations"]);
    if (start.version !== 1 || start.kind !== "memory-benchmark-run" || !benchmarkDigest(start.bindingHash) || !Array.isArray(start.observations)) throw new Error("start");
    const boundBytes = readCacheFile(directory, "binding/binding.json", 8000000);
    if (boundBytes.hash !== start.bindingHash) throw new Error("binding");
    const binding = benchmarkJson(boundBytes.bytes) as BenchmarkBinding;
    if (binding.version !== 1 || binding.protocolHash !== start.protocolHash || !Array.isArray(binding.files)) throw new Error("binding-shape");
    for (const file of binding.files) {
      const body = readCacheFile(directory, `binding/${file.path}`, 8000000);
      if (body.hash !== file.sha256 || body.bytes.length !== file.bytes) throw new Error("binding-material");
    }
    const dataset = parseBenchmarkDataset(read("binding/plan/dataset/dataset.json"));
    const provider = parseBenchmarkProvider(read("binding/plan/dataset/provider.json"));
    const expected = dataset.tasks.flatMap(task => Array.from({ length: provider.budget.repetitions }, (_, repeat) =>
      BENCHMARK_ARMS.map(arm => `${task.id}-r${repeat + 1}-${arm}`)).flat());
    const templates = start.observations as BenchmarkObservation[];
    if (!same(templates.map(row => row.id), expected) || templates.some(row => row.status !== "pending")) throw new Error("coverage");
    const observations = templates.map(template => {
      const final = `observations/${template.id}-observation.json`, prep = `observations/${template.id}-prepared.json`, begun = `observations/${template.id}-start.json`;
      const found = [final, prep, begun].find(relative => inventory.files.includes(relative));
      const row = found ? read(found) as BenchmarkObservation : { ...template };
      benchmarkObject(row, Object.keys(template));
      const task = dataset.tasks.find(task => task.id === row.taskId);
      if (!task || row.id !== template.id || row.bindingHash !== start.bindingHash || row.comparisonHash !== template.comparisonHash ||
        row.budget !== task.contextChars || row.arm !== template.arm || row.repetition !== template.repetition ||
        !["pending", "running", "completed", "failed", "blocked", "interrupted"].includes(row.status) ||
        !integer(row.requests) || !integer(row.inputBytes) || !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0 ||
        ![row.baseAllowed, row.classifications, row.eligible, row.selected, row.budgetOmitted, row.candidates, row.cacheReferences, row.vectorHashes].every(Array.isArray)) throw new Error("observation");
      if (row.status === "completed") {
        const context = read(`observations/${row.id}-context.json`) as { text: string; trace: { selected: unknown; memoryBudgetOmitted: string[]; scenario: { selected: string[] } } };
        if (typeof context.text !== "string" || hash(context.text) !== row.contextHash || context.text.length !== row.contextChars ||
          context.text.length > row.budget || hash(JSON.stringify(context.trace.selected)) !== row.sourceObservationHash ||
          !same([...context.trace.scenario.selected].sort(), row.selected) || !same([...context.trace.memoryBudgetOmitted].sort(), row.budgetOmitted)) throw new Error("context");
      }
      if (!inventory.files.includes(final)) { row.status = found ? "interrupted" : "pending"; row.error = found ? "observation-not-finalized" : "observation-not-started"; }
      return row;
    });
    const attempts: BenchmarkRequestRecord[] = [], receipts: BenchmarkReceiptRecord[] = [];
    const used = new Map<string, Set<number>>();
    for (const relative of inventory.files.filter(relative => /^requests\/\d{6}-attempt.json$/.test(relative))) {
      const attempt = read(relative) as BenchmarkRequestRecord;
      benchmarkObject(attempt, ["version", "id", "observationId", "reservedAt", "bodyHash", "bodyBytes", "inputBytes", "inputs", "positions"]);
      const row = observations.find(row => row.id === attempt.observationId), task = dataset.tasks.find(task => task.id === row?.taskId);
      if (!row || !task || row.arm === "lexical" || attempt.version !== 1 || attempt.id !== String(attempts.length + 1).padStart(6, "0") ||
        relative !== `requests/${attempt.id}-attempt.json` || !Array.isArray(attempt.inputs) || !attempt.inputs.length || attempt.inputs.length > 16 ||
        !Array.isArray(attempt.positions) || attempt.positions.length !== attempt.inputs.length) throw new Error("request-shape");
      const refs = [task.id, ...row.candidates.map(candidate => candidate.reference)];
      const positions = used.get(row.id) ?? new Set<number>(); used.set(row.id, positions);
      const texts = attempt.inputs.map((input, i) => {
        const position = attempt.positions[i]!;
        const text = input.kind === "query" && input.reference === task.id ? task.query :
          input.kind === "memory" ? dataset.memories.find(memory => memory.reference === input.reference && row.eligible.includes(memory.reference))?.text : undefined;
        if (!integer(position) || positions.has(position) || refs[position] !== input.reference || text === undefined || hash(text) !== input.sha256 ||
          Buffer.byteLength(text) !== input.inputBytes || (position === 0) !== (input.kind === "query")) throw new Error("request-input");
        positions.add(position); return text;
      });
      const body = JSON.stringify({ model: provider.embedding!.model, input: texts, encoding_format: "float" });
      if (hash(body) !== attempt.bodyHash || Buffer.byteLength(body) !== attempt.bodyBytes ||
        texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0) !== attempt.inputBytes || attempt.bodyBytes > provider.budget.maxRequestBodyBytes) throw new Error("request-budget");
      attempts.push(attempt);
      const receiptPath = `requests/${attempt.id}-receipt.json`;
      if (inventory.files.includes(receiptPath)) {
        const receipt = read(receiptPath) as BenchmarkReceiptRecord;
        benchmarkObject(receipt, ["version", "id", "status", "httpStatus", "usage", "error", "finishedAt"]);
        if (receipt.version !== 1 || receipt.id !== attempt.id || !["completed", "failed"].includes(receipt.status) ||
          receipt.httpStatus !== null && (!integer(receipt.httpStatus) || receipt.httpStatus < 100 || receipt.httpStatus > 599) ||
          receipt.usage !== null && (Object.keys(receipt.usage).length !== 2 || ![receipt.usage.promptTokens, receipt.usage.totalTokens].every(n => n === null || integer(n)))) throw new Error("receipt");
        receipts.push(receipt);
      }
    }
    if (inventory.files.filter(relative => relative.startsWith("requests/")).length !== attempts.length + receipts.length ||
      attempts.length > provider.budget.maxRequests || attempts.reduce((sum, attempt) => sum + attempt.inputBytes, 0) > provider.budget.maxInputBytes) throw new Error("request-coverage");
    for (const row of observations) {
      const calls = attempts.filter(attempt => attempt.observationId === row.id), bytes = calls.reduce((sum, attempt) => sum + attempt.inputBytes, 0);
      if (["completed", "failed", "blocked"].includes(row.status) && (row.requests !== calls.length || row.inputBytes !== bytes)) throw new Error("observation-requests");
      row.requests = calls.length; row.inputBytes = bytes;
    }
    let manifest: BenchmarkRunManifest | undefined;
    if (inventory.files.includes("manifest.json")) {
      const raw = benchmarkObject(read("manifest.json"), ["version", "kind", "runId", "startedAt", "finishedAt", "status", "bindingHash", "bindingValid", "error", "files", "directories"]);
      manifest = raw as unknown as BenchmarkRunManifest;
      const snapshot = runFiles(directory);
      if (manifest.runId !== start.runId || manifest.bindingHash !== start.bindingHash || typeof manifest.bindingValid !== "boolean" ||
        !["completed", "failed", "interrupted"].includes(manifest.status) || !same(snapshot.files, raw.files) || !same(snapshot.directories, raw.directories)) throw new Error("manifest");
      if (!same(read("observations.json"), observations)) throw new Error("aggregate-observations");
      if (manifest.status === "completed" && (!manifest.bindingValid || observations.some(row => row.status !== "completed") || receipts.length !== attempts.length)) throw new Error("completion");
    }
    const metrics = scoreSealedMemoryBenchmark(directory, binding.files.find(file => file.path === "plan/dataset/gold.json")!.sha256,
      dataset, observations, attempts, receipts, manifest?.bindingValid ?? false);
    if (manifest && !same(metrics, read("metrics.json"))) throw new Error("metrics");
    return { directory, status: manifest?.status ?? "interrupted", integrity: manifest ? "verified" : "incomplete",
      issues, runId: start.runId, bindingHash: start.bindingHash, metrics };
  } catch {
    issues.push("运行绑定、清单、观测、请求、上下文或独立计分核对失败；未修改或重放任何记录");
    return { directory, status: "invalid", integrity: "invalid", issues, metrics: null };
  }
}
