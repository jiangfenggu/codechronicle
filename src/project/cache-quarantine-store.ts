/** E3 隔离记录 Repository；Java 对照：严格持久化边界，不从旧日志猜测物理状态。 */
import { assertWritableStorage } from "./storage-compatibility";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { hash, safeJoin } from "./paths";
import { projectIdentity } from "./identity";
import { cacheSettings } from "./cache-config";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { digest, parseCachePlanRecord } from "./cache-plan-record";
import { parseCacheManifest, validManagedVector, VECTOR_CACHE_PATH } from "./cache-manifest-store";
import type { CachePlanRecord } from "./cache-types";
import type { CacheRebuildProof } from "./cache-producer-proof";
import type { ProjectConfig } from "./types";

export interface CachePrepared {
  version: 1; operationId: string; projectId: string; createdAt: string; record: CachePlanRecord;
  approvalHash: string; items: { manifestText: string; proof: CacheRebuildProof }[]; bindingHash: string;
}
export type CacheItemState = "planned" | "moved" | "restored" | "conflict";
export interface CacheJournal {
  version: 1; operationId: string; bindingHash: string; revision: number; phase: "quarantine" | "restore";
  status: "complete" | "partial" | "conflict"; updatedAt: string;
  items: { sourceRelative: string; state: CacheItemState; reason: string }[]; journalHash: string;
}
export const MAX_PREPARED_BYTES = 16000000;
const exact = (raw: unknown, keys: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length ||
    Object.keys(raw).some(key => !keys.includes(key))) throw new Error("缓存隔离记录字段无效");
  return raw as Record<string, unknown>;
};
const date = (value: unknown) => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));

/**
 * 校验操作 ID 并构造固定存储路径。
 * @param id 32 位小写十六进制操作 ID。
 * @returns 固定隔离目录相对路径；Java 对照：受限路径值对象。
 * @throws 非法值抛错，不能指定任意文件。
 */
export function quarantineRoot(id: string): string {
  if (!digest(id, 32)) throw new Error("缓存operationId需要32位小写十六进制");
  return `maintenance/quarantine/${id}`;
}

/**
 * 校验不可重绑的完整批准计划、原 manifest 字节和条件式生产证明。
 * @param raw 有界 JSON 值。
 * @returns 全部内容摘要一致的准备材料。
 * @throws 未知字段、路径、审核链、生产证明或摘要不符时拒绝。
 */
export function parseCachePrepared(raw: unknown): CachePrepared {
  const o = exact(raw, ["version", "operationId", "projectId", "createdAt", "record", "approvalHash", "items", "bindingHash"]);
  const record = parseCachePlanRecord(o.record);
  const { bindingHash, ...body } = o;
  if (o.version !== 1 || o.operationId !== record.plan.id || o.projectId !== record.plan.projectId || !date(o.createdAt) ||
    record.reviews.at(-1)?.decision !== "approved" || o.approvalHash !== record.reviews.at(-1)?.approvalHash ||
    !Array.isArray(o.items) || o.items.length !== record.plan.items.length || bindingHash !== hash(JSON.stringify(body))) throw new Error("缓存准备材料绑定或批准无效");
  o.items.forEach((rawItem, i) => {
    const item = exact(rawItem, ["manifestText", "proof"]), planned = record.plan.items[i]!;
    if (typeof item.manifestText !== "string" || Buffer.byteLength(item.manifestText) > 1000000 || hash(item.manifestText) !== planned.manifestHash) throw new Error("缓存准备材料原清单摘要不符");
    const manifest = parseCacheManifest(JSON.parse(item.manifestText)), file = manifest.files[0]!;
    const proof = exact(item.proof, ["version", "producerVersion", "configHash", "vectorNamespace", "key", "dimensions", "mode", "toolAvailability"]);
    if (manifest.projectId !== o.projectId || planned.manifestPath !== `rag/cache-manifests/${manifest.namespace}.json` ||
      file.path !== planned.sourceRelative || file.hash !== planned.sourceHash || file.bytes !== planned.bytes ||
      proof.version !== 1 || proof.producerVersion !== manifest.producerVersion || proof.configHash !== manifest.configHash ||
      proof.vectorNamespace !== VECTOR_CACHE_PATH.exec(file.path)?.[1] || proof.key !== file.key || proof.dimensions !== file.dimensions ||
      proof.mode !== "on-input-replay" || proof.toolAvailability !== "not-probed") throw new Error("缓存准备材料清单或生产证明不符");
  });
  return o as unknown as CachePrepared;
}

/**
 * 校验有摘要的逐文件日志，状态只能描述已绑定清单。
 * @param raw 有界 JSON 值。
 * @param prepared 已严格校验的完整准备材料。
 * @returns 有效日志；不能代替源／目标实际检查。
 * @throws 摘要、阶段、修订或清单不符时拒绝，不覆盖坏日志。
 */
