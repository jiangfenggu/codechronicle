/**
 * 项目配置的加载与运行时校验入口。
 * Java 对照：类型接口描述配置 DTO，本模块承担配置绑定及字段校验；不执行模型或业务任务。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { CommandSpec, MemoryRetrievalConfig, ProjectConfig } from "./types";
import { realLocation, validateOutput } from "./paths";
import { parseAiConfig } from "../ai/client";
import { parseHttpNetwork } from "../ai/http";
import { relativePath } from "./paths";
import { parseModelRegistry, resolveProfile } from "./profiles";
import { parseServerConfig } from "./server-config";
import { parseLinuxDeployment } from "./deployment";
import { parseSchedule } from "./schedule";
import { validationEnvironment } from "./validation-env";
import { parseEmbeddingConfig } from "./embedding-config";
import { parseProjectId } from "./identity";
import { parseKnowledgeServices } from "./external/config";
import { parseMemoryGovernance } from "./scenario-config";
import { parseCacheMaintenance } from "./cache-config";
import { parseSemanticConfig } from "./semantic-config";
import { parseStorageInspection } from "./storage-config";
import { parseStorageMaintenance } from "./storage-maintenance-config";
import { parseContractConfig } from "./contract-config";
import { parseWebConfig } from "./web-config";
import {parseEvolutionConfig} from "./evolution-config";

/**
 * 在读取 JSON 字段之前确认输入是非空对象。
 * @param value 尚未校验的值。
 * @returns 可按字段名访问、但字段值仍需分别校验的对象。
 * @throws 输入是 null、数组或非对象时抛错。
 */
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("配置必须是对象");
  return value as Record<string, unknown>;
}

/**
 * 解析有上下限的整数；只把 undefined 当作未填写。
 * @param value 原始字段值。
 * @param fallback 字段缺省时使用的值。
 * @param min 包含在允许范围内的最小值。
 * @param max 包含在允许范围内的最大值。
 * @returns 合法整数或缺省值。
 * @throws 数值类型、整数性或范围不满足时抛错，不强制转换字符串。
 */
function integer(value: unknown, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`配置数值须为 ${min}～${max} 之间的整数`);
  }
  return value;
}

/**
 * 解析操作者配置的验证命令；参数保存为数组，避免把输入拼接成 shell 命令。
 * @param value 原始命令配置。
 * @returns 命令、参数、超时及可选环境变量白名单。
 * @throws 命令/参数格式或允许环境变量配置不合法时抛错；此处不执行命令。
 */
function ratio(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) throw new Error("contextRelevance 必须为 0～1 之间的数值");
  return value;
}

function command(value: unknown): CommandSpec {
  const o = object(value);
  if (typeof o.command !== "string" || !o.command.trim() || !Array.isArray(o.args) ||
    o.args.some((a) => typeof a !== "string" || /[\x00\r\n]/.test(a))) {
    throw new Error("命令必须包含 command 字符串和 args 字符串数组");
  }
  if (o.allowEnv !== undefined && (!Array.isArray(o.allowEnv) || o.allowEnv.length > 50 || o.allowEnv.some((v) => typeof v !== "string"))) {
    throw new Error("validation.allowEnv须为最多50个环境变量名称");
  }
  return { command: o.command, args: o.args as string[], timeoutMs: integer(o.timeoutMs, 180000, 100, 3600000),
    ...(o.allowEnv === undefined ? {} : { allowEnv: o.allowEnv as string[] }) };
}

/**
 * 解析 K/X 语义检索配置，在发起任何网络请求之前拒绝无效或误拼的选项。
 *
 * @param raw JSON 中的 rag.memory；undefined 表示继续使用原有词法检索。
 * @param hasEmbedding 是否已经解析出共享的向量服务配置。
 * @returns 规范化配置；未配置时返回 undefined，不改变旧配置的行为。
 * @throws 字段未知、类型/范围无效，或开启功能却没有向量服务时抛错。
 */
function parseMemoryRetrieval(raw: unknown, hasEmbedding: boolean): MemoryRetrievalConfig | undefined {
  if (raw === undefined) return undefined;
  const value = object(raw);
  const allowed = new Set(["enabled", "maxEntries", "minSimilarity"]);
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error("rag.memory 包含未知字段，仅支持 enabled、maxEntries、minSimilarity");
  }
  if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
    throw new Error("rag.memory.enabled 必须为布尔值");
  }
  // 严格比较避免把字符串 "false" 等 JavaScript 真值误当成用户的开启授权。
  const enabled = value.enabled === true;
  if (enabled && !hasEmbedding) throw new Error("开启 rag.memory 需要配置 rag.embedding");
  const minSimilarity = value.minSimilarity === undefined ? 0.35 : value.minSimilarity;
  if (typeof minSimilarity !== "number" || !Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
    throw new Error("rag.memory.minSimilarity 必须为 0～1 之间的有限数值");
  }
  return {
    enabled,
    maxEntries: integer(value.maxEntries, 2000, 1, 20000),
    minSimilarity,
  };
}

