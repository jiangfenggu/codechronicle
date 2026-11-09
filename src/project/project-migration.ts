/**
 * RELEASE-3 / STORAGE-2：在新输出副本执行 sqlite-v2 升级。
 * 复制与原输出核验复用 RELEASE-2；服务配置不切换，任务不重放，失败目录保留隔离标记。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { taskSignal } from "../cancellation";
import { ExecError, runExpect } from "../exec";
import { hash } from "./paths";
import { loadProjectConfig } from "./config";
import { backupConfigHash, snapshotProjectBackup, validateBackupAuthority, inspectBackupClosure, backupIdentity } from "./project-backup-snapshot";
import { assertBackupSpace, backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { backupJoin, BackupBudget, createBackupDirectory, newBackupDirectory, readBackupJson, transferBackupFile, writeBackupJson, inventoryBackup } from "./project-backup-files";
import { inMaintenance, inspectVectorDatabase, verifyBackup, verifyProtection } from "./storage-maintenance";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { RESTORE_IN_PROGRESS_FILE, COMPATIBILITY_FILE, parseStorageCompatibilityMarker } from "./storage-compatibility";
import { semanticEnvironment } from "./semantic-tools";
import { parseProjectMigrationPlan, migrationRoot } from "./project-migration-validation";
import { appendMigrationJournal, readMigrationOperation } from "./project-migration-store";
import type { MigrationHooks, MigrationJournal } from "./project-migration-types";
import type { ProjectConfig } from "./types";
import { sameVectorFiles } from "./vector-database-files";

const APPLICATION_ROOT = path.resolve(__dirname, "../..");
function authorize(cfg: ProjectConfig): void {
  const settings = storageMaintenanceSettings(cfg);
  if (!settings.enabled || !settings.allowSqliteMaintenance) throw new Error("迁移需要明确开启 storageMaintenance.enabled 和 allowSqliteMaintenance");
}

/**
 * 封存当前完整输出/数据库/备份/应用和配置，不修改原输出。
 * @param options 原配置、明确目标、已验证 full-output 备份与独占新计划目录。
 * @returns 包外需保存的 planHash；升级后的服务切换是独立步骤。
 * @throws 服务/任务未停止、备份过期、输入变化或未授权时拒绝；不启动业务源码。
 */
export async function planProjectMigration(options: { config: string; profile?: string; target: string; backup: string; output: string }) {
  if (options.target !== "sqlite-v2") throw new Error("迁移目标仅支持 sqlite-v2");
  const cfg = loadProjectConfig(options.config, options.profile); authorize(cfg);
  const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, options.config, options.backup, APPLICATION_ROOT]);
  return inMaintenance(cfg, async () => {
    const configHash = backupConfigHash(options.config), source = snapshotProjectBackup(cfg, "full-output", new BackupBudget());
    const database = await inspectVectorDatabase(cfg);
    if (database.userVersion !== 1) throw new Error("迁移要求现有 v1 数据库；v2 不重复迁移");
    const backup = await verifyBackup(cfg, options.backup, database); verifyProtection(cfg);
    const loaded = loadCompleteBackup(backup.directory, backup.manifestHash);
    // 迁移复制完整备份，不能把后来新增的知识或运行记录静默丢在原输出。
    if (loaded.plan.snapshotHash !== source.snapshotHash) throw new Error("完整备份已落后当前输出，请先重新备份");
    const plan = parseProjectMigrationPlan({
      version: 1, kind: "project-migration-plan", target: "sqlite-v2", operationId: randomUUID().replaceAll("-", ""),
      createdAt: new Date().toISOString(), projectId: source.projectId, protocolHash: backupProtocolHash(),
      config: { path: path.resolve(options.config), sha256: configHash, parsedHash: hash(JSON.stringify(cfg)), profile: options.profile ?? null },
      sourceRoot: cfg.root, outputRoot: cfg.output, snapshotHash: source.snapshotHash,
      previousCompatibilityHash: source.files.find(file => file.path === COMPATIBILITY_FILE)?.sha256 ?? null, database, backup
    });
    if (backupConfigHash(options.config) !== configHash || snapshotProjectBackup(cfg, "full-output", new BackupBudget()).snapshotHash !== source.snapshotHash) throw new Error("迁移计划期间原资料变化");
    createBackupDirectory(directory);
    const planHash = writeBackupJson(directory, "plan.json", plan);
    return { directory, planHash, projectId: plan.projectId, target: plan.target, execution: "explicit-run-to-new-output" };
  });
}

