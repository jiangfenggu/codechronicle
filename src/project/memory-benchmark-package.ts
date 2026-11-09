/**
 * E4b 可编辑资料包。Java 对照：有界只读 Repository、草稿工厂和独立人工工作单。
 * 从显式文件读取快照；不加载业务配置、模型或原生账本，不运行源码或生成真实标签。
 */
import * as path from "node:path";
import { readCacheFile } from "./cache-storage";
import { hash, isWithin } from "./paths";
import { fileLanguageCapabilities } from "../languages/registry";
import { benchmarkObject, parseBenchmarkDataset, parseBenchmarkGold, parseBenchmarkProvider } from "./memory-benchmark-data";
import { BENCHMARK_MAX_BYTES, assertBenchmarkInventory, benchmarkInventory, benchmarkJson, benchmarkOrder,
  benchmarkUtf8, createBenchmarkDirectory, verifyBenchmarkSnapshot, writeBenchmarkFile } from "./memory-benchmark-storage";
import type { BenchmarkDataset, BenchmarkFile, BenchmarkGold, BenchmarkPackage, BenchmarkProvider } from "./memory-benchmark-types";

export const BENCHMARK_DRAFT_GUIDE = `# E4b 资料准备

这是空草稿，尚无真实任务或人工标注，不是评测结果。

1. 填写 dataset.json 的不透明项目、作者标识、脱敏真实来源及使用声明。
2. 显式填写 repositories、sources、memories、tasks，将源码放到 sources/<仓库>/<相对路径>。
3. sources 使用 id/repository/path/file/sha256；inspect 报告实际 SHA-256，固定后填回 sha256。
4. memories 保存 reference/title/text/repositories/decision/lifecycle/evidence。reference 是完整 K/X 修订；text 保留条件与反例。
5. evidence 使用 sourceId/sha256/startLine/endLine。旧摘要可构造来源失效反例，不会被当成当前有效记忆。
6. tasks 使用 id/query/kind/repositories/mode/contextChars/originNote。每个任务必须注明脱敏来源。
7. annotate --dataset <资料目录> --output <包外新文件> 导出空人工标签。独立人员填写全部任务×记忆及理由，再手动替换 gold.json。
8. 人工填 baseAllowed/scenario/eligible/relevant/rationale，可另填 expectedAnswer。不要从被测检索结果倒推 Gold。
9. 资料变化后重新 annotate；它只依赖资料和源码，允许旧 Gold 已过期。身份独立性和真实性由使用者声明。
10. provider.json 配置 OpenAI-compatible embedding、scope 和硬预算；只填凭证环境变量名。local-only 仅接受无代理的回环端点。
11. inspect 为只读，ready 为真才能用所见 datasetHash 创建 plan。计划固定资料、标签、提供器和当前准备协议。
12. inspect-plan 必须使用创建计划时返回的 planHash。准备命令不发网络请求、不执行构建或模型。
13. R2 使用 bind 只读绑定原生项目，inspect-binding 复核；仅显式 run 才发受限 K/X 向量请求，inspect-run 只读检查结果。

用法：npm run benchmark:memory -- --help
完整字段见 docs/真实任务评测E4b-R1实现与续接指南-2026-11-04.md；执行见 docs/原生评测E4b-R2实现与续接指南-2026-11-05.md。
`;

/**
 * 读取完整文件快照，但只解释资料与源码；重新标注不能依赖已过期的旧 Gold。
 * @param root 显式资料目录。
 * @param maxBytes 此次读取的共同容量，计划检查会扣除其他制品后传入剩余预算。
 * @returns 固定字节、来源观测和两个摘要；不向控制台输出正文。
 * @throws 非法路径、UTF-8、未知文件、来源变化或容量不足时拒绝。
 */
