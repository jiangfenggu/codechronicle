/** 容量盘点配置绑定；Java 对照：只接受有界数字的配置 DTO，不在解析配置时扫描目录。 */
import type { StorageInspectionConfig } from "./storage-types";

export const STORAGE_INSPECTION_DEFAULTS: Readonly<StorageInspectionConfig> = Object.freeze({
  maxEntries: 100000,
  maxReadBytes: 512000000,
  maxReferences: 100000,
  timeoutMs: 30000,
});

/**
 * 将原始 JSON 转为只读盘点预算。
 * @param raw 未提供时保持旧配置没有此字段。
 * @returns 新的预算对象，不保留用户传入的对象引用。
 * @throws 字段误拼、null、非整数或预算越界时拒绝。
 */
export function parseStorageInspection(raw: unknown): StorageInspectionConfig | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("storageInspection 需要配置对象");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !Object.hasOwn(STORAGE_INSPECTION_DEFAULTS, key))) throw new Error("storageInspection 包含未知字段");
  const number = (key: keyof StorageInspectionConfig, min: number, max: number) => {
    const item = value[key] === undefined ? STORAGE_INSPECTION_DEFAULTS[key] : value[key];
    if (!Number.isSafeInteger(item) || (item as number) < min || (item as number) > max) throw new Error(`storageInspection.${key} 预算无效`);
    return item as number;
  };
  return { maxEntries: number("maxEntries", 1, 100000), maxReadBytes: number("maxReadBytes", 1024, 2048000000),
    maxReferences: number("maxReferences", 1, 100000), timeoutMs: number("timeoutMs", 1, 300000) };
}
