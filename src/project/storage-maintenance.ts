/**
 * SQLite 维护用例：完整备份 → 计划 → 人工审核 → 显式 checkpoint → 只读状态。
 * Java 对照：应用服务协调 Repository、文件锁和受控 ProcessBuilder，不承担 SQL 解析。
 * 失败/中断不会重放；原数据库和备份留在各自位置，恢复复用 RELEASE-2 的新目录流程。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ExecError, runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { hash, isWithin, safeJoin, validateOutput, withProjectLock } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { backupIdentity, snapshotProjectBackup, inspectBackupClosure } from "./project-backup-snapshot";
import { BackupBudget } from "./project-backup-files";
import { backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { acquireServiceTransition, assertServiceStopped } from "./service-lifecycle";
import { acquireVectorDatabase } from "./vector-database";
import { sameVectorFiles, vectorFiles } from "./vector-database-files";
import { semanticEnvironment } from "./semantic-tools";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { parseStoragePlanRecord, parseVectorSnapshot, storageApprovalHash } from "./storage-maintenance-validation";
import { appendStorageJournal, loadStorageOperation, loadStoragePlan, storageId, storageOperationRoot, storagePlanPath, writeStorageRecord } from "./storage-maintenance-store";
import type { ProjectConfig } from "./types";
import type { StorageMaintenanceHooks, StorageOperationJournal, StoragePlanRecord, VectorDatabaseSnapshot } from "./storage-maintenance-types";

/** 保留 SQLite 实际 busy/frame 数；错误消息本身不携带数据库内容。 */
class CheckpointBusyError extends Error {
  constructor(readonly checkpoint: NonNullable<StorageOperationJournal["checkpoint"]>) {
    super("SQLite checkpoint 忙或未完成；日志保留实际 frame 数，不自动重试");
  }
}

/** 维护前要求已经保存的原生身份；不自动创建 projectId 或账本。 */
function identity(cfg: ProjectConfig): { id: string; sha256: string } {
  const id = backupIdentity(cfg.output), body = readCacheFile(cfg.output, "knowledge/project-identity.json", 4096);
  if (cfg.projectId !== undefined && id !== cfg.projectId) throw new Error("存储维护项目身份不一致");
  return { id, sha256: body.hash };
}

/** 固定锁顺序防止与服务启动、备份和普通向量任务并行操作。 */
export async function inMaintenance<T>(cfg: ProjectConfig, action: () => Promise<T>): Promise<T> {
  validateOutput(cfg.root, cfg.output); assertCacheRoot(cfg.output);
  assertWritableStorage(cfg.output, cfg.projectId); identity(cfg);
  const releaseService = acquireServiceTransition(cfg.output);
  try {
    assertServiceStopped(cfg.output);
    return await withProjectLock(cfg.output, async () => {
      const releaseVector = acquireVectorDatabase(cfg.output);
      try { return await action(); } finally { releaseVector(); }
    });
  } finally { releaseService(); }
}

/** 受控检查器，SQLite 的同步检查始终在可被父进程取消的子进程内完成。 */
async function worker(cfg: ProjectConfig, action: "inspect" | "checkpoint", expected: VectorDatabaseSnapshot | null, signal = taskSignal(), timeoutMs = 120000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("SQLite 助手超时预算无效");
  signal?.throwIfAborted();
  const settings = storageMaintenanceSettings(cfg), scratch = fs.mkdtempSync(path.join(os.tmpdir(), "storage-sqlite-worker-"));
  try {
    const result = await runExpect(process.execPath, [path.join(__dirname, "sqlite-maintenance-worker.js")], [0], {
      cwd: scratch, env: semanticEnvironment(scratch), envMode: "replace", signal, timeoutMs,
      maxBuffer: settings.maxPlanBytes, maxStderrBytes: 16000, strictUtf8: true,
      stdin: JSON.stringify({ action, output: cfg.output, maxBytes: settings.maxDatabaseBytes, expected }),
    });
    const raw = JSON.parse(result.stdout) as Record<string, unknown>;
    if (!raw || Object.keys(raw).sort().join(",") !== "checkpoint,snapshot,status,version" || raw.version !== 1) throw new Error("SQLite 助手回执无效");
    if (raw.status === "busy" && action === "checkpoint" && raw.snapshot === null) {
      const checkpoint = raw.checkpoint as Record<string, unknown> | null;
      if (!checkpoint || Object.keys(checkpoint).sort().join(",") !== "busy,checkpointedFrames,logFrames" || checkpoint.busy !== 1 ||
        ![checkpoint.logFrames, checkpoint.checkpointedFrames].every(value => Number.isSafeInteger(value) && (value as number) >= -1)) throw new Error("SQLite busy 回执无效");
      throw new CheckpointBusyError(checkpoint as unknown as NonNullable<StorageOperationJournal["checkpoint"]>);
    }
    if (raw.status !== "complete") throw new Error("SQLite 助手未成功完成");
    const snapshot = parseVectorSnapshot(raw.snapshot);
    if (action === "inspect" ? raw.checkpoint !== null : !raw.checkpoint || Object.keys(raw.checkpoint).sort().join(",") !== "busy,checkpointedFrames,logFrames" ||
      Object.values(raw.checkpoint as object).some(value => value !== 0)) throw new Error("SQLite checkpoint 未完整完成");
    return { snapshot, checkpoint: raw.checkpoint as StorageOperationJournal["checkpoint"] };
  } finally {
    // 只移除已知空临时目录；SQLite 或运行时留下文件时保留现场，不递归清理未知内容。
    try { fs.rmdirSync(scratch); } catch { /* 保留助手临时资料。 */ }
  }
}

