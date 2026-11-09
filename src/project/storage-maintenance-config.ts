/**
 * STORAGE-2 独立授权配置。
 * 默认关闭是刻意的：storage-inspect 可以只读运行，但 SQLite 写维护必须由操作者显式打开。
 */
import type { ProjectConfig } from "./types";
import type { StorageMaintenanceConfig } from "./storage-types";

export const STORAGE_MAINTENANCE_DEFAULTS: Readonly<StorageMaintenanceConfig> = Object.freeze({
  enabled: false,
  allowSqliteMaintenance: false,
  allowPurge: false,
  maxDatabaseBytes: 2048000000,
  minFreeBytes: 32000000,
  maxPlanBytes: 1000000,
});

/**
 * 严格解析维护配置。未知字段必须失败，避免把未来的 allowPurge 等权限误拼到当前版本。
 * @param raw 配置文件中的 storageMaintenance 值。
 * @returns 与输入对象隔离的规范化配置；未配置时返回 undefined。
 * @throws 配置不是对象、含未知字段或数字超界时抛错。
 */
export function parseStorageMaintenance(raw: unknown): StorageMaintenanceConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("storageMaintenance 必须是对象");
  const value = raw as Record<string, unknown>;
  const allowed = [...Object.keys(STORAGE_MAINTENANCE_DEFAULTS), "allowSqliteCompaction", "allowNamespaceRetirement"];
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("storageMaintenance 包含未知字段");
  for (const key of ["enabled", "allowSqliteMaintenance", "allowPurge", "allowSqliteCompaction", "allowNamespaceRetirement"] as const) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error(`storageMaintenance.${key} 必须为布尔值`);
  }
  const integer = (key: keyof StorageMaintenanceConfig, min: number, max: number): number => {
    const current = value[key] === undefined ? STORAGE_MAINTENANCE_DEFAULTS[key] : value[key];
    if (!Number.isSafeInteger(current) || (current as number) < min || (current as number) > max) {
      throw new Error(`storageMaintenance.${key} 必须是 ${min}～${max} 的整数`);
    }
    return current as number;
  };
  return {
    enabled: value.enabled === true,
    allowSqliteMaintenance: value.allowSqliteMaintenance === true,
    ...(value.allowSqliteCompaction === undefined ? {} : { allowSqliteCompaction: value.allowSqliteCompaction === true }),
    ...(value.allowNamespaceRetirement === undefined ? {} : { allowNamespaceRetirement: value.allowNamespaceRetirement === true }),
    allowPurge: value.allowPurge === true,
    maxDatabaseBytes: integer("maxDatabaseBytes", 1, 2048000000),
    minFreeBytes: integer("minFreeBytes", 0, 2048000000),
    maxPlanBytes: integer("maxPlanBytes", 4096, 16000000),
  };
}

/** 每个应用入口都重新取得配置，不能只信任调用者之前的布尔值。 */
export function storageMaintenanceSettings(cfg: ProjectConfig): StorageMaintenanceConfig {
  return parseStorageMaintenance(cfg.storageMaintenance) ?? { ...STORAGE_MAINTENANCE_DEFAULTS };
}
