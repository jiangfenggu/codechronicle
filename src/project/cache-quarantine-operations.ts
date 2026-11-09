/** E3 应用服务；Java 对照：一次项目锁、持久准备记录和逐项可恢复事务。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin, validateOutput, withProjectLock } from "./paths";
import { projectIdentity } from "./identity";
import { cacheSettings } from "./cache-config";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { digest, fileOf, parseCachePlanRecord } from "./cache-plan-record";
import { cachePlanCurrent } from "./cache-maintenance-plan";
import { inspectCacheForOperation } from "./retained-reference-closure";
import { parseCacheManifest } from "./cache-manifest-store";
import { proveCacheRebuild } from "./cache-producer-proof";
import { cachePhysicalState, loadQuarantineRecords, MAX_PREPARED_BYTES, parseCachePrepared,
  quarantineRoot, saveQuarantineRecord, sealCacheJournal } from "./cache-quarantine-store";
import type { CachePrepared, CacheJournal, CacheItemState } from "./cache-quarantine-store";
import type { ProjectConfig } from "./types";

export interface CacheApplyInput { id: string; expectedHash: string; approvalHash: string; operationId: string }
export interface CacheRestoreInput { operationId: string; expectedHash: string }
/** 内部故障点只由测试调用；CLI、HTTP 和配置不接受这些字段。 */
export interface CacheOperationHooks {
  point?: (point: "before-prepared" | "after-prepared" | "before-journal" | "after-first-journal" | "after-link" | "after-unlink" | "after-item", index?: number) => void;
  space?: (root: string, required: number) => void;
}

/**
 * 严格绑定本地输入，不允许扩展或重绑目标。
 * @param raw 未校验的 JSON／程序调用值。
 * @returns 完整精确授权 DTO；Java 对照：受检请求构造器。
 * @throws 未知字段、非法摘要或 operationId 不同于计划 id 时拒绝。
 */
export function parseCacheApplyInput(raw: unknown): CacheApplyInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("缓存隔离输入必须是对象");
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).length !== 4 || Object.keys(o).some(key => !["id", "expectedHash", "approvalHash", "operationId"].includes(key)) ||
    !digest(o.id, 32) || o.operationId !== o.id || !digest(o.expectedHash) || !digest(o.approvalHash)) throw new Error("缓存隔离需要精确id、planHash、approvalHash；operationId必须等于计划id");
  return o as unknown as CacheApplyInput;
}

/**
 * 严格校验恢复输入，摘要必须绑定原准备材料。
 * @param raw 未校验的本地恢复请求。
 * @returns operationId 和所见 bindingHash；Java 对照：恢复授权 DTO。
 * @throws 字段、ID 或摘要无效时拒绝；不接受 force／任意目标。
 */
export function parseCacheRestoreInput(raw: unknown): CacheRestoreInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("缓存恢复输入必须是对象");
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).length !== 2 || Object.keys(o).some(key => !["operationId", "expectedHash"].includes(key)) ||
    !digest(o.operationId, 32) || !digest(o.expectedHash)) throw new Error("缓存恢复需要精确operationId和bindingHash");
  return o as unknown as CacheRestoreInput;
}

function authorize(cfg: ProjectConfig): void {
  const settings = cacheSettings(cfg);
  if (!settings.enabled || !settings.allowQuarantine) throw new Error("缓存隔离和恢复默认关闭，请显式配置enabled与allowQuarantine");
  assertCacheRoot(cfg.output); validateOutput(cfg.root, cfg.output);
}

/**
 * 检查同盘日志的剩余容量，不通过删除保留资料腾空间。
 * @param root 已存在且非链接的输出。
 * @param required 准备或更新日志需要保留的字节预算。
 * @returns 无返回值。
 * @throws 不支持容量查询或空间不足时拒绝，不能猜测足够。
 */
export function assertQuarantineSpace(root: string, required: number): void {
  const stat = fs.statfsSync(root, { bigint: true });
  if (stat.bavail * stat.bsize < BigInt(required)) throw new Error("缓存隔离剩余空间不足以持久保存恢复日志");
}