/**
 * 检查现存向量库，仅维护用例内部调用；普通 storage-status 不调用此函数。
 * @param cfg 已完成输出边界与维护窗口检查的配置。
 * @returns 固定助手观测的主库/WAL 摘要、schema、行数和逻辑内容摘要。
 * @throws 版本、完整性、容量或运行时不符时拒绝；本函数不自行取得应用锁。
 */
export async function inspectVectorDatabase(cfg: ProjectConfig, signal = taskSignal()): Promise<VectorDatabaseSnapshot> {
  return (await worker(cfg, "inspect", null, signal)).snapshot;
}

/**
 * 验证完整备份确实包含当前主库/WAL 和项目身份，再核对备份数据库的逻辑内容。
 * 备份位于独立路径，不能把 output 内新写的“备份文件”当成可恢复的完整备份。
 */
export async function verifyBackup(cfg: ProjectConfig, directory: string, current: VectorDatabaseSnapshot, expectedHash?: string, signal = taskSignal()) {
  const full = path.resolve(directory);
  if ([cfg.root, cfg.output].some(root => isWithin(root, full) || isWithin(full, root))) throw new Error("维护备份必须在源码与输出之外");
  const loaded = loadCompleteBackup(full, expectedHash);
  const project = identity(cfg);
  if (loaded.manifest.backupKind !== "full-output" || loaded.manifest.projectId !== project.id ||
    loaded.plan.outputRoot !== cfg.output || loaded.manifest.files.find(file => file.path === "knowledge/project-identity.json")?.sha256 !== project.sha256 ||
    loaded.plan.files.find(file => file.path === "rag/vectors.sqlite")?.sha256 !== current.sha256) throw new Error("维护备份不是当前项目数据库的完整备份");
  const wal = loaded.plan.files.find(file => file.path === "rag/vectors.sqlite-wal");
  if (current.wal.exists ? wal?.sha256 !== current.wal.sha256 || wal.bytes !== current.wal.bytes : wal !== undefined) throw new Error("维护备份未包含当前 WAL");
  const saved = await worker({ ...cfg, output: path.join(full, "output") }, "inspect", null, signal);
  if (saved.snapshot.contentHash !== current.contentHash || saved.snapshot.schemaHash !== current.schemaHash || saved.snapshot.metadataHash !== current.metadataHash) throw new Error("维护备份逻辑数据不一致");
  return { directory: full, manifestHash: loaded.manifestHash };
}

/** 当前完整闭包必须可解释；显式引用数据库原字节的资料不能被 checkpoint 破坏。 */
export function verifyProtection(cfg: ProjectConfig): void {
  const snapshot = snapshotProjectBackup(cfg, "full-output", new BackupBudget());
  // 数据库本身不能是工程事件的原字节证据。闭包解析已核验 hash，这里禁止其物理变更。
  const protection = inspectBackupClosure(cfg.output, snapshot.projectId, snapshot.files).protection;
  if (protection.references.some(edge => /^rag\/vectors\.sqlite(?:-wal|-shm)?$/.test(edge.to) && !edge.from.startsWith("maintenance/storage-"))) {
    throw new Error("数据库原字节被保留依据引用，不能执行 checkpoint");
  }
}

function authorize(cfg: ProjectConfig): void {
  const settings = storageMaintenanceSettings(cfg);
  if (!settings.enabled || !settings.allowSqliteMaintenance) throw new Error("SQLite 维护默认关闭，需要 storageMaintenance.enabled 与 allowSqliteMaintenance");
}

