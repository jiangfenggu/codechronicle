/**
 * 场景配置与操作者声明的严格边界。
 * Java 对照：配置绑定/输入校验层；文件只按 UTF-8 JSON 读取，不执行脚本、规则或来源标签。
 * 声明对象冻结为单轮输入快照；文件来源及其原始字节摘要单独保存在 WeakMap，不进入 HTTP DTO。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { relativePath } from "./paths";
import type { MaintenanceGovernanceConfig, MemoryGovernanceConfig, ProjectConfig, ScenarioGovernanceConfig, ScenarioTaskDeclaration } from "./types";

/** 声明文件固定字节上限，避免读取用户无意传入的大文件。 */
export const SCENARIO_DECLARATION_MAX_BYTES = 16384;
/** 场景默认关闭，保持旧词法/向量路径的可配置兼容策略。 */
export const DEFAULT_SCENARIO_GOVERNANCE: Readonly<ScenarioGovernanceConfig> = Object.freeze({ mode: "off", maxFacts: 128, maxEntries: 2000 });
/** 整理默认关闭；容量不足拒绝整批计划，不保存部分结果。 */
export const DEFAULT_MAINTENANCE_GOVERNANCE: Readonly<MaintenanceGovernanceConfig> = Object.freeze({ enabled: false,
  useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 });

/** 本地文件来源不会被当作用户 JSON 字段或硬事实。 */
export interface ScenarioDeclarationSource {
  /** 操作者明确读取的绝对路径。 */
  path: string;
  /** 初次读取原始字节的 SHA-256；便于任务入口记录/复核。 */
  sourceHash: string;
}
const sources = new WeakMap<ScenarioTaskDeclaration, Readonly<ScenarioDeclarationSource>>();

/** 原始输入必须是普通 JSON 对象。 */
function object(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) ||
    (Object.getPrototypeOf(raw) !== Object.prototype && Object.getPrototypeOf(raw) !== null)) throw new Error(`${label}必须为对象`);
  return raw as Record<string, unknown>;
}

/** 仅 undefined 使用默认值，显式 null、数字字符串、NaN 和小数均拒绝。 */
function integer(raw: unknown, fallback: number, max: number, label: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > max) throw new Error(`${label}必须为1～${max}的整数`);
  return raw;
}

/**
 * 规范化已明确配置的 memoryGovernance，未配置时保持 undefined。
 * @param raw 顶层原始配置，只允许 scenario 和独立 maintenance。
 * @returns 规范化场景策略；没有配置时不增加项目字段。
 * @throws null、未知字段、尚不支持的向量整理或范围错误时抛错。
 */
export function parseMemoryGovernance(raw: unknown): MemoryGovernanceConfig | undefined {
  if (raw === undefined) return undefined;
  const value = object(raw, "memoryGovernance");
  if (Object.keys(value).some((key) => !["scenario", "maintenance"].includes(key))) throw new Error("memoryGovernance仅支持scenario和maintenance");
  const scenario = value.scenario === undefined ? {} : object(value.scenario, "memoryGovernance.scenario");
  if (Object.keys(scenario).some((key) => !["mode", "maxFacts", "maxEntries"].includes(key))) throw new Error("memoryGovernance.scenario包含未知字段");
  const mode = scenario.mode === undefined ? "off" : scenario.mode;
  if (mode !== "off" && mode !== "observe" && mode !== "enforce") throw new Error("memoryGovernance.scenario.mode必须为off、observe或enforce");
  let maintenance: MaintenanceGovernanceConfig | undefined;
  if (value.maintenance !== undefined) {
    const config = object(value.maintenance, "memoryGovernance.maintenance");
    if (Object.keys(config).some((key) => !["enabled", "useEmbedding", "maxEntries", "maxPairs", "maxProposals"].includes(key))) throw new Error("memoryGovernance.maintenance包含未知字段");
    for (const key of ["enabled", "useEmbedding"]) if (config[key] !== undefined && typeof config[key] !== "boolean") throw new Error(`maintenance.${key}必须为布尔值`);
    if (config.useEmbedding === true) throw new Error("记忆整理首版尚不支持useEmbedding=true；请使用本地精确分析");
    maintenance = { enabled: config.enabled === true, useEmbedding: false,
      maxEntries: integer(config.maxEntries, 2000, 2000, "maintenance.maxEntries"),
      maxPairs: integer(config.maxPairs, 5000, 5000, "maintenance.maxPairs"),
      maxProposals: integer(config.maxProposals, 100, 100, "maintenance.maxProposals") };
  }
  return { scenario: { mode, maxFacts: integer(scenario.maxFacts, 128, 128, "scenario.maxFacts"),
    maxEntries: integer(scenario.maxEntries, 2000, 20000, "scenario.maxEntries") }, ...(maintenance ? { maintenance } : {}) };
}