function nextJournal(prepared: CachePrepared, previous?: CacheJournal, phase: CacheJournal["phase"] = "quarantine", items?: CacheJournal["items"]): CacheJournal {
  const entries = items ?? previous?.items ?? prepared.record.plan.items.map(item => ({ sourceRelative: item.sourceRelative, state: "planned" as const, reason: "准备完成，尚未移动" }));
  const status = entries.some(item => item.state === "conflict") ? "conflict" :
    entries.every(item => item.state === (phase === "quarantine" ? "moved" : "restored")) ? "complete" : "partial";
  return sealCacheJournal({ version: 1, operationId: prepared.operationId, bindingHash: prepared.bindingHash,
    revision: (previous?.revision ?? 0) + 1, phase, status, updatedAt: new Date().toISOString(), items: entries }, prepared);
}

function updateItem(prepared: CachePrepared, journal: CacheJournal, index: number, state: CacheItemState, reason: string): CacheJournal {
  return nextJournal(prepared, journal, journal.phase, journal.items.map((item, i) => i === index ? { ...item, state, reason: reason.slice(0, 1800) } : item));
}

/**
 * 同盘独占创建硬链接，核对仍是原普通文件和摘要，然后移除源路径。
 * @param cfg 输出边界。
 * @param source 明确来源相对路径。
 * @param target 已绑定且必须缺失的目标相对路径。
 * @param expectedHash 来源字节摘要。
 * @param bytes 来源容量。
 * @param hooks 内部中断测试点。
 * @param index 清单位置。
 * @returns 无返回值；中断留下双路径或已移动文件，由明确重试／恢复核对。
 * @throws 跨盘、已有目标、链接、内容变化或硬链接不可用时拒绝，不回退复制覆盖。
 */
