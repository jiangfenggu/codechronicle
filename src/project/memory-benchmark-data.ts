/**
 * E4b 草稿、独立标注和提供器的严格校验。Java 对照：Bean Validation 与配置值对象。
 * 允许显式未完成的草稿，但不生成评分真值，也不读取凭证或调用网络。
 */
import { relativePath } from "./paths";
import { excluded } from "./scan";
import { parseEmbeddingConfig } from "./embedding-config";
import { SCENARIO_TASK_KINDS } from "./scenario-rules";
import type { ScenarioTaskKind } from "./types";
import type { BenchmarkDataset, BenchmarkGold, BenchmarkProvider, BenchmarkSource } from "./memory-benchmark-types";
import { BENCHMARK_MAX_BYTES } from "./memory-benchmark-storage";

/**
 * 精确字段校验，防止未实现的运行选项被静默忽略。
 * @param raw 未受信任的 JSON 对象。
 * @param keys 全部允许且必需的字段。
 * @returns 未完成逐字段校验的普通对象；不能直接当作可信 DTO。
 * @throws 字段缺失、原型异常或未知字段时拒绝。
 */
export function benchmarkObject(raw: unknown, keys: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.getPrototypeOf(raw) !== Object.prototype || Object.keys(raw).length !== keys.length ||
    Object.keys(raw).some(key => !keys.includes(key))) throw new Error("E4b JSON 字段缺失或含未知字段");
  return raw as Record<string, unknown>;
}
export const benchmarkDigest = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
// 未配对 UTF-16 代理字符会在 UTF-8 编码时变成替代符，必须在摘要／预算之前拒绝。
const validText = (raw: unknown, max: number): raw is string => typeof raw === "string" && raw.trim().length > 0 && raw.length <= max &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Surrogate}]/u.test(raw);
const identifier = (raw: unknown): raw is string => typeof raw === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(raw);
const reference = (raw: unknown): raw is string => typeof raw === "string" && /^[KX]:[a-f0-9]{24}:[1-9]\d{0,5}$/.test(raw);
const integer = (raw: unknown, min: number, max: number): raw is number => Number.isSafeInteger(raw) && (raw as number) >= min && (raw as number) <= max;
const timestamp = (raw: unknown): boolean => typeof raw === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw) && Number.isFinite(Date.parse(raw)) && new Date(raw).toISOString() === raw;
const nullableText = (raw: unknown, max: number) => raw === null || validText(raw, max);
const nullableTime = (raw: unknown) => raw === null || timestamp(raw);
function list(raw: unknown, max: number): unknown[] {
  if (!Array.isArray(raw) || raw.length > max) throw new Error("E4b 列表容量无效"); return raw;
}
function repo(raw: unknown): string {
  if (!validText(raw, 128) || raw.includes("/")) throw new Error("E4b 仓库 ID 无效"); relativePath(raw); return raw;
}
function scope(raw: unknown, repositories: string[]): string[] {
  const values = list(raw, 64).map(repo);
  if (!values.length || new Set(values).size !== values.length || values.some(value => !repositories.includes(value))) throw new Error("E4b 仓库范围无效");
  return values;
}

/**
 * 校验资料快照，允许明确空草稿，但不将空草稿标记为可运行。
 * @param raw 有界资料 JSON。
 * @returns 路径、修订、范围和来源关系已核对的 DTO；真实性仍是使用者声明。
 * @throws 未知字段、重复、别名、非法路径或容量时拒绝，不执行源文件。
 */
