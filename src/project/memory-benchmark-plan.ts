/**
 * E4b 计划编译与封存。Java 对照：不可变命令计划、预算编译器与完整性检查器。
 * 只计算可能输入的摘要、请求上界并封存资料；不创建 HTTP 客户端、不执行原生记忆写入。
 */
import * as path from "node:path";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { hash, isWithin } from "./paths";
import { javaHelperSources, pythonHelperSource } from "./semantic-tools";
import { goHelperSources } from "./go-tools";
import { benchmarkDigest, benchmarkObject } from "./memory-benchmark-data";
import { inspectMemoryBenchmark } from "./memory-benchmark-package";
import { BENCHMARK_MAX_BYTES, BENCHMARK_MAX_FILES, assertBenchmarkInventory, benchmarkInventory, benchmarkApplicationInventory, benchmarkJson,
  createBenchmarkDirectory, verifyBenchmarkSnapshot, writeBenchmarkFile } from "./memory-benchmark-storage";
import type { BenchmarkBatch, BenchmarkInput, BenchmarkInputManifest, BenchmarkPackage,
  BenchmarkPlan, BenchmarkProtocol } from "./memory-benchmark-types";

const BATCH_SIZE = 16;
const RUNTIME_CHECKS = [
  "重新核对原生项目身份、最新修订、人工决定、生命周期、来源及工程事件产物",
  "通过原生场景、冲突／替代关系、依赖和完整仓库范围资格后再编码",
  "实际编码文本必须匹配已封存的完整检索文本摘要，Gold／标准答案不得入模",
  "逐请求约束实际输入、批次、端点、数据范围和剩余预算；禁止隐式重试或降级",
  "分别记录词法、真实向量冷热与重建组的实际请求、缓存命中、失败及可比性",
  "独立保存实际提供器 token／费用及人工引用、推理、信息保留评审；未知值保持未测",
];

/**
 * 固定实际应用代码、依赖锁定和 Node 版本；测试文件不影响准备协议。
 * @returns 当前代码清单与整体摘要，包含预算所依据的原生向量请求实现。
 * @throws 代码缺失、链接或容量超限时拒绝，不给旧计划自动换版本。
 * @remarks 只读取当前程序安装目录，不访问资料里给出的可执行文件或配置路径。
 */
export function memoryBenchmarkProtocol(): BenchmarkProtocol {
  const runtimeRoot = path.resolve(__dirname, ".."), extension = path.extname(__filename);
  const inventory = benchmarkApplicationInventory(runtimeRoot, extension === ".js");
  const code = inventory.files.filter(file => file.endsWith(extension) && !file.endsWith(`.test${extension}`) && file !== `selftest${extension}`);
  let total = 0;
  const files = code.map(file => {
    const result = readCacheFile(runtimeRoot, file, BENCHMARK_MAX_BYTES - total);
    total += result.bytes.length;
    return { path: `application/${file}`, sha256: result.hash };
  });
  for (const file of ["package.json", "package-lock.json", "tsconfig.json"]) {
    const result = readCacheFile(path.dirname(runtimeRoot), file, BENCHMARK_MAX_BYTES - total);
    total += result.bytes.length;
    files.push({ path: file, sha256: result.hash });
  }
  // 新增固定语言助手也是应用实现；准备协议绑定其源码，不要求安装/启动可选 JDK。
  for (const file of javaHelperSources().files) files.push({ path: `parsers/java/${file.name}`, sha256: file.sha256 });
  files.push({ path: "parsers/python/semantic_helper.py", sha256: pythonHelperSource().hash });
  files.push({ path: "parsers/go/main.go", sha256: goHelperSources().sourceHash });
  if (!code.includes(`project/memory-benchmark-plan${extension}`) || !code.includes(`project/embeddings${extension}`)) {
    throw new Error("E4b 当前准备协议代码不完整，请重新构建");
  }
  const protocol = { version: "e4b-preparation-v1" as const, node: process.version, files };
  return { ...protocol, hash: hash(JSON.stringify(protocol)) };
}