/** 只预检剩余容量，不把它宣称为磁盘空间预留；真实写入失败仍会保留日志。 */
function checkSpace(cfg: ProjectConfig, additional: number): void {
  const stat = fs.statfsSync(cfg.output, { bigint: true }), settings = storageMaintenanceSettings(cfg);
  if (stat.bavail * stat.bsize < BigInt(settings.minFreeBytes + additional)) throw new Error("SQLite 维护剩余空间不足");
}

async function verifyCurrent(cfg: ProjectConfig, record: StoragePlanRecord, signal = taskSignal()) {
  const saved = record.plan, project = identity(cfg);
  if (saved.projectId !== project.id || saved.identityHash !== project.sha256 || saved.configHash !== hash(JSON.stringify(cfg)) ||
    saved.protocolHash !== backupProtocolHash()) throw new Error("SQLite 维护身份、配置或应用代码已变化");
  const current = (await worker(cfg, "inspect", saved.database, signal)).snapshot;
  if (current.contentHash !== saved.database.contentHash) throw new Error("SQLite 维护数据已变化");
  await verifyBackup(cfg, saved.backup.directory, current, saved.backup.manifestHash, signal);
  verifyProtection(cfg);
  return current;
}

/**
 * 保存尚未批准的计划。调用者先用 RELEASE-2 创建 full-output 备份，再明确传入该目录。
 * @param cfg 配置和独立维护开关，不隐式创建身份或索引。
 * @param kind 当前唯一支持 sqlite-maintain，其他设计种类明确拒绝。
 * @param backupDirectory 用户选定的、完整且仍与当前数据库相符的备份目录。
 * @returns planHash 是计划核心摘要，文件 JSON 的摘要与它是不同概念。
 * @throws 备份/保护闭包/锁/空间或源数据有缺口时拒绝，不修改数据库。
 */
export async function planStorageMaintenance(cfg: ProjectConfig, kind: string, backupDirectory: string): Promise<StoragePlanRecord> {
  if (kind !== "sqlite-maintain") throw new Error("当前只支持 --kind sqlite-maintain；sqlite-migrate 请用 migration-plan/run，retention/purge 尚未交付");
  authorize(cfg);
  return inMaintenance(cfg, async () => {
    const project = identity(cfg), database = await inspectVectorDatabase(cfg);
    const backup = await verifyBackup(cfg, backupDirectory, database);
    verifyProtection(cfg); checkSpace(cfg, storageMaintenanceSettings(cfg).maxPlanBytes * 5);
    const plan = { version: 1, kind: "storage-plan", id: randomUUID().replaceAll("-", ""), operationKind: "sqlite-maintain", projectId: project.id,
      createdAt: new Date().toISOString(), schemaEpoch: 1, protocolHash: backupProtocolHash(), configHash: hash(JSON.stringify(cfg)), identityHash: project.sha256,
      backup, snapshotHash: hash(JSON.stringify(database)), database, steps: ["checkpoint-wal-truncate"],
      preconditions: ["service-stopped", "project-lock", "database-current", "sqlite-checkpoint-not-busy"],
      limitations: ["does-not-migrate-schema", "does-not-delete-vectors", "does-not-open-source"] };
    const record = parseStoragePlanRecord({ version: 1, plan, planHash: hash(JSON.stringify(plan)), reviews: [] });
    if (!sameVectorFiles(vectorFiles(cfg.output, storageMaintenanceSettings(cfg).maxDatabaseBytes), database)) throw new Error("计划期间数据库变化");
    writeStorageRecord(cfg.output, storagePlanPath(plan.id), record, storageMaintenanceSettings(cfg).maxPlanBytes);
    return record;
  });
}

/**
 * 审核记录绑定所见计划；保存全部审核历史，不隐式执行 SQLite 修改。
 * @param cfg 本地维护配置；开关、项目身份和路径仍重新校验。
 * @param input 精确计划 ID/摘要、accept/reject 和人工理由。
 * @returns 保留原计划和全部历史的新审核记录。
 * @throws 已开始执行、计划过期、字段无效或当前备份无法核验时拒绝。
 */
