/**
 * SQLite 维护记录 Repository。计划核心保持不可变；审核替换整个带历史的记录。
 * 执行日志使用独占追加文件，每一步 fsync 后才继续，缺少最终日志表示结果未知。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { parseStorageOperation, parseStoragePlanRecord } from "./storage-maintenance-validation";
import type { StorageOperationJournal, StoragePlanRecord } from "./storage-maintenance-types";
import { listStorageMetadata, readStorageMetadata, type StorageMetadataObserver } from "./storage-metadata-read";

/** 用户 ID 在进入文件系统前先限制为固定随机 ID，防止路径注入。 */
export function storageId(id: string): string {
  if (typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id)) throw new Error("存储维护 ID 必须为32位小写十六进制");
  return id;
}
export const storagePlanPath = (id: string): string => `maintenance/storage-plans/${storageId(id)}.json`;
export const storageOperationRoot = (id: string): string => `maintenance/storage-operations/${storageId(id)}`;

/** 元数据也拒绝硬链接，不能通过替换共享文件来更新其他输出根。 */
export function readStorageRecord(root: string, relative: string, limit: number): unknown {
  const body = readCacheFile(root, relative, limit);
  if (fs.lstatSync(safeJoin(root, relative)).nlink !== 1) throw new Error("维护记录拒绝硬链接");
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown;
}

/**
 * 先独占写临时文件并 fsync，审核替换仅发生于项目锁内。失败保留临时文件供人工检查。
 * Windows 不支持普通目录 fsync；此处保证文件刷盘，不宣称断电下目录项具备跨平台事务语义。
 */
export function writeStorageRecord(root: string, relative: string, value: unknown, limit: number, replace = false): void {
  assertWritableStorage(root); assertCacheRoot(root);
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text) > limit) throw new Error("维护记录超过预算");
  let target = safeJoin(root, relative);
  if (replace) readStorageRecord(root, relative, limit);
  fs.mkdirSync(path.dirname(target), { recursive: true }); target = safeJoin(root, relative);
  const temporary = replace ? `${target}.${randomUUID()}.tmp` : target;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (replace) fs.renameSync(temporary, safeJoin(root, relative));
}

export function loadStoragePlan(root: string, id: string, limit: number): StoragePlanRecord {
  const record = parseStoragePlanRecord(readStorageRecord(root, storagePlanPath(id), limit));
  if (record.plan.id !== id) throw new Error("维护计划文件名与 ID 不符");
  return record;
}

/** 追加一条带前序摘要的日志；重试不覆盖原序号。 */
export function appendStorageJournal(root: string, body: Omit<StorageOperationJournal, "journalHash">, limit: number): StorageOperationJournal {
  // 对象展开可能携带旧 journalHash，显式删去后再摘要，避免把旧摘要纳入新摘要。
  const value = { ...body } as Record<string, unknown>; delete value.journalHash;
  const journal = parseStorageOperation({ ...value, journalHash: hash(JSON.stringify(value)) });
  writeStorageRecord(root, `${storageOperationRoot(journal.operationId)}/${String(journal.revision).padStart(6, "0")}.json`, journal, limit);
  return journal;
}

/** 只读核对整个日志链及原批准材料；中间缺失、额外文件或回执内容矛盾都拒绝。 */
export function loadStorageOperation(root: string, id: string, limit: number, observer?: StorageMetadataObserver) {
  const relative = storageOperationRoot(id), entries = listStorageMetadata(root, relative, 4, observer);
  if (entries === null) return null;
  if (entries.some(entry => entry.kind !== "file")) throw new Error("维护操作含未知目录");
  const names = entries.map(entry => entry.name);
  const read = (name: string) => readStorageMetadata(root, `${relative}/${name}`, limit, undefined, observer).value;
  names.sort();
  if (!names.includes("prepared.json") || names.some(name => !/^(prepared|00000[1-3])\.json$/.test(name))) throw new Error("维护操作材料不完整或含未知文件");
  const record = parseStoragePlanRecord(read("prepared.json"));
  if (record.plan.id !== id || record.reviews.at(-1)?.decision !== "approved") throw new Error("维护准备材料与批准不符");
  const journals = names.filter(name => name !== "prepared.json").map((name, i) => {
    const row = parseStorageOperation(read(name));
    if (row.revision !== i + 1 || row.operationId !== id || row.projectId !== record.plan.projectId || row.planHash !== record.planHash ||
      row.approvalHash !== record.reviews.at(-1)!.approvalHash || JSON.stringify(row.before) !== JSON.stringify(record.plan.database)) throw new Error("维护日志与计划不符");
    return row;
  });
  for (let i = 0; i < journals.length; i++) {
    if (journals[i]!.previousHash !== (journals[i-1]?.journalHash ?? null) || i > 0 && journals[i-1]!.status !== "prepared") throw new Error("维护日志链断开或终态后追加");
  }
  return { record, journals, latest: journals.at(-1) ?? null };
}
