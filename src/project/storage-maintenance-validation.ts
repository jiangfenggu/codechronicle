/**
 * STORAGE-2 计划、审核和回执的严格读取器。
 * 文件来自用户可写的 output，不能因为接口已经声明了 TypeScript 类型就直接转换；
 * 这里的检查相当于 Java 中手写的 DTO 反序列化器，负责拒绝未知字段、未来版本和摘要不一致。
 */
import type { StorageOperationJournal, StoragePlan, StoragePlanRecord, VectorDatabaseSnapshot } from "./storage-maintenance-types";
import { hash } from "./paths";
import * as path from "node:path";

const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const id = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const date = (value: unknown): value is string => typeof value === "string" &&
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const object = (value: unknown, keys: readonly string[]): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) {
    throw new Error("存储维护记录字段不完整或包含未知字段");
  }
  return value as Record<string, unknown>;
};
const project = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);

function parseSidecar(value: unknown, sharedMemory = false): VectorDatabaseSnapshot["wal"] {
  const row = object(value, ["exists", "bytes", "sha256"]);
  if (typeof row.exists !== "boolean" || !Number.isSafeInteger(row.bytes) || (row.bytes as number) < 0 ||
    row.sha256 !== null && !digest(row.sha256)) throw new Error("SQLite sidecar 摘要无效");
  if (row.exists ? sharedMemory ? row.sha256 !== null : !digest(row.sha256) : row.bytes !== 0 || row.sha256 !== null) throw new Error("SQLite sidecar 状态矛盾");
  return row as unknown as VectorDatabaseSnapshot["wal"];
}

/**
 * 校验主库/WAL/SHM、namespace 汇总和内容摘要。SHM 明确没有内容摘要，不伪装成零字节。
 * @param value 来自助手或落盘 JSON 的未受信任值。
 * @returns 严格满足当前 v1 协议的快照。
 * @throws 未知字段、矛盾 sidecar、重复维度、行数汇总不符时拒绝。
 */
export function parseVectorSnapshot(value: unknown): VectorDatabaseSnapshot {
  const v2 = !!value && typeof value === "object" && (value as Record<string,unknown>).userVersion === 2;
  const row = object(value, ["path", "bytes", "sha256", "device", "inode", "mtimeNs", "nlink", "userVersion", "schemaHash", "wal", "shm", "rows", "namespaces", "integrity", "contentHash", ...(v2?["metadataHash"]:[])]);
  if (v2 && !digest(row.metadataHash)) throw new Error("v2 namespace 摘要缺失");
  if (row.path !== "rag/vectors.sqlite" || !Number.isSafeInteger(row.bytes) || (row.bytes as number) < 1 || !digest(row.sha256) ||
    ![row.device, row.inode, row.mtimeNs].every(item => typeof item === "string" && /^\d{1,32}$/.test(item)) || !digest(row.contentHash) ||
    !Number.isSafeInteger(row.nlink) || row.nlink !== 1 || ![1,2].includes(row.userVersion as number) || !digest(row.schemaHash) ||
    !Number.isSafeInteger(row.rows) || (row.rows as number) < 0 || row.integrity !== "ok") throw new Error("SQLite 快照无效");
  parseSidecar(row.wal); parseSidecar(row.shm, true);
  if (!Array.isArray(row.namespaces) || row.namespaces.length > 10000) throw new Error("SQLite namespace 清单无效");
  const names = new Set<string>(); let count = 0;
  for (const raw of row.namespaces) {
    const item = object(raw, ["namespace", "rows", "dimensions"]);
    if (typeof item.namespace !== "string" || !item.namespace || item.namespace.length > 512 || names.has(item.namespace) ||
      !Number.isSafeInteger(item.rows) || (item.rows as number) < 1 || !Array.isArray(item.dimensions) || !item.dimensions.length || item.dimensions.length > 32 ||
      item.dimensions.some(value => !Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 8192)) throw new Error("SQLite namespace 项无效");
    if (new Set(item.dimensions).size !== item.dimensions.length || JSON.stringify(item.dimensions) !== JSON.stringify([...item.dimensions].sort((a,b) => a-b))) throw new Error("SQLite 维度集合不规范");
    names.add(item.namespace); count += item.rows as number;
  }
  if (count !== row.rows || count > 1000000) throw new Error("SQLite 行数与 namespace 汇总不符");
  return row as unknown as VectorDatabaseSnapshot;
}