export async function reviewStorageMaintenance(cfg: ProjectConfig, input: { id: string; expectedHash: string; decision: "accept" | "reject"; note: string }): Promise<StoragePlanRecord> {
  storageId(input.id); authorize(cfg);
  if (Object.keys(input).sort().join(",") !== "decision,expectedHash,id,note" || !/^[a-f0-9]{64}$/.test(input.expectedHash) ||
    !["accept", "reject"].includes(input.decision) || typeof input.note !== "string" || !input.note.trim() || input.note.length > 2000) throw new Error("维护审核参数无效");
  return inMaintenance(cfg, async () => {
    const settings = storageMaintenanceSettings(cfg), record = loadStoragePlan(cfg.output, input.id, settings.maxPlanBytes);
    if (record.planHash !== input.expectedHash || record.plan.projectId !== identity(cfg).id) throw new Error("维护审核摘要或身份不符");
    if (fs.existsSync(safeJoin(cfg.output, storageOperationRoot(input.id)))) throw new Error("维护已开始，审核记录已封存");
    if (input.decision === "accept") await verifyCurrent(cfg, record);
    const body = { decision: input.decision === "accept" ? "approved" as const : "rejected" as const, note: input.note, reviewedAt: new Date().toISOString() };
    const updated = parseStoragePlanRecord({ ...record, reviews: [...record.reviews, { ...body, approvalHash: storageApprovalHash(record, body) }] });
    checkSpace(cfg, settings.maxPlanBytes);
    writeStorageRecord(cfg.output, storagePlanPath(input.id), updated, settings.maxPlanBytes, true);
    return updated;
  });
}

/**
 * 应用精确批准计划。既有操作只返回记录，不重放 checkpoint；失败后重新检查、备份并新建计划。
 * 信号和 hook 仅供本地测试/内部取消，不允许由 HTTP 或配置指定可执行函数。
 * @param cfg 项目配置，服务须停止，数据库须仍是批准时的版本。
 * @param input 计划摘要、最后批准摘要及与计划相同的操作 ID。
 * @param hooks 可选内部取消、超时缩短和测试故障点；不允许延长运行预算。
 * @returns 新最终日志或已存在的最后日志；只有准备材料但无日志时返回 null。
 * @throws 执行/前置检查失败；已开始操作时尽力保存失败日志，磁盘故障可能仅留下意图记录。
 */
export async function applyStorageMaintenance(cfg: ProjectConfig, input: { id: string; expectedHash: string; approvalHash: string; operationId: string }, hooks: StorageMaintenanceHooks = {}) {
  storageId(input.id); authorize(cfg);
  if (Object.keys(input).sort().join(",") !== "approvalHash,expectedHash,id,operationId" || input.operationId !== input.id ||
    !/^[a-f0-9]{64}$/.test(input.expectedHash) || !/^[a-f0-9]{64}$/.test(input.approvalHash)) throw new Error("维护应用必须绑定计划、批准及相同 operationId");
  const signal = hooks.signal ?? taskSignal(); signal?.throwIfAborted();
  return inMaintenance(cfg, async () => {
    await hooks.point?.("locked"); signal?.throwIfAborted();
    const settings = storageMaintenanceSettings(cfg), record = loadStoragePlan(cfg.output, input.id, settings.maxPlanBytes);
    if (record.planHash !== input.expectedHash || record.plan.projectId !== identity(cfg).id || record.reviews.at(-1)?.decision !== "approved" ||
      record.reviews.at(-1)?.approvalHash !== input.approvalHash) throw new Error("维护批准或计划不匹配");
    const existing = loadStorageOperation(cfg.output, input.operationId, settings.maxPlanBytes);
    if (existing) {
      if (JSON.stringify(existing.record) !== JSON.stringify(record)) throw new Error("operationId 已绑定其他材料");
      return existing.latest; // 即使已失败或只剩 prepared，也绝不自动重放物理操作。
    }
    await verifyCurrent(cfg, record, signal); signal?.throwIfAborted();
    checkSpace(cfg, record.plan.database.bytes + record.plan.database.wal.bytes + settings.maxPlanBytes * 5);
    const root = storageOperationRoot(input.id);
    fs.mkdirSync(path.dirname(safeJoin(cfg.output, root)), { recursive: true }); fs.mkdirSync(safeJoin(cfg.output, root));
    writeStorageRecord(cfg.output, `${root}/prepared.json`, record, settings.maxPlanBytes);
    let journal = appendStorageJournal(cfg.output, { version: 1, kind: "storage-operation", operationId: input.id, planId: input.id,
      planHash: input.expectedHash, approvalHash: input.approvalHash, projectId: record.plan.projectId, operationKind: "sqlite-maintain",
      status: "prepared", phase: "prepared", revision: 1, updatedAt: new Date().toISOString(), before: record.plan.database,
      after: null, checkpoint: null, error: null, previousHash: null }, settings.maxPlanBytes);
    try {
      await hooks.point?.("before-worker"); signal?.throwIfAborted();
      if (hash(JSON.stringify(loadStoragePlan(cfg.output, input.id, settings.maxPlanBytes))) !== hash(JSON.stringify(record))) throw new Error("执行前批准材料变化");
      await verifyCurrent(cfg, record, signal);
      journal = appendStorageJournal(cfg.output, { ...journal, phase: "checkpointing", revision: 2, updatedAt: new Date().toISOString(), previousHash: journal.journalHash }, settings.maxPlanBytes);
      await hooks.point?.("before-checkpoint-worker"); signal?.throwIfAborted();
      const result = await worker(cfg, "checkpoint", record.plan.database, signal, hooks.checkpointTimeoutMs);
      await hooks.point?.("after-worker"); signal?.throwIfAborted();
      const current = (await worker(cfg, "inspect", result.snapshot, signal)).snapshot;
      if (current.contentHash !== record.plan.database.contentHash || current.schemaHash !== record.plan.database.schemaHash || current.metadataHash !== record.plan.database.metadataHash || current.wal.bytes !== 0 ||
        identity(cfg).sha256 !== record.plan.identityHash || hash(JSON.stringify(cfg)) !== record.plan.configHash) throw new Error("维护后数据或配置变化");
      await hooks.point?.("before-complete"); signal?.throwIfAborted();
      if (!sameVectorFiles(vectorFiles(cfg.output, settings.maxDatabaseBytes), current) || identity(cfg).sha256 !== record.plan.identityHash ||
        hash(JSON.stringify(cfg)) !== record.plan.configHash || backupProtocolHash() !== record.plan.protocolHash ||
        JSON.stringify(loadStoragePlan(cfg.output, input.id, settings.maxPlanBytes)) !== JSON.stringify(record)) throw new Error("维护发布前资料变化");
      loadCompleteBackup(record.plan.backup.directory, record.plan.backup.manifestHash);
      return appendStorageJournal(cfg.output, { ...journal, status: "complete", phase: "verified", revision: 3, previousHash: journal.journalHash,
        updatedAt: new Date().toISOString(), after: current, checkpoint: result.checkpoint }, settings.maxPlanBytes);
    } catch (error) {
      const interrupted = signal?.aborted === true || error instanceof ExecError && error.reason === "timeout";
      try {
        appendStorageJournal(cfg.output, { ...journal, status: interrupted ? "interrupted" : "failed", phase: interrupted ? "interrupted" : "failed",
          revision: journal.revision + 1, previousHash: journal.journalHash, updatedAt: new Date().toISOString(),
          checkpoint: error instanceof CheckpointBusyError ? error.checkpoint : null,
          error: interrupted ? "cancelled-or-timeout" : error instanceof CheckpointBusyError ? "sqlite-checkpoint-busy" : "sqlite-maintenance-failed" }, settings.maxPlanBytes);
      } catch { /* 记录也写不下时保留 prepared/已有日志；status 会报告结果未知。 */ }
      throw error;
    }
  });
}