function readBenchmarkMaterials(root: string, maxBytes: number) {
  if (typeof root !== "string" || !root.trim() || !Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > BENCHMARK_MAX_BYTES) {
    throw new Error("E4b 需要有效资料目录和读取预算");
  }
  const inventory = benchmarkInventory(root), files: BenchmarkFile[] = [];
  let total = 0;
  const read = (file: string, max = maxBytes) => {
    const body = readCacheFile(root, file, Math.min(max, maxBytes - total));
    total += body.bytes.length;
    const item = { path: file, sha256: body.hash, bytes: body.bytes };
    files.push(item);
    return item;
  };
  const dataset = parseBenchmarkDataset(benchmarkJson(read("dataset.json").bytes));
  const expected = ["dataset.json", "gold.json", "provider.json", ...dataset.sources.map(source => source.file)];
  if (inventory.files.includes("README.md")) expected.push("README.md");
  assertBenchmarkInventory(inventory, expected, ["sources"]);
  const goldFile = read("gold.json"), providerFile = read("provider.json");
  benchmarkUtf8(goldFile.bytes);
  benchmarkUtf8(providerFile.bytes);
  if (expected.includes("README.md")) benchmarkUtf8(read("README.md").bytes);
  const sources = dataset.sources.map(source => {
    const body = read(source.file, 256000), text = benchmarkUtf8(body.bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw new Error("E4b 来源不是允许的 UTF-8 文本");
    if (source.sha256 !== null && source.sha256 !== body.sha256) throw new Error("E4b 源码摘要变化");
    return { id: source.id, file: source.file, sha256: body.sha256, bytes: body.bytes.length,
      lines: text.split(/\r?\n/).length, language: fileLanguageCapabilities(source.path) };
  });
  for (const memory of dataset.memories) {
    for (const evidence of memory.evidence) {
      const source = sources.find(item => item.id === evidence.sourceId)!;
      if (evidence.sha256 === source.sha256 && evidence.endLine > source.lines) throw new Error("E4b 当前证据行范围超出来源");
    }
  }
  files.sort((left, right) => benchmarkOrder(left.path, right.path));
  const materialHash = hash(JSON.stringify(files.filter(file => file.path === "dataset.json" || file.path.startsWith("sources/"))
    .map(file => [file.path, file.sha256])));
  const datasetHash = hash(JSON.stringify(files.map(file => [file.path, file.sha256])));
  verifyBenchmarkSnapshot(root, files, inventory);
  return { dataset, goldFile, providerFile, files, sources, materialHash, datasetHash };
}

/**
 * 只读核对资料、标注和提供器，保留明确的准备缺口。
 * @param root 显式资料目录。
 * @param maxBytes 共同字节上限，默认为 8 MB；不按文件分别放大容量。
 * @returns 受检快照及 ready；ready 仅表示声明和标签齐全，不证明真实效果。
 * @throws 文件结构、来源、标签或提供器无效时拒绝。
 */
export function inspectMemoryBenchmark(root: string, maxBytes = BENCHMARK_MAX_BYTES): BenchmarkPackage {
  const input = readBenchmarkMaterials(root, maxBytes);
  const { dataset, files, sources, materialHash, datasetHash } = input;
  const gold = parseBenchmarkGold(benchmarkJson(input.goldFile.bytes), dataset);
  const provider = parseBenchmarkProvider(benchmarkJson(input.providerFile.bytes));
  const issues: string[] = [];
  if (dataset.origin !== "redacted-real") issues.push("真实任务来源尚未声明；示例和未核对资料不能生成真实计划");
  for (const field of ["projectId", "title", "author"] as const) if (!dataset[field]) issues.push(`资料元数据未完成：${field}`);
  if (!dataset.permission.localUse || !dataset.permission.reviewedBy || !dataset.permission.reviewedAt || !dataset.permission.note) issues.push("脱敏、本地使用及人审声明未完成");
  for (const field of ["repositories", "sources", "memories", "tasks"] as const) if (!dataset[field].length) issues.push(`资料集合为空：${field}`);
  if (dataset.sources.some(source => source.sha256 === null)) issues.push("源码实际摘要尚未固定");
  if (gold.materialHash !== materialHash) issues.push("Gold 未绑定当前完整资料，需重新标注");
  if (gold.method !== "independent-human" || !gold.annotator || gold.annotator === dataset.author || !gold.reviewedAt || !gold.note) issues.push("独立人工标注声明未完成");
  for (const task of dataset.tasks) {
    const label = gold.tasks.find(item => item.taskId === task.id);
    if (!label || label.memories.length !== dataset.memories.length || label.memories.some(row =>
      [row.baseAllowed, row.scenario, row.eligible, row.relevant, row.rationale].some(value => value === null))) {
      issues.push(`任务标注未完成：${task.id}`);
    }
  }
  if (provider.embedding === null) issues.push("embedding 提供器尚未配置");
  if (provider.scope === "external-redacted" && !dataset.permission.externalEmbeddingUse) issues.push("外部 embedding 范围未获资料使用声明支持");
  return { dataset, gold, provider, sources, files, materialHash, datasetHash, ready: issues.length === 0, issues };
}

/**
 * 独占初始化空草稿，默认无使用声明、提供器或人工标签，不伪造真实案例。
 * @param options 新输出目录。
 * @returns 准备未完成的草稿检查结果。
 * @throws 目标已存在、路径或写入失败时拒绝，保留失败现场。
 */
export function initMemoryBenchmark(options: { output: string }): BenchmarkPackage {
  const o = benchmarkObject(options, ["output"]);
  if (typeof o.output !== "string" || !o.output.trim()) throw new Error("E4b init 需要新目录");
  const dataset: BenchmarkDataset = { version: 1, kind: "memory-benchmark", origin: "unverified", projectId: null, title: null, author: null,
    permission: { localUse: false, externalEmbeddingUse: false, reviewedBy: null, reviewedAt: null, note: null }, repositories: [], sources: [], memories: [], tasks: [] };
  const gold: BenchmarkGold = { version: 1, kind: "independent-annotations", materialHash: null, method: "unreviewed", annotator: null, reviewedAt: null, note: null, tasks: [] };
  const provider: BenchmarkProvider = { version: 1, kind: "embedding-preparation", scope: "local-only", embedding: null,
    budget: { repetitions: 1, maxRequests: 100, maxInputBytes: 1000000, maxRequestBodyBytes: 1000000 } };
  createBenchmarkDirectory(o.output);
  for (const [name, value] of Object.entries({ dataset, gold, provider })) writeBenchmarkFile(o.output, `${name}.json`, JSON.stringify(value, null, 2));
  writeBenchmarkFile(o.output, "README.md", BENCHMARK_DRAFT_GUIDE);
  return inspectMemoryBenchmark(o.output);
}

/**
 * 导出完整空标注矩阵，不读取旧标签结论，也不计算场景、资格或相关性。
 * @param options 资料目录及包外新 Gold 文件；资料修改后允许旧 Gold 失配或损坏。
 * @returns 固定 materialHash 和全 null 标签，交给独立人员填写。
 * @throws 空任务／记忆、无效源码、包内输出、链接或已有文件时拒绝。
 */
export function annotateMemoryBenchmark(options: { dataset: string; output: string }): BenchmarkGold {
  const o = benchmarkObject(options, ["dataset", "output"]);
  if (typeof o.dataset !== "string" || !o.dataset.trim() || typeof o.output !== "string" || !o.output.trim()) throw new Error("E4b annotate 输入无效");
  const input = readBenchmarkMaterials(o.dataset, BENCHMARK_MAX_BYTES), target = path.resolve(o.output);
  if (!input.dataset.tasks.length || !input.dataset.memories.length || isWithin(path.resolve(o.dataset), target)) {
    throw new Error("E4b annotate 需要非空任务和记忆，输出须在资料包外");
  }
  const gold: BenchmarkGold = { version: 1, kind: "independent-annotations", materialHash: input.materialHash, method: "unreviewed", annotator: null, reviewedAt: null, note: null,
    tasks: input.dataset.tasks.map(task => ({ taskId: task.id, expectedAnswer: null, memories: input.dataset.memories.map(memory => ({ reference: memory.reference,
      baseAllowed: null, scenario: null, eligible: null, relevant: null, rationale: null })) })) };
  writeBenchmarkFile(path.dirname(target), path.basename(target), JSON.stringify(gold, null, 2));
  return gold;
}
