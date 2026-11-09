/**
 * 执行绑定封存与只读复核。绑定不是执行：只有显式 run 才会读取凭证并发请求。
 * 运行期只对 Gold 原字节做完整性摘要，标签语义只交给独立计分模块。
 */
import * as path from "node:path";
import { hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { benchmarkDigest, benchmarkObject, parseBenchmarkDataset, parseBenchmarkProvider } from "./memory-benchmark-data";
import { compileBenchmarkInputs, compileBenchmarkPlan, inspectMemoryBenchmarkPlan, memoryBenchmarkProtocol } from "./memory-benchmark-plan";
import { BENCHMARK_MAX_BYTES, assertBenchmarkInventory, benchmarkInventory, benchmarkJson, benchmarkOrder, benchmarkUtf8,
  createBenchmarkDirectory, writeBenchmarkFile } from "./memory-benchmark-storage";
import { assertBenchmarkOutput, readBenchmarkNative } from "./memory-benchmark-native";
import type { BenchmarkBinding } from "./memory-benchmark-runtime-types";
import { fileLanguageCapabilities } from "../languages/registry";

export const benchmarkSerialize = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";

/** 校验外部命令 DTO；不允许额外开关扩大协议范围。 */
function argumentsFor(raw: unknown, keys: string[]): Record<string, string> {
  const o = benchmarkObject(raw, keys);
  if (Object.values(o).some(value => typeof value !== "string" || !value.trim()) || !benchmarkDigest(o.expectedHash)) throw new Error("E4b 绑定需要目录及精确摘要");
  return o as Record<string, string>;
}

/**
 * 检查绑定封存字节与应用协议；此步骤不解释 Gold，也不访问原生项目。
 * @param directory 绑定目录。
 * @param expectedHash 包外保存的 bindingHash。
 * @returns 固定材料及执行需要的无 Gold 对象。
 * @throws 多余文件、摘要、协议或配置格式不符时拒绝。
 */
export function readBenchmarkBinding(directory: string, expectedHash: string) {
  if (!benchmarkDigest(expectedHash)) throw new Error("E4b bindingHash 无效");
  const file = readCacheFile(directory, "binding.json", BENCHMARK_MAX_BYTES);
  if (file.hash !== expectedHash) throw new Error("E4b bindingHash 不匹配");
  const raw = benchmarkObject(benchmarkJson(file.bytes), ["version", "kind", "planHash", "protocolHash", "files", "native", "execution", "restrictions"]);
  const protocol = memoryBenchmarkProtocol();
  if (raw.version !== 1 || raw.kind !== "memory-benchmark-binding" || raw.execution !== "explicit-run-required" ||
    raw.restrictions !== "bm25-declared-sources-and-memories-v1" || !benchmarkDigest(raw.planHash) ||
    raw.protocolHash !== protocol.hash || !Array.isArray(raw.files) || raw.files.length > 1023) throw new Error("E4b 执行绑定或当前协议不符，请从原资料重新生成计划");
  const binding = raw as unknown as BenchmarkBinding;
  let total = file.bytes.length;
  const contents = new Map<string, Buffer>();
  for (const entry of binding.files) {
    const item = benchmarkObject(entry, ["path", "sha256", "bytes"]);
    if (typeof item.path !== "string" || !item.path.startsWith("plan/") || !benchmarkDigest(item.sha256) ||
      !Number.isSafeInteger(item.bytes) || (item.bytes as number) < 0 || contents.has(item.path)) throw new Error("E4b 绑定文件清单无效");
    const body = readCacheFile(directory, item.path, Math.min(item.bytes as number, BENCHMARK_MAX_BYTES - total));
    total += body.bytes.length;
    if (body.hash !== item.sha256 || body.bytes.length !== item.bytes) throw new Error("E4b 封存计划资料已变化");
    contents.set(item.path, body.bytes);
  }
  assertBenchmarkInventory(benchmarkInventory(directory), ["binding.json", ...binding.files.map(file => file.path)]);
  const get = (name: string): Buffer => { const result = contents.get(name); if (!result) throw new Error("E4b 封存计划文件缺失"); return result; };
  if (hash(get("plan/plan.json")) !== binding.planHash) throw new Error("E4b 封存 planHash 不符");
  const dataset = parseBenchmarkDataset(benchmarkJson(get("plan/dataset/dataset.json")));
  const provider = parseBenchmarkProvider(benchmarkJson(get("plan/dataset/provider.json")));
  if (!provider.embedding || !dataset.tasks.length || !dataset.projectId) throw new Error("E4b 执行资料未准备完整");
  const files = [...contents].filter(([relative]) => relative.startsWith("plan/dataset/")).map(([relative, bytes]) =>
    ({ path: relative.slice("plan/dataset/".length), sha256: hash(bytes), bytes })).sort((a, b) => benchmarkOrder(a.path, b.path));
  const sourceNames = dataset.sources.map(source => source.file);
  const expected = ["dataset.json", "gold.json", "provider.json", ...sourceNames, ...(contents.has("plan/dataset/README.md") ? ["README.md"] : [])];
  if (JSON.stringify(files.map(file => file.path)) !== JSON.stringify(expected.sort(benchmarkOrder)) || contents.size !== files.length + 2) throw new Error("E4b 封存计划文件清单不符");
  const sources = dataset.sources.map(source => {
    const body = get(`plan/dataset/${source.file}`), sha256 = hash(body);
    if (sha256 !== source.sha256) throw new Error("E4b 封存源码摘要不符");
    return { id: source.id, file: source.file, sha256, bytes: body.length, lines: benchmarkUtf8(body).split(/\r?\n/).length,
      language: fileLanguageCapabilities(source.path) };
  });
  const materialHash = hash(JSON.stringify(files.filter(file => file.path === "dataset.json" || file.path.startsWith("sources/")).map(file => [file.path, file.sha256])));
  const datasetHash = hash(JSON.stringify(files.map(file => [file.path, file.sha256])));
  const inputs = compileBenchmarkInputs({ dataset, sources, provider });
  const plan = compileBenchmarkPlan({ ready: true, dataset, provider, files, datasetHash, materialHash }, inputs, protocol);
  if (hash(benchmarkSerialize(inputs)) !== hash(get("plan/inputs.json")) || JSON.stringify(benchmarkJson(get("plan/plan.json"))) !== JSON.stringify(plan)) {
    throw new Error("E4b 封存计划、预算、输入或准备协议不符，请重新生成计划");
  }
  return { directory: path.resolve(directory), bindingHash: expectedHash, binding, dataset, provider, inputs };
}

/** 全量只读核验原生资料，返回的配置仅供内部执行器使用，不输出凭证值。 */
export async function loadBenchmarkBinding(options: { binding: string; expectedHash: string }) {
  argumentsFor(options, ["binding", "expectedHash"]);
  const sealed = readBenchmarkBinding(options.binding, options.expectedHash);
  const native = await readBenchmarkNative(sealed.binding.native.configPath, sealed.dataset);
  if (JSON.stringify(native.snapshot) !== JSON.stringify(sealed.binding.native)) throw new Error("E4b 原生绑定已失效：身份、源码、规则、修订、事件或配置变化");
  readBenchmarkBinding(options.binding, options.expectedHash);
  return { ...sealed, ...native };
}

/** 只读检查的控制台摘要不含源码、查询、记忆正文或 Gold。 */
export async function inspectMemoryBenchmarkBinding(options: { binding: string; expectedHash: string }) {
  const loaded = await loadBenchmarkBinding(options);
  return { directory: loaded.directory, bindingHash: loaded.bindingHash, planHash: loaded.binding.planHash,
    projectId: loaded.snapshot.projectId, status: "bound" as const, execution: "explicit-run-required" as const,
    counts: { tasks: loaded.dataset.tasks.length, memories: loaded.dataset.memories.length, sources: loaded.dataset.sources.length } };
}

/**
 * 绑定准备计划与原生当前基线，并复制计划到新目录。binding.json 最后发布。
 * @param options planHash 必须是外部明确提供的所见摘要。
 * @returns 新 bindingHash；原项目不写锁、账本、指针或缓存。
 * @throws 准备协议过期、正文或来源不符、输出重叠时拒绝并保留失败现场。
 */
export async function bindMemoryBenchmark(options: { plan: string; expectedHash: string; config: string; output: string }) {
  argumentsFor(options, ["plan", "expectedHash", "config", "output"]);
  const plan = inspectMemoryBenchmarkPlan({ plan: options.plan, expectedHash: options.expectedHash });
  const dataset = parseBenchmarkDataset(benchmarkJson(readCacheFile(options.plan, "dataset/dataset.json", BENCHMARK_MAX_BYTES).bytes));
  const native = await readBenchmarkNative(options.config, dataset);
  assertBenchmarkOutput(options.output, [options.plan, native.cfg.root, native.cfg.output, options.config]);
  const files = benchmarkInventory(options.plan).files.map(relative => {
    const file = readCacheFile(options.plan, relative, BENCHMARK_MAX_BYTES);
    return { path: `plan/${relative}`, sha256: file.hash, bytes: file.bytes };
  });
  const binding: BenchmarkBinding = { version: 1, kind: "memory-benchmark-binding", planHash: plan.planHash,
    protocolHash: plan.plan.protocol.hash, files: files.map(file => ({ path: file.path, sha256: file.sha256, bytes: file.bytes.length })),
    native: native.snapshot, execution: "explicit-run-required", restrictions: "bm25-declared-sources-and-memories-v1" };
  const serialized = benchmarkSerialize(binding);
  if (files.reduce((sum, file) => sum + file.bytes.length, Buffer.byteLength(serialized)) > BENCHMARK_MAX_BYTES) throw new Error("E4b 完整绑定超出读取容量");
  createBenchmarkDirectory(options.output);
  for (const file of files) writeBenchmarkFile(options.output, file.path, file.bytes);
  inspectMemoryBenchmarkPlan({ plan: options.plan, expectedHash: options.expectedHash });
  const current = await readBenchmarkNative(options.config, dataset);
  if (JSON.stringify(current.snapshot) !== JSON.stringify(native.snapshot)) throw new Error("E4b 原生资料在绑定期间变化");
  writeBenchmarkFile(options.output, "binding.json", serialized);
  return inspectMemoryBenchmarkBinding({ binding: options.output, expectedHash: hash(serialized) });
}
