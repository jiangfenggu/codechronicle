/**
 * 所有项目写入口共用的只读兼容门禁，刻意不依赖 paths.ts，避免文件工具与门禁循环依赖。
 * 未出现标记的旧目录保持既有行为；本模块不会自动创建标记、迁移账本或修改配置。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { StorageCompatibility, StorageCompatibilityMarker, StorageFormatSupport } from "./compatibility-types";

export const STORAGE_EPOCH = 3;
export const COMPATIBILITY_FILE = "storage-compatibility.json";
/** 恢复尚未完成时的写入隔离标记；它不是可按 PID 清理的进程锁。 */
export const RESTORE_IN_PROGRESS_FILE = ".restore-in-progress.json";
export const STORAGE_FORMATS: readonly StorageFormatSupport[] = Object.freeze([
  { family: "namespace-maintenance", authority: "operational", read: [1], write: [1] },
  { family: "sqlite-compaction", authority: "operational", read: [1], write: [1] },
  { family: "memory-upgrade", authority: "operational", read: [1], write: [1] },
  { family: "maintenance-generation", authority: "operational", read: [1], write: [1] },
  { family: "candidate-bundle", authority: "operational", read: [1, 2], write: [1, 2] },
  { family: "candidate-web-command", authority: "operational", read: [1], write: [1] },
  { family: "candidate-import", authority: "operational", read: [1], write: [1] },
  { family: "commit-trigger-generations", authority: "operational", read: [1], write: [1] },
  { family: "commit-trigger", authority: "operational", read: [1], write: [1] },
  { family: "knowledge-ledger", authority: "authoritative", read: [1, 2, 3], write: [1, 2, 3] },
  { family: "experience-ledger", authority: "authoritative", read: [1, 2, 3], write: [1, 2, 3] },
  { family: "event-ledger", authority: "authoritative", read: [1], write: [1] },
  { family: "project-identity", authority: "authoritative", read: [1], write: [1] },
  { family: "source-index", authority: "derived", read: [1], write: [1] },
  { family: "code-graph", authority: "derived", read: [1], write: [1] },
  { family: "semantic-graph", authority: "derived", read: [2], write: [2] },
  { family: "contract-graph", authority: "derived", read: [1,2,3], write: [1,2,3] },
  { family: "vector-sqlite", authority: "derived", read: [1, 2], write: [1, 2] },
  { family: "cache-manifest", authority: "operational", read: [1], write: [1] },
  { family: "cache-plan", authority: "operational", read: [1], write: [1] },
  { family: "cache-quarantine", authority: "operational", read: [1], write: [1] },
  { family: "cache-web-command", authority: "operational", read: [1], write: [1] },
  { family: "evolution-relation-intent", authority: "authoritative", read: [1], write: [1] },
  { family: "evolution-relation-conversion", authority: "operational", read: [1], write: [1] },
  { family: "relation-web-command", authority: "operational", read: [1], write: [1] },
  { family: "term-ledger", authority: "authoritative", read: [1], write: [1] },
  { family: "term-candidates", authority: "derived", read: [1], write: [1] },
  { family: "semantic-memory-review", authority: "authoritative", read: [1], write: [1] },
  { family: "semantic-memory-conversion", authority: "operational", read: [1], write: [1] },
  { family: "semantic-memory-analysis", authority: "operational", read: [1], write: [1] },
  { family: "term-web-command", authority: "operational", read: [1], write: [1] },
  { family: "evolution-review", authority: "authoritative", read: [1], write: [1] },
  { family: "evolution-conversion", authority: "operational", read: [1], write: [1] },
  { family: "evolution-web-command", authority: "operational", read: [1], write: [1] },
  { family: "memory-evolution", authority: "derived", read: [1], write: [1] },
  { family: "artifact-manifest", authority: "operational", read: [1], write: [1] },
  { family: "maintenance-proposal", authority: "authoritative", read: [1], write: [1] },
  // 旧任务记录没有 version 字段，以版本 0 显式描述，不能假装它已是新格式。
  { family: "service-job", authority: "operational", read: [0], write: [0] },
  // 任务外壳仍兼容版本 0；Web 受理和可选字段分别声明版本，旧目录不自动写兼容标记。
  { family: "service-submission", authority: "operational", read: [1, 2], write: [1, 2] },
  { family: "service-command", authority: "operational", read: [1,2], write: [1,2] },
  { family: "service-job-native", authority: "operational", read: [1], write: [1] },
  { family: "service-job-control", authority: "operational", read: [1], write: [1] },
  { family: "service-job-submission", authority: "operational", read: [1, 2], write: [1, 2] },
].map(item => Object.freeze({ ...item, read: Object.freeze(item.read), write: Object.freeze(item.write) })) as StorageFormatSupport[]);

/**
 * 在有限普通文件上检查根路径与全部祖先，不跟随符号链接或读取未计量的大文件。
 * @returns 缺失时 null；存在时为原始字节。调用不创建目录或锁。
 */