/**
 * 执行新副本迁移；原输出和备份始终只读。内部 hook 用来检验中断/冲突，不接受任意命令。
 * @param options 独立封存计划、所见摘要与新副本输出位置。
 * @param hooks 内部取消信号和故障点；公开 CLI 不接受任意函数或 SQL。
 * @returns 已验证新副本位置、原项目身份、内容摘要及未切换服务/未重放任务说明。
 * @throws 任何步骤失败保留新目录、原库/候选和 guard；不会覆盖旧输出或自动重试。
 */
export async function runProjectMigration(options: { plan: string; expectedHash: string; output: string }, hooks: MigrationHooks = {}) {
  if (!/^[a-f0-9]{64}$/.test(options.expectedHash) || fs.readdirSync(options.plan).sort().join(",") !== "plan.json") throw new Error("迁移需要独立计划和精确摘要");
  const saved = readBackupJson(options.plan, "plan.json", options.expectedHash), plan = parseProjectMigrationPlan(saved.value);
  const cfg = loadProjectConfig(plan.config.path, plan.config.profile ?? undefined); authorize(cfg);
  if (backupProtocolHash() !== plan.protocolHash || backupConfigHash(plan.config.path) !== plan.config.sha256 || hash(JSON.stringify(cfg)) !== plan.config.parsedHash ||
    cfg.root !== plan.sourceRoot || cfg.output !== plan.outputRoot) throw new Error("迁移计划应用、配置或路径已变化");
  const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, options.plan, plan.backup.directory, plan.config.path, APPLICATION_ROOT]);
  const signal = hooks.signal ?? taskSignal(), budget = new BackupBudget(signal); budget.check();
  if (hooks.workerTimeoutMs !== undefined && (!Number.isSafeInteger(hooks.workerTimeoutMs) || hooks.workerTimeoutMs < 1 || hooks.workerTimeoutMs > 120000)) throw new Error("迁移助手超时预算无效");
  return inMaintenance(cfg, async () => {
    const source = snapshotProjectBackup(cfg, "full-output", budget);
    if (source.snapshotHash !== plan.snapshotHash || source.projectId !== plan.projectId) throw new Error("迁移原输出已变化");
    const database = await inspectVectorDatabase(cfg, signal);
    if (database.userVersion !== 1 || database.contentHash !== plan.database.contentHash || !sameVectorFiles(database, plan.database)) throw new Error("迁移数据库已变化");
    await verifyBackup(cfg, plan.backup.directory, database, plan.backup.manifestHash, signal); verifyProtection(cfg);
    const backup = loadCompleteBackup(plan.backup.directory, plan.backup.manifestHash);
    if (backup.plan.snapshotHash !== plan.snapshotHash) throw new Error("迁移完整备份已变化");
    assertBackupSpace(directory, backup.manifest.files.reduce((sum, file) => sum + file.bytes, 0) + database.bytes * 3 + storageMaintenanceSettings(cfg).minFreeBytes);
    createBackupDirectory(directory);
    const guardHash = writeBackupJson(directory, RESTORE_IN_PROGRESS_FILE, { version: 1, kind: "migration-in-progress", operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash });
    const root = migrationRoot(plan.operationId), oldRelative = `${root}/old.bin`, candidateRelative = `${root}/candidate.bin`;
    if (backup.manifest.files.some(file => file.path.startsWith(root + "/"))) throw new Error("迁移操作 ID 已存在于备份历史");
    let journal: MigrationJournal | undefined;
    try {
      fs.mkdirSync(backupJoin(directory, root), { recursive: true });
      // 复制前保存计划，磁盘满/取消发生在第一份业务文件之前也能解释这个失败副本。
      const fd = fs.openSync(backupJoin(directory, `${root}/plan.json`), "wx", 0o600);
      try { fs.writeFileSync(fd, saved.bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      await hooks.point?.("before-copy"); budget.check();
      for (const relative of backup.manifest.directories) fs.mkdirSync(backupJoin(directory, relative), { recursive: true });
      for (const file of backup.manifest.files) {
        budget.check();
        if (JSON.stringify(transferBackupFile(path.join(backup.directory, "output"), file.path, budget, directory)) !== JSON.stringify(file)) throw new Error("迁移复制期间备份变化");
      }
      const beforeFile = transferBackupFile(directory, "rag/vectors.sqlite", budget);
      journal = appendMigrationJournal(directory, {
        version: 1, kind: "project-migration-journal", operationId: plan.operationId, projectId: plan.projectId,
        planHash: options.expectedHash, phase: "prepared", revision: 1, updatedAt: new Date().toISOString(), contentHash: database.contentHash, beforeFile, candidate: null, previousHash: null
      });
      await hooks.point?.("prepared"); budget.check(); await hooks.point?.("before-candidate"); budget.check();
      const result = await runExpect(process.execPath, [path.join(__dirname, "sqlite-migration-worker.js")], [0], {
        cwd: directory, env: semanticEnvironment(directory), envMode: "replace", signal, timeoutMs: hooks.workerTimeoutMs ?? 120000, maxBuffer: 16000, maxStderrBytes: 16000, strictUtf8: true,
        stdin: JSON.stringify({
          source: backupJoin(directory, "rag/vectors.sqlite"), target: backupJoin(directory, candidateRelative), sourceHash: beforeFile.sha256,
          contentHash: database.contentHash, projectId: plan.projectId, createdAt: plan.createdAt, maxBytes: storageMaintenanceSettings(cfg).maxDatabaseBytes
        }),
      });
      const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
      const candidate = transferBackupFile(directory, candidateRelative, budget);
      if (receipt.version !== 1 || receipt.status !== "complete" || receipt.userVersion !== 2 || receipt.sha256 !== candidate.sha256 || receipt.contentHash !== database.contentHash) throw new Error("迁移助手回执不符");
      journal = appendMigrationJournal(directory, { ...journal, phase: "candidate-verified", revision: 2, updatedAt: new Date().toISOString(), candidate, previousHash: journal.journalHash });
      await hooks.point?.("candidate-verified"); budget.check();
      // 仅操作本次新副本：先独占保存原库再移除副本中的旧路径，绝不删除原输出数据库。
      fs.copyFileSync(backupJoin(directory, "rag/vectors.sqlite"), backupJoin(directory, oldRelative), fs.constants.COPYFILE_EXCL);
      const oldFd = fs.openSync(backupJoin(directory, oldRelative), "r+");
      try { fs.fsyncSync(oldFd); } finally { fs.closeSync(oldFd); }
      if (transferBackupFile(directory, oldRelative, budget).sha256 !== beforeFile.sha256 || transferBackupFile(directory, "rag/vectors.sqlite", budget).sha256 !== beforeFile.sha256) throw new Error("迁移旧库保存不符");
      fs.unlinkSync(backupJoin(directory, "rag/vectors.sqlite"));
      journal = appendMigrationJournal(directory, { ...journal, phase: "old-preserved", revision: 3, updatedAt: new Date().toISOString(), previousHash: journal.journalHash });
      await hooks.point?.("old-preserved"); budget.check(); await hooks.point?.("before-install"); budget.check();
      fs.copyFileSync(backupJoin(directory, candidateRelative), backupJoin(directory, "rag/vectors.sqlite"), fs.constants.COPYFILE_EXCL);
      const installed = fs.openSync(backupJoin(directory, "rag/vectors.sqlite"), "r+"); try { fs.fsyncSync(installed); } finally { fs.closeSync(installed); }
      if (transferBackupFile(directory, "rag/vectors.sqlite", budget).sha256 !== candidate.sha256) throw new Error("迁移新库安装不符");
      journal = appendMigrationJournal(directory, { ...journal, phase: "new-installed", revision: 4, updatedAt: new Date().toISOString(), previousHash: journal.journalHash });
      await hooks.point?.("new-installed"); budget.check();
      let formats: Record<string, number> = {};
      let schemaEpoch = 2, minReaderEpoch = 2, minWriterEpoch = 2;
      if (fs.existsSync(backupJoin(directory, COMPATIBILITY_FILE))) {
        const previous = parseStorageCompatibilityMarker(readBackupJson(directory, COMPATIBILITY_FILE).value);
        formats = previous.formats; schemaEpoch = Math.max(schemaEpoch, previous.schemaEpoch); minReaderEpoch = Math.max(minReaderEpoch, previous.minReaderEpoch); minWriterEpoch = Math.max(minWriterEpoch, previous.minWriterEpoch);
        fs.copyFileSync(backupJoin(directory, COMPATIBILITY_FILE), backupJoin(directory, `${root}/compatibility-before.json`), fs.constants.COPYFILE_EXCL);
        const markerFd = fs.openSync(backupJoin(directory, `${root}/compatibility-before.json`), "r+");
        try { fs.fsyncSync(markerFd); } finally { fs.closeSync(markerFd); }
        fs.unlinkSync(backupJoin(directory, COMPATIBILITY_FILE));
      }
      const compatibilityHash = writeBackupJson(directory, COMPATIBILITY_FILE, parseStorageCompatibilityMarker({ version: 1, kind: "project-storage-compatibility", projectId: plan.projectId, schemaEpoch, minReaderEpoch, minWriterEpoch, formats: { ...formats, "vector-sqlite": 2 } }));
      const checked = await inspectVectorDatabase({ ...cfg, output: directory }, signal);
      if (checked.userVersion !== 2 || checked.contentHash !== database.contentHash || checked.rows !== database.rows) throw new Error("迁移安装后的逻辑数据不符");
      await hooks.point?.("before-publish"); budget.check();
      // 其余复制文件必须与完整备份逐项相同，不能以数据库正确掩盖丢失知识修订。
      for (const file of backup.manifest.files.filter(file => !["rag/vectors.sqlite", COMPATIBILITY_FILE].includes(file.path))) {
        if (JSON.stringify(transferBackupFile(directory, file.path, budget)) !== JSON.stringify(file)) throw new Error("迁移副本非数据库资料变化");
      }
      if (snapshotProjectBackup(cfg, "full-output", budget).snapshotHash !== plan.snapshotHash || backupConfigHash(plan.config.path) !== plan.config.sha256 ||
        readBackupJson(options.plan, "plan.json", options.expectedHash).sha256 !== options.expectedHash || backupProtocolHash() !== plan.protocolHash) throw new Error("迁移发布前原资料变化");
      loadCompleteBackup(plan.backup.directory, plan.backup.manifestHash); validateBackupAuthority(directory, plan.projectId);
      readBackupJson(directory, COMPATIBILITY_FILE, compatibilityHash);
      if (transferBackupFile(directory, "rag/vectors.sqlite", budget).sha256 !== candidate.sha256) throw new Error("迁移发布前新库变化");
      journal = appendMigrationJournal(directory, { ...journal, phase: "verified", revision: 5, updatedAt: new Date().toISOString(), previousHash: journal.journalHash });
      readMigrationOperation(directory, plan.operationId, true);
      const inventory = inventoryBackup(directory, budget);
      const expectedFiles = new Set([...backup.manifest.files.map(file => file.path), RESTORE_IN_PROGRESS_FILE, COMPATIBILITY_FILE,
        `${root}/plan.json`, `${root}/old.bin`, `${root}/candidate.bin`, ...[1, 2, 3, 4, 5].map(i => `${root}/00000${i}.json`),
        ...(plan.previousCompatibilityHash === null ? [] : [`${root}/compatibility-before.json`])]);
      const expectedDirectories = new Set(backup.manifest.directories);
      for (const file of expectedFiles) {
        const parts = file.split("/");
        for (let i = 1; i < parts.length; i++) expectedDirectories.add(parts.slice(0, i).join("/"));
      }
      if (inventory.files.length !== expectedFiles.size || inventory.files.some(file => !expectedFiles.has(file.path)) ||
        inventory.directories.length !== expectedDirectories.size || inventory.directories.some(dir => !expectedDirectories.has(dir)) || inventory.exclusions.length) throw new Error("迁移目标出现额外或缺失材料");
      inspectBackupClosure(directory, plan.projectId, inventory.files.filter(file => file.path !== RESTORE_IN_PROGRESS_FILE));
      await hooks.point?.("verified"); budget.check();
      // 最终回执写入后仍检查目标集合和摘要，避免回执已写却让外部改动的副本获得可写资格。
      const finalInventory = inventoryBackup(directory, budget);
      if (JSON.stringify(finalInventory) !== JSON.stringify(inventory) || snapshotProjectBackup(cfg, "full-output", budget).snapshotHash !== plan.snapshotHash ||
        backupConfigHash(plan.config.path) !== plan.config.sha256) throw new Error("迁移最终发布时资料变化");
      if (readBackupJson(directory, RESTORE_IN_PROGRESS_FILE).sha256 !== guardHash) throw new Error("迁移隔离标记已变化");
      fs.unlinkSync(backupJoin(directory, RESTORE_IN_PROGRESS_FILE));
      return {
        directory, status: "complete", projectId: plan.projectId, operationId: plan.operationId, contentHash: checked.contentHash,
        sourceOutput: "unchanged", service: "not-switched", tasks: "not-replayed", target: "sqlite-v2"
      };
    } catch (error) {
      try {
        writeBackupJson(directory, `${root}/failure.json`, {
          version: 1, kind: "migration-failure", operationId: plan.operationId, projectId: plan.projectId,
          status: signal?.aborted || error instanceof ExecError && error.reason === "timeout" ? "interrupted" : "failed",
          lastPhase: journal?.phase ?? null, error: "migration-incomplete-new-directory-required"
        });
      } catch { /* 留下 guard 和最后可证明阶段。 */ }
      throw error;
    }
  });
}

/**
 * 读取副本内的固定迁移历史，不启动 SQL、不修补日志；guard 存在时绝不宣称可投入使用。
 * @param output 现存迁移副本；不要求原源码或旧配置仍可访问。
 * @returns 历史阶段、失败信息和当前库摘要是否仍相符，读取本身无写入。
 * @throws 断链日志、文件篡改、未知版本或项目不符时拒绝。
 */
export function inspectProjectMigration(output: string) {
  const root = backupJoin(output, "storage/migrations"), operations: ReturnType<typeof readMigrationOperation>[] = [];
  const budget = new BackupBudget();
  if (!fs.existsSync(root)) return { directory: path.resolve(output), status: "incomplete", operations: [], execution: "read-only" };
  const handle = fs.opendirSync(root);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name) || operations.length >= 1000) throw new Error("迁移历史目录无效或超限");
      operations.push(readMigrationOperation(output, entry.name, false, true, budget));
    }
  } finally { handle.closeSync(); }
  const guarded = fs.existsSync(backupJoin(output, RESTORE_IN_PROGRESS_FILE));
  let projectId: string;
  try { projectId = backupIdentity(output); }
  catch (error) {
    if (!guarded || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    const guard = readBackupJson(output, RESTORE_IN_PROGRESS_FILE).value as Record<string, unknown>;
    if (!guard || guard.kind !== "migration-in-progress" || typeof guard.projectId !== "string" || !operations.some(item=>item.plan.operationId===guard.operationId&&item.planHash===guard.planHash)) throw new Error("迁移早期现场无法核验身份");
    projectId = guard.projectId;
  }
  if (operations.some(item => item.plan.projectId !== projectId)) throw new Error("迁移历史与输出项目身份不符");
  if (!guarded && operations.length) {
    const marker = parseStorageCompatibilityMarker(readBackupJson(output, COMPATIBILITY_FILE).value);
    if (marker.projectId !== projectId || marker.formats["vector-sqlite"] !== 2 || marker.minWriterEpoch < 2) throw new Error("迁移兼容标记无效");
  }
  return {
    directory: path.resolve(output), status: !guarded && operations.length && operations.every(item => item.complete && !item.failure) ? "complete" : "incomplete",
    operations: operations.map(item => ({ operationId: item.plan.operationId, projectId: item.plan.projectId, phase: item.latest?.phase ?? null,
      failure: item.failure, current: item.current, planHash: item.planHash })), execution: "read-only"
  };
}