export function parseBenchmarkDataset(raw: unknown): BenchmarkDataset {
  const o = benchmarkObject(raw, ["version", "kind", "origin", "projectId", "title", "author", "permission", "repositories", "sources", "memories", "tasks"]);
  if (o.version !== 1 || o.kind !== "memory-benchmark" || !["unverified", "redacted-real", "synthetic-example"].includes(o.origin as string) ||
    !nullableText(o.projectId, 128) || !nullableText(o.title, 512) || !nullableText(o.author, 128)) throw new Error("E4b 资料版本或来源无效");
  const permission = benchmarkObject(o.permission, ["localUse", "externalEmbeddingUse", "reviewedBy", "reviewedAt", "note"]);
  if (typeof permission.localUse !== "boolean" || typeof permission.externalEmbeddingUse !== "boolean" ||
    !nullableText(permission.reviewedBy, 128) || !nullableTime(permission.reviewedAt) || !nullableText(permission.note, 3000) || permission.externalEmbeddingUse && !permission.localUse) throw new Error("E4b 使用声明无效");
  const repositories = list(o.repositories, 64).map(repo);
  if (new Set(repositories.map(value => value.toLowerCase())).size !== repositories.length) throw new Error("E4b 仓库 ID 重复或大小写别名");
  const sourceIds = new Set<string>(), paths = new Set<string>();
  for (const value of list(o.sources, 256)) {
    const source = benchmarkObject(value, ["id", "repository", "path", "file", "sha256"]);
    if (!identifier(source.id) || sourceIds.has(source.id) || !repositories.includes(source.repository as string) || !validText(source.path, 1000) ||
      !validText(source.file, 1200) || source.sha256 !== null && !benchmarkDigest(source.sha256)) throw new Error("E4b 源码声明无效");
    relativePath(source.path); relativePath(source.file);
    if (excluded(source.path) || source.file !== `sources/${source.repository}/${source.path}` || paths.has(source.file.toLowerCase())) throw new Error("E4b 源码路径排除、冲突或别名");
    sourceIds.add(source.id); paths.add(source.file.toLowerCase());
  }
  const refs = new Set<string>();
  for (const value of list(o.memories, 128)) {
    const memory = benchmarkObject(value, ["reference", "title", "text", "repositories", "decision", "lifecycle", "evidence"]);
    if (!reference(memory.reference) || refs.has(memory.reference) || !validText(memory.title, 512) || !validText(memory.text, 32000) ||
      !["accepted", "candidate", "rejected"].includes(memory.decision as string) || !["active", "archived"].includes(memory.lifecycle as string)) throw new Error("E4b 记忆快照无效");
    const repositoriesInMemory = scope(memory.repositories, repositories);
    const evidence = list(memory.evidence, 64), bindings = new Set<string>();
    if (!evidence.length) throw new Error("E4b 记忆缺少来源绑定");
    for (const entry of evidence) {
      const binding = benchmarkObject(entry, ["sourceId", "sha256", "startLine", "endLine"]);
      const source = (o.sources as BenchmarkSource[]).find(item => item.id === binding.sourceId);
      if (!source || !repositoriesInMemory.includes(source.repository) || !benchmarkDigest(binding.sha256) || !integer(binding.startLine, 1, 1000000) ||
        !integer(binding.endLine, binding.startLine, 1000000)) throw new Error("E4b 记忆来源或行范围无效");
      const key = `${binding.sourceId}:${binding.startLine}:${binding.endLine}`;
      if (bindings.has(key)) throw new Error("E4b 记忆来源绑定重复");
      bindings.add(key);
    }
    refs.add(memory.reference);
  }
  const taskIds = new Set<string>();
  for (const value of list(o.tasks, 32)) {
    const task = benchmarkObject(value, ["id", "query", "kind", "repositories", "mode", "contextChars", "originNote"]);
    if (!identifier(task.id) || taskIds.has(task.id) || !validText(task.query, 3000) || !SCENARIO_TASK_KINDS.includes(task.kind as ScenarioTaskKind) ||
      !["off", "observe", "enforce"].includes(task.mode as string) || !integer(task.contextChars, 2000, 32000) || !validText(task.originNote, 3000)) throw new Error("E4b 任务快照无效");
    scope(task.repositories, repositories); taskIds.add(task.id);
  }
  return o as unknown as BenchmarkDataset;
}

/**
 * 解析独立人工标注，null 只表示尚未裁定，完整性由只读准备报告判断。
 * @param raw 独立 Gold JSON。
 * @param dataset 受检资料，不调用场景规则计算 Gold。
 * @returns 受检标签；合法结构不代表人审已完成。
 * @throws 重复或未知任务／修订、矛盾基本标签、非法独立性声明时拒绝。
 */