function readMarkerFile(root: string, relative: string, max: number): Buffer | null {
  const file = path.join(root, relative);
  let current = path.dirname(file);
  for (;;) {
    try { const stat = fs.lstatSync(current); if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe-ancestor"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
  let before: fs.Stats;
  try { before = fs.lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > max) throw new Error("invalid-marker-file");
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const same = (stat: fs.Stats) => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size &&
      stat.mtimeMs === before.mtimeMs && stat.ctimeMs === before.ctimeMs && stat.nlink === 1;
    if (!same(fs.fstatSync(fd))) throw new Error("marker-changed");
    const bytes = Buffer.alloc(before.size); let offset = 0;
    while (offset < bytes.length) { const size = fs.readSync(fd, bytes, offset, bytes.length - offset, null); if (!size) break; offset += size; }
    if (offset !== before.size || !same(fs.fstatSync(fd)) || !same(fs.lstatSync(file))) throw new Error("marker-changed");
    return bytes;
  } finally { fs.closeSync(fd); }
}

/** 标记自身也有版本；类型断言不能把未知格式变成当前许可。 */
export function parseStorageCompatibilityMarker(raw: unknown): StorageCompatibilityMarker {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid-compatibility-marker");
  const item = raw as Record<string, unknown>;
  if (Object.keys(item).sort().join(",") !== "formats,kind,minReaderEpoch,minWriterEpoch,projectId,schemaEpoch,version" ||
    item.version !== 1 || item.kind !== "project-storage-compatibility" || typeof item.projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(item.projectId) ||
    ![item.schemaEpoch, item.minReaderEpoch, item.minWriterEpoch].every(value => Number.isSafeInteger(value) && (value as number) >= 1 && (value as number) <= 1000000) ||
    (item.minReaderEpoch as number) > (item.minWriterEpoch as number) || (item.minWriterEpoch as number) > (item.schemaEpoch as number) ||
    !item.formats || typeof item.formats !== "object" || Array.isArray(item.formats) || Object.keys(item.formats).length > 64) throw new Error("invalid-compatibility-marker");
  for (const [name, version] of Object.entries(item.formats)) {
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(name) || !Number.isSafeInteger(version) || (version as number) < 0 || (version as number) > 1000000) throw new Error("invalid-format-requirement");
  }
  return item as unknown as StorageCompatibilityMarker;
}

/**
 * 只读解释兼容标记；未知、损坏及未来版本都作为结构化拒绝原因返回。
 * @param output 固定项目输出目录。
 * @param expectedProject 可选已配置身份；存在标记时还必须与真实 identity 文件相符。
 * @returns 标记的读写结论；这不是整个项目格式／基线已经校验的证明。
 */
export function inspectStorageCompatibility(output: string, expectedProject?: string): StorageCompatibility {
  const result: StorageCompatibility = { version: 1, supportedEpoch: STORAGE_EPOCH, marker: "absent", markerHash: null,
    projectId: null, readable: true, writable: true, reasons: [], matrix: STORAGE_FORMATS };
  try {
    const restoring = readMarkerFile(path.resolve(output), RESTORE_IN_PROGRESS_FILE, 4096);
    if (restoring) { result.writable = false; result.reasons.push("restore-incomplete-new-output-required"); }
    const bytes = readMarkerFile(path.resolve(output), COMPATIBILITY_FILE, 16000);
    if (!bytes) return result;
    result.marker = "present"; result.markerHash = createHash("sha256").update(bytes).digest("hex");
    const marker = parseStorageCompatibilityMarker(JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
    const identityBytes = readMarkerFile(path.resolve(output), "knowledge/project-identity.json", 4096);
    if (!identityBytes) throw new Error("compatibility-identity-missing");
    const identity = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(identityBytes)) as { version?: unknown; id?: unknown };
    if (identity.version !== 1 || identity.id !== marker.projectId || expectedProject !== undefined && expectedProject !== marker.projectId) throw new Error("compatibility-project-mismatch");
    result.projectId = marker.projectId;
    if (marker.minReaderEpoch > STORAGE_EPOCH) { result.readable = false; result.reasons.push("reader-upgrade-required"); }
    if (marker.schemaEpoch > STORAGE_EPOCH || marker.minWriterEpoch > STORAGE_EPOCH) { result.writable = false; result.reasons.push("writer-upgrade-required"); }
    for (const [family, version] of Object.entries(marker.formats)) {
      const support = STORAGE_FORMATS.find(item => item.family === family);
      if (!support || !support.read.includes(version)) { result.readable = false; result.reasons.push(`unsupported-reader-format:${family}`); }
      if (!support || !support.write.includes(version)) { result.writable = false; result.reasons.push(`unsupported-writer-format:${family}`); }
    }
    result.writable &&= result.readable;
    if (!readMarkerFile(path.resolve(output), COMPATIBILITY_FILE, 16000)?.equals(bytes) ||
      !readMarkerFile(path.resolve(output), "knowledge/project-identity.json", 4096)?.equals(identityBytes)) throw new Error("compatibility-changed");
    return result;
  } catch {
    return { ...result, marker: "invalid", readable: false, writable: false, reasons: ["compatibility-marker-invalid-or-identity-mismatch"] };
  }
}

/** 写前门禁，不创建锁。没有标记的旧目录不被静默升级；未来格式须切换正确程序或恢复备份。 */
export function assertWritableStorage(output: string, expectedProject?: string): void {
  if (!inspectStorageCompatibility(output, expectedProject).writable) {
    throw new Error("项目存储格式与当前写入器不兼容；请运行 doctor，使用兼容版本或在新目录恢复备份");
  }
}