/** 校验 STORAGE-2 计划及其 snapshotHash，返回原对象的安全类型视图。 */
export function parseStoragePlan(raw: unknown): StoragePlan {
  const value = object(raw, ["version", "kind", "id", "operationKind", "projectId", "createdAt", "schemaEpoch", "snapshotHash", "database", "steps", "preconditions", "limitations", "protocolHash", "configHash", "identityHash", "backup"]);
  if (value.version !== 1 || value.kind !== "storage-plan" || !id(value.id) || value.operationKind !== "sqlite-maintain" ||
    !project(value.projectId) || !date(value.createdAt) || value.schemaEpoch !== 1 || ![value.snapshotHash, value.protocolHash, value.configHash, value.identityHash].every(digest) ||
    JSON.stringify(value.steps) !== JSON.stringify(["checkpoint-wal-truncate"]) ||
    JSON.stringify(value.preconditions) !== JSON.stringify(["service-stopped", "project-lock", "database-current", "sqlite-checkpoint-not-busy"]) ||
    JSON.stringify(value.limitations) !== JSON.stringify(["does-not-migrate-schema", "does-not-delete-vectors", "does-not-open-source"])) throw new Error("SQLite 维护计划身份或边界无效");
  const backup = object(value.backup, ["directory", "manifestHash"]);
  if (typeof backup.directory !== "string" || backup.directory.length > 32000 || /[\x00-\x1f]/.test(backup.directory) ||
    !(path.win32.isAbsolute(backup.directory) || path.posix.isAbsolute(backup.directory)) || !digest(backup.manifestHash)) throw new Error("SQLite 维护备份绑定无效");
  const database = parseVectorSnapshot(value.database);
  if (value.snapshotHash !== hash(JSON.stringify(database))) throw new Error("SQLite 维护计划快照摘要不符");
  return value as unknown as StoragePlan;
}

/** 审核摘要绑定计划和完整历史，批准记录不能由客户端自报。 */
export function storageApprovalHash(record: StoragePlanRecord, review: Omit<StoragePlanRecord["reviews"][number], "approvalHash">): string {
  return hash(JSON.stringify([record.planHash, record.reviews, review]));
}

/**
 * 逐条重算审核摘要。Java 对照：反序列化后运行全部业务不变量，不依靠字段注解。
 * @param raw 完整计划记录，不能仅提供末次 approved 字段。
 * @returns 已核对完整审核历史的新记录视图。
 * @throws 计划摘要、决定、理由或任一历史摘要不符时拒绝。
 */
export function parseStoragePlanRecord(raw: unknown): StoragePlanRecord {
  const value = object(raw, ["version", "plan", "planHash", "reviews"]);
  if (value.version !== 1 || !digest(value.planHash) || !Array.isArray(value.reviews) || value.reviews.length > 100) throw new Error("SQLite 维护计划记录无效");
  const plan = parseStoragePlan(value.plan);
  if (value.planHash !== hash(JSON.stringify(plan))) throw new Error("SQLite 维护计划摘要不符");
  const record: StoragePlanRecord = { version: 1, plan, planHash: value.planHash, reviews: [] };
  for (const rawReview of value.reviews) {
    const review = object(rawReview, ["decision", "note", "reviewedAt", "approvalHash"]);
    if (!["approved", "rejected"].includes(String(review.decision)) || typeof review.note !== "string" || !review.note.trim() ||
      review.note.length > 2000 || !date(review.reviewedAt) || !digest(review.approvalHash)) throw new Error("SQLite 维护审核无效");
    const { approvalHash, ...body } = review;
    if (approvalHash !== storageApprovalHash(record, body as Omit<StoragePlanRecord["reviews"][number], "approvalHash">)) throw new Error("SQLite 维护审核链摘要不符");
    record.reviews.push(review as unknown as StoragePlanRecord["reviews"][number]);
  }
  return record;
}