/**
 * 只读状态入口：校验计划和完整日志链、比较当前文件摘要；不打开 SQLite、不加锁、不修补记录。
 * complete 表示历史回执成功，current=false 表示之后有变化，二者不能混为一谈。
 * @param cfg 当前读取配置；允许关闭维护开关后继续查看。
 * @param operationId 计划/操作共用的明确 ID，不支持无界枚举全部历史。
 * @returns 历史状态、当前文件是否仍匹配和只读标记。
 * @throws 格式未知、摘要链断开或项目身份不符时拒绝；缺少最终日志返回 incomplete。
 */
export function statusStorageMaintenance(cfg: ProjectConfig, operationId: string) {
  storageId(operationId); assertCacheRoot(cfg.output); validateOutput(cfg.root, cfg.output);
  const settings = storageMaintenanceSettings(cfg), record = loadStoragePlan(cfg.output, operationId, settings.maxPlanBytes);
  if (record.plan.projectId !== identity(cfg).id) throw new Error("维护状态项目身份不匹配");
  const operation = loadStorageOperation(cfg.output, operationId, settings.maxPlanBytes);
  if (operation && JSON.stringify(operation.record) !== JSON.stringify(record)) throw new Error("维护状态批准材料与操作不符");
  let current = false;
  try { current = sameVectorFiles(vectorFiles(cfg.output, settings.maxDatabaseBytes), operation?.latest?.after ?? record.plan.database); } catch { /* 实际文件缺失/损坏单独显示不再当前。 */ }
  const latest = operation?.latest ?? null;
  const status = operation ? latest?.status === "prepared" || !latest ? "incomplete" : latest.status : record.reviews.at(-1)?.decision ?? "pending-review";
  return { record, journal: latest, status, current, outcome: status === "incomplete" ? "unknown-no-automatic-replay" : status, execution: "read-only" };
}
