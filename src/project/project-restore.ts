/**
 * 恢复只写独占新目录：先核对封存包，复制原字节，验证身份和文件集合，再写独立恢复回执。
 * 不加载备份中的可执行配置、不启动任务/模型/验证命令，不自动覆盖或切换原项目。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { taskSignal } from "../cancellation";
import { assertBackupSpace, backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { backupJoin, BackupBudget, createBackupDirectory, inventoryBackup, newBackupDirectory, readBackupJson, transferBackupFile, writeBackupJson } from "./project-backup-files";
import { parseRestorePlan } from "./project-backup-validation";
import { validateBackupAuthority } from "./project-backup-snapshot";
import type { BackupHooks } from "./project-backup-types";
import { RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import { hash } from "./paths";
import { backupOrder } from "./project-backup-files";

const APPLICATION_ROOT = path.resolve(__dirname, "../..");

/** 只读检查备份并保存恢复计划，原项目不存在也可以准备；不要求重新索引或读取原配置。 */
export function planProjectRestore(options: { backup: string; output: string }) {
  const loaded = loadCompleteBackup(options.backup);
  const directory = newBackupDirectory(options.output, [options.backup, loaded.plan.sourceRoot, loaded.plan.outputRoot, APPLICATION_ROOT]);
  const plan = parseRestorePlan({ version: 1, kind: "project-restore-plan", operationId: randomUUID(), createdAt: new Date().toISOString(),
    backupDirectory: loaded.directory, manifestHash: loaded.manifestHash, projectId: loaded.manifest.projectId, protocolHash: backupProtocolHash(),
    files: loaded.manifest.files, directories: loaded.manifest.directories });
  createBackupDirectory(directory);
  const planHash = writeBackupJson(directory, "plan.json", plan);
  return { directory, planHash, projectId: plan.projectId, files: plan.files.length, execution: "explicit-restore-run-to-new-output-required" };
}

/**
 * 恢复封存字节到新目录。失败不删除已有完成文件、不自动重放；重试必须选择另一新目录。
 * @returns 新 output、恢复回执位置与项目身份，原服务切换由操作者另行完成。
 */
export async function runProjectRestore(options: { plan: string; expectedHash: string; output: string }, hooks: BackupHooks = {}) {
  if (!/^[a-f0-9]{64}$/.test(options.expectedHash) || fs.readdirSync(options.plan).sort().join(",") !== "plan.json") throw new Error("恢复需要独立计划和精确摘要");
  const plan = parseRestorePlan(readBackupJson(options.plan, "plan.json", options.expectedHash).value);
  if (plan.protocolHash !== backupProtocolHash()) throw new Error("恢复应用协议变化，请重新生成恢复计划");
  const loaded = loadCompleteBackup(plan.backupDirectory, plan.manifestHash);
  if (loaded.manifest.projectId !== plan.projectId || JSON.stringify(loaded.manifest.files) !== JSON.stringify(plan.files) ||
    JSON.stringify(loaded.manifest.directories) !== JSON.stringify(plan.directories)) throw new Error("恢复计划和备份内容不匹配");
  const directory = newBackupDirectory(options.output, [options.plan, plan.backupDirectory, loaded.plan.sourceRoot, loaded.plan.outputRoot, APPLICATION_ROOT]);
  assertBackupSpace(directory, plan.files.reduce((sum, file) => sum + file.bytes, 0));
  const signal = hooks.signal ?? taskSignal(), budget = new BackupBudget(signal); budget.check();
  createBackupDirectory(directory);
  const receiptPath = `storage/restores/${plan.operationId}.json`;
  const guardHash = writeBackupJson(directory, RESTORE_IN_PROGRESS_FILE, { version: 1, kind: "restore-in-progress", operationId: plan.operationId,
    projectId: plan.projectId, planHash: options.expectedHash, manifestHash: plan.manifestHash });
  const guard = transferBackupFile(directory, RESTORE_IN_PROGRESS_FILE, budget);
  try {
    for (const relative of plan.directories) fs.mkdirSync(backupJoin(directory, relative), { recursive: true });
    for (const expected of plan.files) {
      budget.check(); await hooks.point?.("before-copy", expected.path); budget.check();
      const actual = transferBackupFile(path.join(plan.backupDirectory, "output"), expected.path, budget, directory);
      if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("恢复复制期间备份变化");
      await hooks.point?.("after-copy", expected.path);
    }
    await hooks.point?.("before-publish"); budget.check();
    // 先核对原始集合再添加恢复回执。队列原文件也保持原字节，由显式启动服务时按旧规则标中断。
    const restored = inventoryBackup(directory, budget);
    const expectedFiles = [...plan.files, guard].sort((a, b) => backupOrder(a.path, b.path));
    if (restored.exclusions.length || JSON.stringify(restored.files) !== JSON.stringify(expectedFiles) ||
      JSON.stringify(restored.directories) !== JSON.stringify(plan.directories)) throw new Error("恢复目标字节或目录不完整");
    validateBackupAuthority(directory, plan.projectId);
    loadCompleteBackup(plan.backupDirectory, plan.manifestHash);
    readBackupJson(options.plan, "plan.json", options.expectedHash);
    budget.check();
    const receipt = { version: 1, kind: "project-restore-receipt", status: "complete", operationId: plan.operationId,
      projectId: plan.projectId, planHash: options.expectedHash, manifestHash: plan.manifestHash, restoredAt: new Date().toISOString(),
      files: plan.files.length, sourceStatus: "not-restored-rebind-config-and-recheck-baseline", tasks: "not-replayed", service: "not-switched" };
    writeBackupJson(directory, receiptPath, receipt);
    const guardFile = backupJoin(directory, RESTORE_IN_PROGRESS_FILE);
    if (hash(fs.readFileSync(guardFile)) !== guardHash || fs.lstatSync(guardFile).nlink !== 1) throw new Error("恢复写入隔离标记已变化");
    fs.unlinkSync(guardFile);
    return { directory, status: "complete", projectId: plan.projectId, receipt: receiptPath, sourceStatus: receipt.sourceStatus, tasks: receipt.tasks };
  } catch (error) {
    try { writeBackupJson(directory, receiptPath, { version: 1, kind: "project-restore-receipt", status: signal?.aborted ? "interrupted" : "failed",
      operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash, manifestHash: plan.manifestHash,
      restoredAt: new Date().toISOString(), error: "restore-incomplete-no-source-overwrite-or-task-replay" }); } catch { /* 原始复制现场保留，不能因回执失败清理文件。 */ }
    throw error;
  }
}
