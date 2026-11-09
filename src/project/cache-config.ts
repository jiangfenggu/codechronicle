/** E 缓存治理配置；Java 对照：独立 DTO 绑定器，与 K/X 审核和 embedding 开关分别授权。 */
import type { CacheMaintenanceConfig } from "./cache-types";
import type { ProjectConfig } from "./types";
export const CACHE_DEFAULTS: Readonly<CacheMaintenanceConfig> = Object.freeze({
  enabled: false, allowQuarantine: false, maxFiles: 10000, maxScanBytes: 64000000, maxReferences: 20000, maxPlanFiles: 1000,
});

/**
 * 严格解析独立配置，缺省不增加旧项目字段。
 * @param raw 未校验的 cacheMaintenance 配置。
 * @returns 规范化预算，或未配置的 undefined。
 * @throws 未知字段、非布尔开关或超出有界预算时拒绝。
 */
export function parseCacheMaintenance(raw: unknown): CacheMaintenanceConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("cacheMaintenance必须是对象");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !Object.hasOwn(CACHE_DEFAULTS, key)) ||
    value.enabled !== undefined && typeof value.enabled !== "boolean" ||
    value.allowQuarantine !== undefined && typeof value.allowQuarantine !== "boolean") throw new Error("cacheMaintenance包含未知字段或非法开关");
  const integer = (key: string, min: number, max: number, fallback: number): number => {
    const number = value[key] ?? fallback;
    if (value[key] === null || !Number.isSafeInteger(number) || (number as number) < min || (number as number) > max) {
      throw new Error(`cacheMaintenance.${key}预算无效`);
    }
    return number as number;
  };
  return { enabled: value.enabled === true, allowQuarantine: value.allowQuarantine === true,
    maxFiles: integer("maxFiles", 1, 100000, CACHE_DEFAULTS.maxFiles),
    maxScanBytes: integer("maxScanBytes", 1024, 512000000, CACHE_DEFAULTS.maxScanBytes),
    maxReferences: integer("maxReferences", 1, 100000, CACHE_DEFAULTS.maxReferences),
    maxPlanFiles: integer("maxPlanFiles", 1, 1000, CACHE_DEFAULTS.maxPlanFiles) };
}

/**
 * 每个入口重新校验活配置；Java 对照：不能只信任调用方曾做过 DTO 绑定。
 * @param cfg 真实项目配置对象。
 * @returns 当前独立开关与有限扫描预算，缺省关闭。
 * @throws 活配置被改成非法格式时拒绝。
 */
export function cacheSettings(cfg: ProjectConfig): CacheMaintenanceConfig {
  return parseCacheMaintenance(cfg.cacheMaintenance) ?? { ...CACHE_DEFAULTS };
}