function transfer(cfg: ProjectConfig, source: string, target: string, expectedHash: string, bytes: number, hooks: CacheOperationHooks, index: number): void {
  const from = safeJoin(cfg.output, source), to = safeJoin(cfg.output, target);
  fs.mkdirSync(path.dirname(to), { recursive: true }); safeJoin(cfg.output, target);
  const before = fs.lstatSync(from, { bigint: true }), directory = fs.lstatSync(path.dirname(to), { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.dev !== directory.dev) throw new Error("缓存移动仅支持同盘普通文件硬链接");
  if (readCacheFile(cfg.output, source, bytes).hash !== expectedHash) throw new Error("缓存移动前来源摘要变化");
  fs.linkSync(from, to); hooks.point?.("after-link", index);
  const a = fs.lstatSync(safeJoin(cfg.output, source), { bigint: true }), b = fs.lstatSync(safeJoin(cfg.output, target), { bigint: true });
  if (!a.isFile() || !b.isFile() || a.dev !== before.dev || a.ino !== before.ino || a.dev !== b.dev || a.ino !== b.ino ||
    readCacheFile(cfg.output, source, bytes).hash !== expectedHash || readCacheFile(cfg.output, target, bytes).hash !== expectedHash) throw new Error("缓存移动链接后身份或内容变化，保留双份");
  fs.unlinkSync(safeJoin(cfg.output, source)); hooks.point?.("after-unlink", index);
}

/**
 * 本地应用完整已批准计划，精确重试优先核对实际文件，再补逐项日志。
 * @param cfg 显式开启隔离的项目配置。
 * @param raw 计划 ID、planHash、approvalHash 和与计划相同的 operationId。
 * @param hooks 仅内部测试故障注入。
 * @returns 不可重绑准备材料及 complete/partial/conflict 回执，失败文件保留。
 * @throws 首次基线、批准、日志或可重建性不符时拒绝；已开始执行后的文件错误记录 conflict。
 * @remarks Java 对照：锁内应用服务，不重建索引、不写账本、不请求 embedding。
 */
export async function applyCacheMaintenance(cfg: ProjectConfig, raw: CacheApplyInput, hooks: CacheOperationHooks = {}) {
  const input = parseCacheApplyInput(raw); authorize(cfg);
  return withProjectLock(cfg.output, async () => {
    const record = parseCachePlanRecord(JSON.parse(readCacheFile(cfg.output, fileOf(input.id), 1000000).bytes.toString("utf8")));
    if (record.plan.projectId !== projectIdentity(cfg) || record.planHash !== input.expectedHash ||
      record.reviews.at(-1)?.decision !== "approved" || record.reviews.at(-1)?.approvalHash !== input.approvalHash) throw new Error("缓存隔离必须绑定当前完整批准记录");
    const loaded = loadQuarantineRecords(cfg), existing = loaded.operations.find(operation => operation.prepared.operationId === input.operationId);
    let prepared = existing?.prepared, journal = existing?.journal;
    if (prepared && (JSON.stringify(prepared.record) !== JSON.stringify(record) || prepared.approvalHash !== input.approvalHash)) throw new Error("缓存operationId已绑定不同计划或审核，不能重绑");
    if (journal?.phase === "restore") throw new Error("缓存操作已经进入恢复阶段；重新隔离须生成新计划");
    const checkCurrent = () => {
      if (!cachePlanCurrent(record, inspectCacheForOperation(cfg, input.operationId))) throw new Error("缓存完整计划过期、引用变化或保护报告不完整");
      for (const item of record.plan.items) proveCacheRebuild(cfg, parseCacheManifest(JSON.parse(readCacheFile(cfg.output, item.manifestPath, 1000000).bytes.toString("utf8"))));
    };
    if (!prepared) {
      checkCurrent();
      const body = { version: 1 as const, operationId: input.operationId, projectId: record.plan.projectId, createdAt: new Date().toISOString(), record,
        approvalHash: input.approvalHash, items: record.plan.items.map(item => {
          const manifestText = new TextDecoder("utf-8", { fatal: true }).decode(readCacheFile(cfg.output, item.manifestPath, 1000000).bytes);
          return { manifestText, proof: proveCacheRebuild(cfg, parseCacheManifest(JSON.parse(manifestText))) };
        }) };
      prepared = parseCachePrepared({ ...body, bindingHash: hash(JSON.stringify(body)) });
      const size = Buffer.byteLength(JSON.stringify(prepared, null, 2));
      if (size > MAX_PREPARED_BYTES || size + loaded.scannedBytes > cacheSettings(cfg).maxScanBytes) throw new Error("缓存隔离准备材料超出完整存储预算");
      (hooks.space ?? assertQuarantineSpace)(cfg.output, size + 4000000);
      hooks.point?.("before-prepared"); saveQuarantineRecord(cfg, prepared); hooks.point?.("after-prepared");
    }
    if (!journal) {
      if (prepared.record.plan.items.some((_, i) => cachePhysicalState(cfg, prepared!, i).state !== "source")) throw new Error("缓存首次日志缺失且来源状态无法证明未移动");
      journal = nextJournal(prepared); hooks.point?.("before-journal"); saveQuarantineRecord(cfg, journal); hooks.point?.("after-first-journal");
    }
    for (let i = 0; i < prepared.record.plan.items.length; i++) {
      const item = prepared.record.plan.items[i]!, actual = cachePhysicalState(cfg, prepared, i);
      if (actual.state === "conflict" || actual.state === "both-linked") {
        journal = updateItem(prepared, journal, i, "conflict", actual.reason); saveQuarantineRecord(cfg, journal); break;
      }
      try {
        checkCurrent(); (hooks.space ?? assertQuarantineSpace)(cfg.output, 4000000);
        if (actual.state === "source") transfer(cfg, item.sourceRelative, item.targetRelative, item.sourceHash, item.bytes, hooks, i);
        if (cachePhysicalState(cfg, prepared, i).state !== "target") throw new Error("隔离移动后的源／目标实际状态变化");
      } catch (error) {
        journal = updateItem(prepared, journal, i, "conflict", (error as Error).message); saveQuarantineRecord(cfg, journal); break;
      }
      journal = updateItem(prepared, journal, i, "moved", "隔离目标实际字节完整，来源缺失"); saveQuarantineRecord(cfg, journal); hooks.point?.("after-item", i);
    }
    return { prepared, journal };
  });
}

/**
 * 明确恢复已登记缓存，原路径出现独立新文件时保留两份并记录冲突。
 * @param cfg 显式开启隔离权限的项目，不要求 embedding 配置仍存在。
 * @param raw operationId 和准备材料 bindingHash。
 * @param hooks 内部中断验收点。
 * @returns 逐项恢复回执；进入 restore 后旧 apply 不能重新隔离。
 * @throws 绑定、记录或首次日志不符时拒绝；实际文件冲突记录而不覆盖。
 */
export async function restoreCacheMaintenance(cfg: ProjectConfig, raw: CacheRestoreInput, hooks: CacheOperationHooks = {}) {
  const input = parseCacheRestoreInput(raw); authorize(cfg);
  return withProjectLock(cfg.output, async () => {
    const loaded = loadQuarantineRecords(cfg);
    const saved = loaded.operations.find(operation => operation.prepared.operationId === input.operationId);
    if (!saved || saved.prepared.bindingHash !== input.expectedHash) throw new Error("缓存恢复必须绑定已保存完整准备材料的bindingHash");
    const prepared = saved.prepared;
    if (loaded.scannedBytes + prepared.record.plan.items.reduce((sum, item) => sum + item.bytes * 2, 0) > cacheSettings(cfg).maxScanBytes) throw new Error("缓存恢复完整实际字节超出读取预算");
    if (!saved.journal && prepared.record.plan.items.some((_, i) => cachePhysicalState(cfg, prepared, i).state !== "source")) throw new Error("缺失日志的缓存状态无法安全恢复");
    (hooks.space ?? assertQuarantineSpace)(cfg.output, 4000000);
    let journal = nextJournal(prepared, saved.journal, "restore");
    hooks.point?.("before-journal"); saveQuarantineRecord(cfg, journal); hooks.point?.("after-first-journal");
    for (let i = 0; i < prepared.record.plan.items.length; i++) {
      const item = prepared.record.plan.items[i]!, actual = cachePhysicalState(cfg, prepared, i);
      if (actual.state === "conflict") {
        journal = updateItem(prepared, journal, i, "conflict", actual.reason); saveQuarantineRecord(cfg, journal); continue;
      }
      try {
        (hooks.space ?? assertQuarantineSpace)(cfg.output, 4000000);
        if (actual.state === "target") transfer(cfg, item.targetRelative, item.sourceRelative, item.sourceHash, item.bytes, hooks, i);
        else if (actual.state === "both-linked") {
          // 明确恢复可以收回本操作中断产生的同 inode 额外路径；独立新缓存不会进入此分支。
          if (cachePhysicalState(cfg, prepared, i).state !== "both-linked") throw new Error("恢复双路径在复核期间变化");
          fs.unlinkSync(safeJoin(cfg.output, item.targetRelative)); hooks.point?.("after-unlink", i);
        }
        if (cachePhysicalState(cfg, prepared, i).state !== "source") throw new Error("恢复后的源／目标实际状态变化");
      } catch (error) {
        journal = updateItem(prepared, journal, i, "conflict", (error as Error).message); saveQuarantineRecord(cfg, journal); continue;
      }
      journal = updateItem(prepared, journal, i, "restored", "原路径实际字节完整，隔离目标缺失"); saveQuarantineRecord(cfg, journal); hooks.point?.("after-item", i);
    }
    return { prepared, journal };
  });
}

/**
 * 只读列出操作和实际源／目标状态，关闭开关时仍可用，不自动修补日志。
 * @param cfg 项目和读取预算。
 * @param id 可选精确操作 ID。
 * @returns 原绑定、日志和逐项真实状态；旧日志不会伪装成当前磁盘状态。
 * @throws 未知 ID、损坏记录或非法存储时拒绝。
 */
export function statusCacheMaintenance(cfg: ProjectConfig, id?: string) {
  assertCacheRoot(cfg.output); validateOutput(cfg.root, cfg.output);
  if (id !== undefined) quarantineRoot(id);
  const loaded = loadQuarantineRecords(cfg), operations = loaded.operations.filter(operation => id === undefined || operation.prepared.operationId === id);
  if (id !== undefined && !operations.length) throw new Error("缓存隔离操作不存在");
  let scannedBytes = loaded.scannedBytes;
  return operations.map(operation => ({ ...operation, actual: operation.prepared.record.plan.items.map((item, i) => {
    const actual = cachePhysicalState(cfg, operation.prepared, i, cacheSettings(cfg).maxScanBytes - scannedBytes);
    scannedBytes += actual.scannedBytes;
    return { sourceRelative: item.sourceRelative, state: actual.state, reason: actual.reason };
  }) }));
}