/** 将已校验文本转成输入摘要，保留实际 UTF-8 字节；不把引用或标题额外拼入编码文本。 */
function inputDigest(kind: BenchmarkInput["kind"], reference: string, text: string): BenchmarkInput {
  return { kind, reference, sha256: hash(text), inputBytes: Buffer.byteLength(text, "utf8") };
}

/**
 * 编译 Gold 无关的输入上界。仓库范围必须完整包含一条记忆，避免跨仓库经验被误放行。
 * @param input 已受检资料快照；只读取 dataset、sources 和 provider。
 * @returns 查询与可能编码记忆的摘要、排除原因及逐批实际 JSON 字节。
 * @throws 缺失提供器时拒绝。该函数不运行场景规则，也不宣称候选已通过原生资格。
 */
export function compileBenchmarkInputs(input: Pick<BenchmarkPackage, "dataset" | "sources" | "provider">): BenchmarkInputManifest {
  const embedding = input.provider.embedding;
  if (!embedding) throw new Error("E4b 计划需要显式 embedding 提供器");
  return { version: 1, kind: "memory-embedding-inputs", model: embedding.model, batchSize: BATCH_SIZE,
    tasks: input.dataset.tasks.map(task => {
      const query = inputDigest("query", task.id, task.query);
      const candidates: BenchmarkInput[] = [], texts: string[] = [];
      const excluded: { reference: string; reasons: string[] }[] = [];
      for (const memory of input.dataset.memories) {
        const reasons: string[] = [];
        if (memory.decision !== "accepted") reasons.push("not-accepted");
        if (memory.lifecycle !== "active") reasons.push("archived");
        if (!memory.repositories.every(repository => task.repositories.includes(repository))) reasons.push("outside-task-scope");
        if (memory.evidence.some(evidence => input.sources.find(source => source.id === evidence.sourceId)?.sha256 !== evidence.sha256)) reasons.push("stale-evidence");
        if (reasons.length) excluded.push({ reference: memory.reference, reasons });
        else { candidates.push(inputDigest("memory", memory.reference, memory.text)); texts.push(memory.text); }
      }
      const batches: BenchmarkBatch[] = [];
      let maxRequestBodyBytes = 0;
      // 原生 rankMemories 在没有候选时连查询向量也不请求；重复正文按空缓存保留全部位置。
      if (candidates.length) {
        const inputs = [query, ...candidates], allTexts = [task.query, ...texts];
        // 资格复核可能去掉夹在长正文之间的短文本，不能只取当前连续分批的最大值。
        // JSON 字符串编码后的字节才是请求体贡献，原始字符数无法覆盖转义和 UTF-8。
        const largest = [...allTexts].sort((left, right) =>
          Buffer.byteLength(JSON.stringify(right)) - Buffer.byteLength(JSON.stringify(left))).slice(0, BATCH_SIZE);
        maxRequestBodyBytes = Buffer.byteLength(JSON.stringify({ model: embedding.model, input: largest, encoding_format: "float" }));
        for (let start = 0; start < inputs.length; start += BATCH_SIZE) {
          const batch = inputs.slice(start, start + BATCH_SIZE);
          const body = JSON.stringify({ model: embedding.model, input: allTexts.slice(start, start + BATCH_SIZE), encoding_format: "float" });
          batches.push({ inputs: batch, bodyHash: hash(body), bodyBytes: Buffer.byteLength(body, "utf8"),
            inputBytes: batch.reduce((sum, item) => sum + item.inputBytes, 0) });
        }
      }
      return { taskId: task.id, query, candidates, excluded, batches, maxRequestBodyBytes };
    }) };
}

/** 固定 JSON 序列化；planHash 与 inputsHash 均绑定实际落盘字节，空白改动也需要新摘要。 */
function serialize(value: unknown): string { return JSON.stringify(value, null, 2) + "\n"; }