export function parseCacheJournal(raw: unknown, prepared: CachePrepared): CacheJournal {
  const o = exact(raw, ["version", "operationId", "bindingHash", "revision", "phase", "status", "updatedAt", "items", "journalHash"]);
  const { journalHash, ...body } = o;
  if (o.version !== 1 || o.operationId !== prepared.operationId || o.bindingHash !== prepared.bindingHash ||
    !Number.isSafeInteger(o.revision) || (o.revision as number) < 1 || (o.revision as number) > 1000000 ||
    !["quarantine", "restore"].includes(o.phase as string) || !date(o.updatedAt) || !Array.isArray(o.items) ||
    o.items.length !== prepared.record.plan.items.length || journalHash !== hash(JSON.stringify(body))) throw new Error("缓存隔离日志绑定或摘要无效");
  o.items.forEach((rawItem, i) => {
    const item = exact(rawItem, ["sourceRelative", "state", "reason"]);
    if (item.sourceRelative !== prepared.record.plan.items[i]!.sourceRelative ||
      !["planned", "moved", "restored", "conflict"].includes(item.state as string) ||
      o.phase === "quarantine" && item.state === "restored" || typeof item.reason !== "string" || item.reason.length > 2000) throw new Error("缓存逐项日志无效");
  });
  const items = o.items as CacheJournal["items"];
  const status = items.some(item => item.state === "conflict") ? "conflict" :
    items.every(item => item.state === (o.phase === "quarantine" ? "moved" : "restored")) ? "complete" : "partial";
  if (o.status !== status) throw new Error("缓存日志汇总状态不符");
  return o as unknown as CacheJournal;
}

/**
 * 从日志正文重算摘要并校验。
 * @param body 不带 journalHash 的完整日志正文。
 * @param prepared 已受检的原准备材料。
 * @returns 带摘要且全部字段有效的日志；Java 对照：受限构造器。
 * @throws 阶段、状态或清单不一致时拒绝。
 */
export function sealCacheJournal(body: Omit<CacheJournal, "journalHash">, prepared: CachePrepared): CacheJournal {
  return parseCacheJournal({ ...body, journalHash: hash(JSON.stringify(body)) }, prepared);
}

/**
 * 持久保存准备或日志，准备文件独占创建，日志采用 fsync 后的同目录原子替换。
 * @param cfg 已核对输出边界的项目。
 * @param value 已严格校验的准备或日志。
 * @returns 无返回值；第一份日志失败时调用方不得移动文件。
 * @throws 类型、容量、链接或 I/O 错误时拒绝；不自动覆盖准备材料。
 * @remarks 保证本地进程中断后的完整记录；断电持久性仍取决于文件系统。
 */
export function saveQuarantineRecord(cfg: ProjectConfig, value: CachePrepared | CacheJournal): void {
  assertWritableStorage(cfg.output, cfg.projectId);
  assertCacheRoot(cfg.output);
  const prepared = "record" in value;
  if (prepared) parseCachePrepared(value);
  else {
    const rawPrepared = readCacheFile(cfg.output, `${quarantineRoot(value.operationId)}/prepared.json`, MAX_PREPARED_BYTES).bytes;
    parseCacheJournal(value, parseCachePrepared(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(rawPrepared))));
  }
  const relative = `${quarantineRoot(value.operationId)}/${prepared ? "prepared" : "journal"}.json`;
  const text = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(text) > (prepared ? MAX_PREPARED_BYTES : 1000000)) throw new Error("缓存隔离记录容量超限");
  const file = safeJoin(cfg.output, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true }); safeJoin(cfg.output, relative);
  if (fs.existsSync(file) && (prepared || !fs.lstatSync(file).isFile())) throw new Error("缓存隔离记录已存在或类型无效");
  const temp = `${file}.${randomUUID()}.tmp`, fd = fs.openSync(temp, "wx", 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  try {
    safeJoin(cfg.output, relative);
    if (prepared) { fs.linkSync(temp, file); fs.unlinkSync(temp); }
    else fs.renameSync(temp, file);
  } finally { if (fs.existsSync(temp)) fs.unlinkSync(temp); }
}

/**
 * 只读载入并枚举所有隔离存储；未知文件、空目录绕过或预算不足全部拒绝。
 * @param cfg 项目位置和有限扫描预算。
 * @returns 准备材料、可选日志、所有实际路径及已读字节；不修复缺失日志。
 * @throws 断链、损坏、错误身份或非法目录时拒绝。
 */
