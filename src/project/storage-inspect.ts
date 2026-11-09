/**
 * 只读存储应用服务：枚举/摘要 → 固定生产者 → 引用闭包 → 再枚举复核 → 报告。
 * 类比 Java 的查询服务，本函数没有事务提交，也不会创建 .project.lock 或写报告文件。
 */
import { hash, validateOutput } from "./paths";
import { projectIdentity } from "./identity";
import { assertCacheRoot } from "./cache-storage";
import { parseStorageInspection, STORAGE_INSPECTION_DEFAULTS } from "./storage-config";
import { inventoryStorage, StorageReadBudget } from "./storage-inventory";
import { inspectArtifactReferences } from "./artifact-references";
import type { ProjectConfig } from "./types";
import type { StorageCategory, StorageReport } from "./storage-types";

/**
 * 检查容量、归属、引用与扫描稳定性；即使部分读取失败也保留已经观测到的事实。
 * @param cfg 固定项目配置，输出必须与源码分离。
 * @param hooks 内部故障注入，仅用于测试扫描中变更，不从 CLI/JSON 接受可执行代码。
 * @returns 完整、部分或不稳定报告；execution 始终为 inspection-only。
 * @throws 根路径/身份不合法时拒绝，普通文件及预算问题进入 blockers。
 */
export function inspectProjectStorage(cfg: ProjectConfig, hooks: { beforeVerify?: () => void } = {}): StorageReport {
  validateOutput(cfg.root, cfg.output); assertCacheRoot(cfg.output);
  const projectId = projectIdentity(cfg), generatedAt = new Date().toISOString();
  const config = parseStorageInspection(cfg.storageInspection) ?? { ...STORAGE_INSPECTION_DEFAULTS };
  const budget = new StorageReadBudget(config);
  const snapshot = inventoryStorage(cfg.output, budget, true);
  const protection = inspectArtifactReferences(cfg.output, projectId, snapshot.files, budget);
  const blockers = [...snapshot.blockers, ...protection.blockers];
  const physical = new Map<string, { count: number; links: number; bytes: number; allocated: number | null }>();
  const categories = new Map<StorageCategory, { category: StorageCategory; files: number; logicalBytes: number }>();
  let logicalBytes = 0, physicalComplete = snapshot.enumerationComplete;
  for (const file of snapshot.files) {
    if (file.kind !== "file" || file.bytes === null) continue;
    logicalBytes += file.bytes;
    if (!Number.isSafeInteger(logicalBytes)) throw new Error("存储逻辑容量超过可精确表示的整数范围");
    const category = categories.get(file.category) ?? { category: file.category, files: 0, logicalBytes: 0 };
    category.files++; category.logicalBytes += file.bytes; categories.set(file.category, category);
    if (file.physicalId === null) { physicalComplete = false; continue; }
    const entry = physical.get(file.physicalId) ?? { count: 0, links: file.links ?? 0, bytes: file.bytes, allocated: file.allocatedBytes };
    entry.count++; physical.set(file.physicalId, entry);
    if (entry.bytes !== file.bytes || entry.links !== file.links) {
      blockers.push(`hardlink-identity-changed:${file.path}`); physicalComplete = false;
    }
    if ((file.links ?? 1) > 1) { file.protected = true; file.reasons.push("hardlink-protected"); }
  }
  for (const [id, entry] of physical) {
    if (entry.count !== entry.links) {
      blockers.push(`hardlink-outside-inventory:${id}`);
      for (const file of snapshot.files.filter(file => file.physicalId === id)) { file.protected = true; file.reasons.push("external-hardlink-possible"); }
    }
  }
  let unstable = false;
  try {
    hooks.beforeVerify?.();
    const current = inventoryStorage(cfg.output, budget, false);
    const ordered = (items: Map<string, string>) => JSON.stringify([...items].sort(([a], [b]) => a.localeCompare(b)));
    if (!current.enumerationComplete) blockers.push("verification-incomplete");
    const changedKnownEntry = [...current.metadata].some(([name, value]) => snapshot.metadata.has(name) && snapshot.metadata.get(name) !== value);
    if (changedKnownEntry || current.enumerationComplete && snapshot.enumerationComplete && ordered(current.metadata) !== ordered(snapshot.metadata) ||
      projectIdentity(cfg) !== projectId) {
      unstable = true; blockers.push("storage-changed-during-inspection");
    }
  } catch { unstable = true; blockers.push("storage-verification-failed"); }
  const complete = snapshot.enumerationComplete && snapshot.contentComplete && protection.closure.complete && !blockers.length;
  const unique = [...new Set(blockers)].sort();
  const files = snapshot.files.map(file => ({ ...file, reasons: [...new Set(file.reasons)] }));
  const uniqueFileBytes = physicalComplete ? [...physical.values()].reduce((sum, file) => sum + file.bytes, 0) : null;
  const allocatedBytes = physicalComplete && [...physical.values()].every(file => file.allocated !== null)
    ? [...physical.values()].reduce((sum, file) => sum + file.allocated!, 0) : null;
  if ([uniqueFileBytes, allocatedBytes].some(value => value !== null && !Number.isSafeInteger(value))) throw new Error("存储物理容量超过精确整数范围");
  const body = { projectId, config, files, metadata: [...snapshot.metadata].sort(([a], [b]) => a.localeCompare(b)),
    references: protection.references, blockers: unique };
  return { version: 1, kind: "storage-inspection", projectId, generatedAt, status: unstable ? "unstable" : complete ? "complete" : "partial",
    enumerationComplete: snapshot.enumerationComplete, contentComplete: snapshot.contentComplete,
    entries: files.length, readBytes: budget.readBytes, elapsedMs: performance.now() - budget.started,
    logicalBytes, uniqueFileBytes, allocatedBytes,
    categories: [...categories.values()].sort((a, b) => a.category.localeCompare(b.category)), files,
    references: protection.references, closure: { ...protection.closure, complete }, blockers: unique,
    execution: "inspection-only", snapshotHash: hash(JSON.stringify(body)) };
}