/**
 * 汇总整个实验的保守请求上界，并在创建任何输出之前拒绝超限。
 * @param input 已准备完整的资料。
 * @param inputs 不含 Gold 的输入清单。
 * @param protocol 当前实现与运行时版本。
 * @returns 不授予执行权限的完整计划。
 * @throws 草稿未完成、请求／输入／单批请求体或计划读取容量超限时拒绝。
 */
export function compileBenchmarkPlan(input: Pick<BenchmarkPackage, "ready" | "dataset" | "provider" | "datasetHash" | "materialHash" | "files">,
  inputs: BenchmarkInputManifest, protocol: BenchmarkProtocol): BenchmarkPlan {
  if (!input.ready) throw new Error("E4b 资料尚未准备完整，请先运行 inspect 并补齐缺口");
  const budget = input.provider.budget;
  const batches = inputs.tasks.flatMap(task => task.batches);
  const requests = batches.length * budget.repetitions;
  const inputBytes = batches.reduce((sum, batch) => sum + batch.inputBytes, 0) * budget.repetitions;
  const observations = input.dataset.tasks.length * budget.repetitions;
  const arms: BenchmarkPlan["arms"] = [
    { name: "lexical", repetitions: budget.repetitions, observations, maxRequests: 0, maxInputBytes: 0 },
    ...(["real-cold", "real-hot", "real-rebuilt"] as const).map(name => ({ name,
      repetitions: budget.repetitions, observations, maxRequests: requests, maxInputBytes: inputBytes })),
  ];
  const totals = { observations: observations * arms.length, maxRequests: requests * 3, maxInputBytes: inputBytes * 3,
    largestRequestBodyBytes: Math.max(0, ...inputs.tasks.map(task => task.maxRequestBodyBytes)) };
  if (totals.maxRequests > budget.maxRequests) throw new Error("E4b 最大请求数预算不足");
  if (totals.maxInputBytes > budget.maxInputBytes) throw new Error("E4b UTF-8 输入字节预算不足");
  if (totals.largestRequestBodyBytes > budget.maxRequestBodyBytes) throw new Error("E4b 单批 JSON 请求体预算不足");
  return { version: 1, kind: "memory-benchmark-preparation", datasetHash: input.datasetHash,
    materialHash: input.materialHash, inputsHash: hash(serialize(inputs)), protocol,
    files: input.files.map(file => ({ path: file.path, sha256: file.sha256, bytes: file.bytes.length })), arms, totals,
    execution: "not-authorized", requiredRuntimeChecks: [...RUNTIME_CHECKS],
    notMeasured: { realTasks: null, realEmbedding: null, modelReasoning: null,
      maintenanceInformationPreservation: null, providerTokenUsage: null, providerCost: null } };
}

/**
 * 只读核对计划原字节、封存资料、全部派生统计及当前协议，不能只相信计划自报的计数。
 * @param options 计划目录和创建时保存的 planHash；必须从包外提供精确摘要。
 * @returns 通过完整核对的计划、输入清单和准备状态。
 * @throws 任何字节、协议、来源、标注或预算变化时拒绝，不重写旧计划。
 */
export function inspectMemoryBenchmarkPlan(options: { plan: string; expectedHash: string }) {
  const o = benchmarkObject(options, ["plan", "expectedHash"]);
  if (typeof o.plan !== "string" || !o.plan.trim() || !benchmarkDigest(o.expectedHash)) throw new Error("E4b inspect-plan 需要目录与精确 planHash");
  const inventory = benchmarkInventory(o.plan);
  const planFile = readCacheFile(o.plan, "plan.json", BENCHMARK_MAX_BYTES);
  if (planFile.hash !== o.expectedHash) throw new Error("E4b planHash 不匹配，计划字节已变化");
  const inputFile = readCacheFile(o.plan, "inputs.json", BENCHMARK_MAX_BYTES - planFile.bytes.length);
  const sealed = inspectMemoryBenchmark(path.join(o.plan, "dataset"), BENCHMARK_MAX_BYTES - planFile.bytes.length - inputFile.bytes.length);
  const inputs = compileBenchmarkInputs(sealed), plan = compileBenchmarkPlan(sealed, inputs, memoryBenchmarkProtocol());
  // 与由封存资料重算的完整对象比较，未知字段、伪造统计和重绑协议都会失败。
  if (JSON.stringify(benchmarkJson(planFile.bytes)) !== JSON.stringify(plan) || hash(serialize(inputs)) !== inputFile.hash) {
    throw new Error("E4b 计划、输入清单或当前准备协议不一致，请重新创建计划");
  }
  const files = [
    { path: "plan.json", sha256: planFile.hash, bytes: planFile.bytes },
    { path: "inputs.json", sha256: inputFile.hash, bytes: inputFile.bytes },
    ...sealed.files.map(file => ({ ...file, path: `dataset/${file.path}` })),
  ];
  assertBenchmarkInventory(inventory, files.map(file => file.path));
  verifyBenchmarkSnapshot(o.plan, files, inventory);
  return { directory: path.resolve(o.plan), planHash: planFile.hash, plan, inputs, status: "prepared" as const };
}