/**
 * 读取独立整理授权，手工构造配置也经过严格校验。
 * @param cfg 当前项目配置。
 * @returns 新的默认 disabled 策略或规范化容量限制。
 * @throws 未知字段、非法范围或显式向量整理时抛错，不调用提供器。
 * @remarks Java 对照：应用服务入口的配置绑定器，不继承 rag.memory 授权。
 */
export function maintenanceGovernance(cfg: ProjectConfig): MaintenanceGovernanceConfig {
  return parseMemoryGovernance(cfg.memoryGovernance)?.maintenance ?? { ...DEFAULT_MAINTENANCE_GOVERNANCE };
}

/**
 * 读取实际场景策略，手工构造的 ProjectConfig 也重新校验。
 * @param cfg 项目配置。
 * @returns 独立的 off/128/2000 默认值或规范化策略。
 * @throws 显式配置无效时抛错，不回退并继续使用旧行为。
 */
export function scenarioGovernance(cfg: ProjectConfig): ScenarioGovernanceConfig {
  return parseMemoryGovernance(cfg.memoryGovernance)?.scenario ?? { ...DEFAULT_SCENARIO_GOVERNANCE };
}

/**
 * 将不可信声明转换为冻结的本轮输入，只允许 intent 和仓库 ID。
 * @param raw 明确的 CLI/HTTP 声明；undefined 表示没有额外声明。
 * @returns 独立的冻结 DTO；仓库集合保留输入顺序，不扩大检索范围。
 * @throws 控制字符、空意图、重复或路径形式仓库、未知字段时抛错。
 */
export function parseScenarioDeclaration(raw: unknown): ScenarioTaskDeclaration {
  const value = raw === undefined ? {} : object(raw, "场景声明");
  if (Object.keys(value).some((key) => !["intent", "repositories"].includes(key))) throw new Error("场景声明仅支持intent和repositories，不接受事实、规则、来源或路径");
  const result: ScenarioTaskDeclaration = {};
  if (Object.hasOwn(value, "intent")) {
    if (typeof value.intent !== "string" || !value.intent.trim() || value.intent.length > 256 || /[\x00-\x1f\x7f]/.test(value.intent)) {
      throw new Error("scenario.intent必须为1～256字符且不含控制字符的明确意图");
    }
    result.intent = value.intent;
  }
  if (Object.hasOwn(value, "repositories")) {
    if (!Array.isArray(value.repositories) || value.repositories.length > 200 ||
      new Set(value.repositories).size !== value.repositories.length) throw new Error("scenario.repositories必须为最多200个不重复仓库ID");
    const repositories = value.repositories.map((id: unknown): string => {
      if (typeof id !== "string" || id.length > 128 || id.includes("/") || /[\x00-\x1f\x7f]/.test(id)) throw new Error("scenario.repositories只接受仓库ID，不能使用路径或控制字符");
      try { relativePath(id); } catch { throw new Error("scenario.repositories包含无效仓库ID"); }
      return id;
    });
    result.repositories = Object.freeze(repositories) as unknown as string[];
  }
  const declaration = Object.freeze(result);
  // 应用层规范化已经登记的对象时，来源不能丢失；JSON 输入无法创建此登记。
  if (typeof raw === "object" && raw !== null) {
    const origin = sources.get(raw as ScenarioTaskDeclaration);
    if (origin) sources.set(declaration, origin);
  }
  return declaration;
}