/**
 * 将不可信的 JSON 配置转换为核心流程使用的配置对象。
 *
 * @param value 原始 JSON；使用 unknown 而非 any，要求读取字段前先做运行时校验。
 * @param base 解析相对路径的目录，默认是当前进程工作目录。
 * @returns 已校验路径、容量、模型及各类显式开关的项目配置。
 * @throws 路径不存在、输出越界或任一配置字段无效时抛错；本函数不调用模型或外部知识服务。
 */
export function parseProjectConfig(value: unknown, base = process.cwd()): ProjectConfig {
  const o = object(value);
  if (typeof o.root !== "string" || typeof o.output !== "string" || !o.root || !o.output) {
    throw new Error("必须配置 root（源码目录）和 output（仓库外产物目录）");
  }
  const root = realLocation(path.resolve(base, o.root));
  if (!fs.statSync(root).isDirectory()) throw new Error("root 必须是目录");
  const output = realLocation(path.resolve(base, o.output));
  validateOutput(root, output);
  const validation: Record<string, CommandSpec[]> = Object.create(null) as Record<string, CommandSpec[]>;
  if (o.validation !== undefined) {
    for (const [repo, specs] of Object.entries(object(o.validation))) {
      if (!Array.isArray(specs)) throw new Error("validation 的每个仓库必须配置命令数组");
      validation[repo] = specs.map(command);
    }
  }
  const exclude = o.exclude ?? [];
  if (!Array.isArray(exclude) || exclude.some((v) => typeof v !== "string" || !v)) {
    throw new Error("exclude 必须是非空路径前缀字符串数组");
  }
  const rag = o.rag === undefined ? undefined : object(o.rag);
  const graph = o.graph === undefined ? {} : object(o.graph);
  const sync = o.sync === undefined ? undefined : object(o.sync);
  if (sync) {
    if (typeof sync.enabled !== "boolean" || !Array.isArray(sync.repositories) || !sync.repositories.length || sync.repositories.length > 200 ||
      sync.repositories.some((id) => typeof id !== "string" || id.includes("/") || relativePath(id) !== id) ||
      new Set(sync.repositories).size !== sync.repositories.length) throw new Error("sync需要enabled布尔值和不重复的仓库ID白名单repositories（最多200个）");
    if (sync.refreshVectors !== undefined && typeof sync.refreshVectors !== "boolean") throw new Error("sync.refreshVectors必须为布尔值");
    parseHttpNetwork(sync);
    if (sync.noProxyEnv !== undefined) throw new Error("sync不支持noProxyEnv，请通过Git自身绕过配置管理");
  }
  if (graph.enabled !== undefined && typeof graph.enabled !== "boolean") throw new Error("graph.enabled 必须是布尔值");
  let embedding;
  if (rag?.embedding !== undefined) {
    embedding = parseEmbeddingConfig(rag.embedding);
  }
  const memory = parseMemoryRetrieval(rag?.memory, embedding !== undefined);
  const policies: ProjectConfig["policies"] = {};
  if (o.policies !== undefined) {
    const value = object(o.policies);
    for (const kind of ["review", "retrieval"] as const) {
      if (value[kind] !== undefined) {
        if (typeof value[kind] !== "string" || !value[kind].trim()) throw new Error("规范路径必须为非空字符串");
        policies[kind] = path.resolve(base, value[kind]);
      }
    }
  }
  const services = o.services ?? [];
  if (!Array.isArray(services) || services.length > 200 || services.some((s) => !s || typeof s !== "object" ||
    typeof s.from !== "string" || !s.from.trim() || typeof s.to !== "string" || !s.to.trim() ||
    typeof s.reason !== "string" || !s.reason.trim() || s.reason.length > 1000)) {
    throw new Error("services 必须为包含 from、to 和 reason 的依赖数组，最多200条");
  }
  const config: ProjectConfig = {
    root, output, gitExe: typeof o.gitExe === "string" ? o.gitExe : "git",
    ...(o.projectId === undefined ? {} : { projectId: parseProjectId(o.projectId) }),
    maxFiles: integer(o.maxFiles, 10000, 1, 200000),
    maxFileBytes: integer(o.maxFileBytes, 256000, 1024, 2000000),
    maxIndexBytes: integer(o.maxIndexBytes, 32000000, 1024, 512000000),
    historyBatch: integer(o.historyBatch, 100, 1, 10000),
    maxHistory: integer(o.maxHistory, 10000, 1, 1000000),
    maxDiffChars: integer(o.maxDiffChars, 12000, 0, 100000),
    contextChars: integer(o.contextChars, 100000, 4000, 500000),
    maxReadFiles: integer(o.maxReadFiles, 20, 1, 100),
    maxRepairAttempts: integer(o.maxRepairAttempts, 0, 0, 2),
    // 只在显式配置时写入对象：新增可选字段不改变既有配置的解析结果和已保存计划的配置摘要。
    ...(o.maxFormatRetries === undefined ? {} : { maxFormatRetries: integer(o.maxFormatRetries, 1, 0, 2) }),
    ...(o.contextRelevance === undefined ? {} : { contextRelevance: ratio(o.contextRelevance) }),
    ...(o.planContextChars === undefined ? {} : { planContextChars: integer(o.planContextChars, 100000, 4000, 500000) }),
    ...(o.memoryGovernance === undefined ? {} : { memoryGovernance: parseMemoryGovernance(o.memoryGovernance) }),
    ...(o.memoryEvolution===undefined?{}:{memoryEvolution:parseEvolutionConfig(o.memoryEvolution)}),
    ...(o.cacheMaintenance === undefined ? {} : { cacheMaintenance: parseCacheMaintenance(o.cacheMaintenance) }),
    ...(o.semanticAnalysis === undefined ? {} : { semanticAnalysis: parseSemanticConfig(o.semanticAnalysis, base) }),
    ...(o.storageInspection === undefined ? {} : { storageInspection: parseStorageInspection(o.storageInspection) }),
    ...(o.storageMaintenance === undefined ? {} : { storageMaintenance: parseStorageMaintenance(o.storageMaintenance) }),
    ...(o.contracts === undefined ? {} : { contracts: parseContractConfig(o.contracts,base) }),
    ...(rag ? { rag: {
      maxChunks: integer(rag.maxChunks, 2000, 1, 20000),
      maxIndexChunks: integer(rag.maxIndexChunks, 20000, 1, 200000),
      ...(embedding ? { embedding } : {}),
      ...(memory ? { memory } : {}),
    } } : {}),
    graph: { enabled: graph.enabled !== false, maxFiles: integer(graph.maxFiles, 2000, 1, 20000),
      maxNodes: integer(graph.maxNodes, 20000, 1, 200000), maxEdges: integer(graph.maxEdges, 50000, 1, 500000),
      expansionDepth: integer(graph.expansionDepth, 1, 0, 3), expansionLimit: integer(graph.expansionLimit, 8, 0, 50) },
    policies, services,
    ...(o.knowledgeServices === undefined ? {} : { knowledgeServices: parseKnowledgeServices(o.knowledgeServices) }),
    ...(sync ? { sync: { enabled: sync.enabled as boolean, repositories: sync.repositories as string[],
      timeoutMs: integer(sync.timeoutMs, 120000, 1000, 1800000), refreshVectors: sync.refreshVectors === true,
      ...(sync.proxyEnv === undefined ? {} : { proxyEnv: sync.proxyEnv as string }) } } : {}),
    exclude: exclude as string[], validation,
    ...(o.ai === undefined ? {} : { ai: parseAiConfig(o.ai) }),
    ...parseModelRegistry(o.models, o.modelRouting),
    ...(o.server === undefined ? {} : { server: parseServerConfig(o.server) }),
    ...(o.deployment === undefined ? {} : { deployment: parseLinuxDeployment(o.deployment) }),
    ...(o.schedule === undefined ? {} : { schedule: parseSchedule(o.schedule) }),
  };
  for (const specs of Object.values(validation)) for (const spec of specs) validationEnvironment(config, spec.allowEnv);
  if (o.web !== undefined) config.web = parseWebConfig(o.web, config.server);
  if (config.memoryEvolution?.allowGeneration) {
    const id = config.memoryEvolution.maintenanceGeneration!.modelId;
    const ai = config.models && Object.hasOwn(config.models, id) ? config.models[id] : undefined;
    if (!ai || !("baseUrl" in ai) || !ai.maxTokens || ai.maxRetries) throw new Error("maintenanceGeneration需要models中的HTTP模型、显式maxTokens且maxRetries=0");
  }
  return config;
}

/**
 * 从 UTF-8 JSON 加载配置，合并所选档案，再执行完整字段校验。
 * @param file 配置文件路径；内部相对路径以该文件所在目录为基准。
 * @param profile 可选档案名，例如开发或部署环境。
 * @returns 可直接交给项目核心使用的配置。
 * @throws 读取失败、JSON 无效、档案不存在或配置校验失败时抛错；错误不会回显配置原文。
 */
export function loadProjectConfig(file: string, profile?: string): ProjectConfig {
  const content = fs.readFileSync(file, "utf8");
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { throw new Error("项目配置不是有效UTF-8 JSON；为保护凭证，不回显原文"); }
  return parseProjectConfig(resolveProfile(raw, profile), path.dirname(path.resolve(file)));
}