/**
 * 封存一个完整计划。plan.json 最后写入，前面步骤失败留下的目录不会被识别为完整计划。
 * @param options 资料目录、刚检查到的 datasetHash 和新的独立输出目录。
 * @param hooks 测试故障注入点；CLI 不接受此参数，不来自资料或模型。
 * @returns 经重新检查的不可变计划；不读取密钥值或发起网络请求。
 * @throws 资料不完整、预算不足、目录互相包含、输入变化或协议变化时拒绝。
 */
export function planMemoryBenchmark(options: { dataset: string; expectedHash: string; output: string },
  hooks: { afterSnapshot?: () => void; beforePublish?: () => void } = {}) {
  const o = benchmarkObject(options, ["dataset", "expectedHash", "output"]);
  if (typeof o.dataset !== "string" || !o.dataset.trim() || typeof o.output !== "string" || !o.output.trim() || !benchmarkDigest(o.expectedHash)) {
    throw new Error("E4b plan 需要资料、新输出目录及精确 datasetHash");
  }
  const datasetRoot = path.resolve(o.dataset), output = path.resolve(o.output);
  assertCacheRoot(datasetRoot);
  assertCacheRoot(output);
  if (isWithin(datasetRoot, output) || isWithin(output, datasetRoot)) throw new Error("E4b 资料与计划目录不能互相包含");
  const input = inspectMemoryBenchmark(datasetRoot);
  if (input.datasetHash !== o.expectedHash) throw new Error("E4b datasetHash 不匹配，请重新检查资料");
  const protocol = memoryBenchmarkProtocol(), inputs = compileBenchmarkInputs(input), plan = compileBenchmarkPlan(input, inputs, protocol);
  const planText = serialize(plan), inputsText = serialize(inputs);
  const bytes = input.files.reduce((sum, file) => sum + file.bytes.length, 0) + Buffer.byteLength(planText) + Buffer.byteLength(inputsText);
  const directories = new Set<string>(["dataset"]);
  for (const file of input.files) {
    const parts = `dataset/${file.path}`.split("/");
    for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  if (bytes > BENCHMARK_MAX_BYTES || directories.size + input.files.length + 2 > BENCHMARK_MAX_FILES) throw new Error("E4b 完整计划超出共同读取容量");
  hooks.afterSnapshot?.();
  createBenchmarkDirectory(output);
  for (const file of input.files) writeBenchmarkFile(output, `dataset/${file.path}`, file.bytes);
  writeBenchmarkFile(output, "inputs.json", inputsText);
  hooks.beforePublish?.();
  const current = inspectMemoryBenchmark(datasetRoot);
  if (current.datasetHash !== input.datasetHash || memoryBenchmarkProtocol().hash !== protocol.hash) throw new Error("E4b 资料或准备协议在封存期间变化");
  if (inspectMemoryBenchmark(path.join(output, "dataset")).datasetHash !== input.datasetHash) throw new Error("E4b 封存副本与原始资料不一致");
  writeBenchmarkFile(output, "plan.json", planText);
  return inspectMemoryBenchmarkPlan({ plan: output, expectedHash: hash(planText) });
}