/**
 * 对声明语义求摘要，仓库作为集合排序但不改变原对象。
 * @param declaration 明确输入或 undefined。
 * @returns 不含正文的 SHA-256；省略仓库与明确空仓库分别绑定。
 * @throws 声明在调用前被改为非法结构时抛错。
 */
export function scenarioDeclarationHash(declaration?: ScenarioTaskDeclaration): string {
  const value = parseScenarioDeclaration(declaration);
  return createHash("sha256").update(JSON.stringify({ version: 1, intent: value.intent ?? null,
    repositories: value.repositories === undefined ? null : value.repositories.slice().sort() })).digest("hex");
}

/**
 * 有界读取操作者明确指定的 UTF-8 JSON 文件；同一文件描述符固定初始读取来源。
 * @param file 显式声明文件路径。
 * @returns 冻结声明 DTO；原始来源摘要可通过 scenarioDeclarationSource 读取。
 * @throws 非普通文件、超过16KB、非法 UTF-8/JSON 或声明无效时抛错；不回显正文。
 */
export function loadScenarioDeclaration(file: string): ScenarioTaskDeclaration {
  if (typeof file !== "string" || !file.trim() || /[\x00-\x1f\x7f]/.test(file)) throw new Error("--scenario-file需要明确文件路径");
  let fd: number;
  try { fd = fs.openSync(file, "r"); } catch { throw new Error("无法读取场景声明文件"); }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > SCENARIO_DECLARATION_MAX_BYTES) throw new Error("场景声明必须是最多16KB的普通文件");
    const buffer = Buffer.alloc(SCENARIO_DECLARATION_MAX_BYTES + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (count === 0) break;
      bytes += count;
    }
    if (bytes > SCENARIO_DECLARATION_MAX_BYTES) throw new Error("场景声明文件超过16KB限制");
    const content = buffer.subarray(0, bytes);
    let raw: unknown;
    try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(content)); }
    catch { throw new Error("场景声明不是有效UTF-8 JSON；不回显原文"); }
    const declaration = parseScenarioDeclaration(raw);
    sources.set(declaration, Object.freeze({ path: path.resolve(file), sourceHash: createHash("sha256").update(content).digest("hex") }));
    return declaration;
  } finally { fs.closeSync(fd); }
}

/** 只读取得本地文件来源，HTTP 声明没有可自报的来源字段。 */
export function scenarioDeclarationSource(declaration: ScenarioTaskDeclaration): Readonly<ScenarioDeclarationSource> | undefined {
  return sources.get(declaration);
}

/**
 * 发布前复核明确声明及可选文件来源；只解析数据，不执行内容。
 * @param declaration 本轮声明；CLI 文件加载对象的来源登记会经过规范化保留。
 * @returns 复核成功返回 void；HTTP 无文件来源时只执行格式校验。
 * @throws 文件丢失、字节变化或输入结构无效时拒绝旧任务结果。
 */
export function verifyScenarioDeclaration(declaration?: ScenarioTaskDeclaration): void {
  parseScenarioDeclaration(declaration);
  if (declaration === undefined) return;
  const origin = sources.get(declaration);
  if (!origin) return;
  const current = loadScenarioDeclaration(origin.path);
  if (sources.get(current)!.sourceHash !== origin.sourceHash || scenarioDeclarationHash(current) !== scenarioDeclarationHash(declaration)) {
    throw new Error("场景声明文件已变化，拒绝发布旧任务结果；请明确重新执行");
  }
}