/** 校验操作日志；状态未知时只允许 status=interrupted/failed，不能伪造 complete。 */
export function parseStorageOperation(raw: unknown): StorageOperationJournal {
  const value = object(raw, ["version", "kind", "operationId", "planId", "planHash", "projectId", "operationKind", "status", "phase", "revision", "updatedAt", "before", "after", "checkpoint", "error", "approvalHash", "previousHash", "journalHash"]);
  if (value.version !== 1 || value.kind !== "storage-operation" || !id(value.operationId) || value.operationId !== value.planId || !id(value.planId) ||
    !digest(value.planHash) || !digest(value.approvalHash) || !digest(value.journalHash) || value.previousHash !== null && !digest(value.previousHash) || !project(value.projectId) || value.operationKind !== "sqlite-maintain" ||
    !["prepared", "complete", "failed", "interrupted"].includes(String(value.status)) ||
    !["prepared", "checkpointing", "verified", "failed", "interrupted"].includes(String(value.phase)) ||
    !Number.isSafeInteger(value.revision) || (value.revision as number) < 1 || (value.revision as number) > 3 || !date(value.updatedAt) ||
    value.error !== null && typeof value.error !== "string" || value.after !== null && value.after === undefined) throw new Error("SQLite 维护日志身份无效");
  const before = parseVectorSnapshot(value.before), after = value.after === null ? null : parseVectorSnapshot(value.after);
  if (value.checkpoint !== null) {
    const checkpoint = object(value.checkpoint, ["busy", "logFrames", "checkpointedFrames"]);
    if (![0,1].includes(checkpoint.busy as number) || ![checkpoint.logFrames, checkpoint.checkpointedFrames].every(item => Number.isSafeInteger(item) && (item as number) >= -1)) throw new Error("SQLite checkpoint 回执无效");
  }
  const { journalHash, ...body } = value;
  if (journalHash !== hash(JSON.stringify(body)) || (value.revision === 1) !== (value.previousHash === null)) throw new Error("SQLite 日志摘要或顺序无效");
  if (value.status === "complete") {
    const checkpoint = value.checkpoint as StorageOperationJournal["checkpoint"];
    if (value.phase !== "verified" || value.revision !== 3 || !after || !checkpoint || checkpoint.busy !== 0 || checkpoint.logFrames !== 0 ||
      checkpoint.checkpointedFrames !== 0 || value.error !== null || before.contentHash !== after.contentHash || before.schemaHash !== after.schemaHash ||
      before.rows !== after.rows || before.userVersion !== after.userVersion || before.metadataHash !== after.metadataHash || after.wal.bytes !== 0) throw new Error("SQLite 日志不能证明维护完成");
  } else if (value.error === "sqlite-checkpoint-busy") {
    if (value.status !== "failed" || value.phase !== "failed" || value.revision !== 3 || after !== null ||
      (value.checkpoint as StorageOperationJournal["checkpoint"])?.busy !== 1) throw new Error("SQLite busy 日志不一致");
  } else if (after !== null || value.checkpoint !== null || (value.status === "prepared" ?
    value.error !== null || value.phase !== (value.revision === 1 ? "prepared" : "checkpointing") || (value.revision as number) > 2 :
    value.phase !== value.status || !["sqlite-maintenance-failed", "cancelled-or-timeout"].includes(String(value.error)))) throw new Error("SQLite 日志状态不一致");
  return { ...value, before, after } as unknown as StorageOperationJournal;
}