export function parseBenchmarkGold(raw: unknown, dataset: BenchmarkDataset): BenchmarkGold {
  const o = benchmarkObject(raw, ["version", "kind", "materialHash", "method", "annotator", "reviewedAt", "note", "tasks"]);
  if (o.version !== 1 || o.kind !== "independent-annotations" || o.materialHash !== null && !benchmarkDigest(o.materialHash) ||
    !["unreviewed", "independent-human"].includes(o.method as string) || !nullableText(o.annotator, 128) || !nullableTime(o.reviewedAt) || !nullableText(o.note, 3000)) throw new Error("E4b Gold 元数据无效");
  if (o.method === "independent-human" && (!o.annotator || o.annotator === dataset.author || !o.reviewedAt || !o.note)) throw new Error("E4b 独立人工标注须有不同于资料作者的标注者、时间和理由");
  const ids = new Set<string>();
  for (const value of list(o.tasks, 32)) {
    const task = benchmarkObject(value, ["taskId", "expectedAnswer", "memories"]), refs = new Set<string>();
    if (!dataset.tasks.some(item => item.id === task.taskId) || ids.has(task.taskId as string) || !nullableText(task.expectedAnswer, 32000)) throw new Error("E4b Gold 任务无效");
    ids.add(task.taskId as string);
    for (const value of list(task.memories, 128)) {
      const row = benchmarkObject(value, ["reference", "baseAllowed", "scenario", "eligible", "relevant", "rationale"]);
      if (!dataset.memories.some(item => item.reference === row.reference) || refs.has(row.reference as string) ||
        ["baseAllowed", "eligible", "relevant"].some(key => row[key] !== null && typeof row[key] !== "boolean") ||
        row.scenario !== null && !["matched", "blocked", "unknown"].includes(row.scenario as string) || !nullableText(row.rationale, 3000) || row.eligible === true && row.baseAllowed === false) throw new Error("E4b Gold 修订标签无效或矛盾");
      refs.add(row.reference as string);
    }
  }
  return o as unknown as BenchmarkGold;
}

/**
 * 校验提供器与整个计划的硬预算，仅解析数据，不读取凭证变量或初始化 HTTP。
 * @param raw 只包含端点、模型、环境变量名及预算的 JSON。
 * @returns 标准化后的提供器配置；local-only 禁止使用可能跨网络转发的显式代理。
 * @throws 协议、范围、密钥字段、端点或预算不合法时拒绝。
 */
export function parseBenchmarkProvider(raw: unknown): BenchmarkProvider {
  const o = benchmarkObject(raw, ["version", "kind", "scope", "embedding", "budget"]);
  if (o.version !== 1 || o.kind !== "embedding-preparation" || !["local-only", "external-redacted"].includes(o.scope as string)) throw new Error("E4b 提供器版本或范围无效");
  const budget = benchmarkObject(o.budget, ["repetitions", "maxRequests", "maxInputBytes", "maxRequestBodyBytes"]);
  if (!integer(budget.repetitions, 1, 5) || !integer(budget.maxRequests, 1, 100000) || !integer(budget.maxInputBytes, 1, 1000000000) ||
    !integer(budget.maxRequestBodyBytes, 1, BENCHMARK_MAX_BYTES)) throw new Error("E4b 提供器硬预算无效");
  if (o.embedding !== null) {
    const embedding = parseEmbeddingConfig(o.embedding), url = new URL(embedding.baseUrl);
    const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname.toLowerCase());
    if (url.username || url.password || url.search || url.hash || o.scope === "local-only" && !local) throw new Error("E4b local-only 需要明确回环端点，端点不能含凭证、查询或片段");
    if (!validText(embedding.model, 512) || embedding.baseUrl.length > 2000) throw new Error("E4b 提供器模型或端点容量无效");
    if (o.scope === "local-only" && embedding.proxyEnv) throw new Error("E4b local-only 不允许配置外部代理；请使用直连回环服务");
    return { ...o, embedding } as unknown as BenchmarkProvider;
  }
  return o as unknown as BenchmarkProvider;
}