export function loadQuarantineRecords(cfg: ProjectConfig): { operations: { prepared: CachePrepared; journal?: CacheJournal }[]; paths: string[]; scannedBytes: number; enumeratedCount: number } {
  assertCacheRoot(cfg.output);
  const settings = cacheSettings(cfg), root = safeJoin(cfg.output, "maintenance/quarantine"), paths: string[] = [];
  if (!fs.existsSync(root)) return { operations: [], paths, scannedBytes: 0, enumeratedCount: 0 };
  if (!fs.lstatSync(root).isDirectory()) throw new Error("缓存隔离根不是目录");
  let count = 0, scannedBytes = 0;
  const read = (relative: string, max: number) => {
    const bytes = readCacheFile(cfg.output, relative, Math.min(max, settings.maxScanBytes - scannedBytes)).bytes;
    scannedBytes += bytes.length;
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  };
  const operations: { prepared: CachePrepared; journal?: CacheJournal }[] = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (++count > settings.maxFiles || !entry.isDirectory() || entry.isSymbolicLink()) throw new Error("缓存隔离存储未知文件、链接或枚举超限");
    const rel = quarantineRoot(entry.name), prepared = parseCachePrepared(read(`${rel}/prepared.json`, MAX_PREPARED_BYTES));
    if (prepared.operationId !== entry.name || prepared.projectId !== projectIdentity(cfg)) throw new Error("缓存隔离准备身份不符");
    let journal: CacheJournal | undefined;
    try { journal = parseCacheJournal(read(`${rel}/journal.json`, 1000000), prepared); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const allowed = new Set([`${rel}/prepared.json`, `${rel}/journal.json`, ...prepared.record.plan.items.map(item => item.targetRelative)]);
    const directories = new Set([rel]);
    for (const file of allowed) { let parent = path.posix.dirname(file); while (parent.startsWith(`${rel}/`)) { directories.add(parent); parent = path.posix.dirname(parent); } }
    const pending = [rel];
    while (pending.length) {
      const directory = pending.pop()!;
      for (const child of fs.readdirSync(safeJoin(cfg.output, directory), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        const relative = `${directory}/${child.name}`;
        if (++count > settings.maxFiles || child.isSymbolicLink()) throw new Error("缓存隔离枚举超限或链接");
        paths.push(relative);
        if (child.isDirectory() && directories.has(relative)) pending.push(relative);
        else if (!child.isFile() || !allowed.has(relative)) throw new Error("缓存隔离存储包含未知材料");
      }
    }
    if (!journal && prepared.record.plan.items.some(item => paths.includes(item.targetRelative))) throw new Error("缓存隔离日志缺失但已经存在移动目标");
    operations.push({ prepared, journal });
  }
  return { operations, paths: paths.sort(), scannedBytes, enumeratedCount: count };
}

export type CachePhysicalState = "source" | "target" | "both-linked" | "conflict";

/**
 * 核对一项实际源／目标与原字节，双份仅在同 inode 时可由明确 restore 收回链接。
 * @param cfg 当前输出。
 * @param prepared 绑定的原始清单。
 * @param index 清单中的具体位置。
 * @returns 磁盘真实状态、理由和可选目标字节，不依赖旧日志状态。
 * @throws 索引错误抛错；实际缺失或内容错误返回 conflict，保留资料。
 */
export function cachePhysicalState(cfg: ProjectConfig, prepared: CachePrepared, index: number, maxBytes = 2000000): {
  state: CachePhysicalState; reason: string; scannedBytes: number; target?: { bytes: Buffer; hash: string };
} {
  const item = prepared.record.plan.items[index]!;
  let scannedBytes = 0;
  const result = (value: { state: CachePhysicalState; reason: string; target?: { bytes: Buffer; hash: string } }) => ({ ...value, scannedBytes });
  const read = (relative: string) => {
    try {
      const body = readCacheFile(cfg.output, relative, Math.min(item.bytes, maxBytes - scannedBytes));
      scannedBytes += body.bytes.length; return body;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  };
  try {
    const source = read(item.sourceRelative), target = read(item.targetRelative);
    const manifest = parseCacheManifest(JSON.parse(prepared.items[index]!.manifestText));
    if ([source, target].some(body => body && !validManagedVector(manifest, body.bytes))) return result({ state: "conflict", reason: "来源或隔离目标内容不符" });
    if (!source && !target) return result({ state: "conflict", reason: "来源和隔离目标两边缺失" });
    if (source && target) {
      const a = fs.lstatSync(safeJoin(cfg.output, item.sourceRelative), { bigint: true }), b = fs.lstatSync(safeJoin(cfg.output, item.targetRelative), { bigint: true });
      return result(a.dev === b.dev && a.ino === b.ino ? { state: "both-linked", reason: "同文件双路径，等待明确恢复", target } :
        { state: "conflict", reason: "两边存在独立文件，保留新缓存与隔离资料", target });
    }
    return result(source ? { state: "source", reason: "来源完整，隔离目标缺失" } : { state: "target", reason: "来源缺失，隔离目标完整", target });
  } catch (error) { return result({ state: "conflict", reason: (error as Error).message.slice(0, 1800) }); }
}
