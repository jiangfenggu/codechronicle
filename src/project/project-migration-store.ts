/**
 * 副本迁移日志和只读核验。阶段日志永不覆盖；原库和候选均长期保留，便于后续备份恢复。
 * 历史成功与当前主库是否仍等于安装字节分别报告，之后正常新增向量不会被当作历史迁移失败。
 */
import * as fs from "node:fs";
import { hash } from "./paths";
import { backupJoin, BackupBudget, readBackupJson, transferBackupFile, writeBackupJson } from "./project-backup-files";
import { migrationRoot, parseMigrationJournal, parseProjectMigrationPlan } from "./project-migration-validation";
import type { MigrationJournal } from "./project-migration-types";

/** 独占追加且 fsync 后才继续物理动作；提交回执失败时保留上一步的意图。 */
export function appendMigrationJournal(output: string, raw: Omit<MigrationJournal, "journalHash">): MigrationJournal {
  const body = { ...raw } as Record<string, unknown>; delete body.journalHash;
  const journal = parseMigrationJournal({ ...body, journalHash: hash(JSON.stringify(body)) });
  writeBackupJson(output, `${migrationRoot(journal.operationId)}/${String(journal.revision).padStart(6, "0")}.json`, journal);
  return journal;
}

/**
 * 加载单个迁移操作，固定文件集合拒绝未知脚本/日志和断开的摘要链。
 * @param output 迁移输出根，所有路径由固定 ID 派生，不访问计划中记录的旧绝对路径。
 * @param operationId 随机 32 位 ID。
 * @param requireComplete 备份/保护闭包读取时要求最终完成；inspect 可以观察失败现场。
 * @param observeCurrent 保护闭包关闭此选项，避免在线盘点反复读取当前数据库。
 * @returns 原计划、已验证日志、失败说明和历史完整性。
 * @throws 任一材料缺失、摘要不符或出现未知文件时拒绝，读取过程不修复。
 */
export function readMigrationOperation(output: string, operationId: string, requireComplete = false, observeCurrent = true, budget = new BackupBudget()) {
  const read = (relative: string, expectedHash?: string) => {
    budget.check();
    // readBackupJson 会进行摘要与解析两次读取；这里统一计入跨操作的累计预算。
    const stat = fs.lstatSync(backupJoin(output, relative)); budget.read(stat.size * 2);
    return readBackupJson(output, relative, expectedHash);
  };
  const root = migrationRoot(operationId), names: string[] = [], handle = fs.opendirSync(backupJoin(output, root));
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!entry.isFile() || names.length >= 10 || !/^(plan\.json|old\.bin|candidate\.bin|compatibility-before\.json|failure\.json|00000[1-5]\.json)$/.test(entry.name)) throw new Error("迁移目录含未知文件或目录");
      names.push(entry.name);
    }
  } finally { handle.closeSync(); }
  const saved = read(`${root}/plan.json`), plan = parseProjectMigrationPlan(saved.value);
  if (plan.operationId !== operationId) throw new Error("迁移目录身份不符");
  const journals = names.filter(name => /^00000[1-5]\.json$/.test(name)).sort().map((name, i) => {
    const journal = parseMigrationJournal(read(`${root}/${name}`).value);
    if (journal.revision !== i + 1 || journal.operationId !== operationId || journal.projectId !== plan.projectId || journal.planHash !== saved.sha256 ||
      journal.contentHash !== plan.database.contentHash) throw new Error("迁移阶段与计划绑定不符");
    return journal;
  });
  for (let i = 0; i < journals.length; i++) {
    const current = journals[i]!, previous = journals[i - 1];
    if (current.previousHash !== (previous?.journalHash ?? null) || previous && (JSON.stringify(current.beforeFile) !== JSON.stringify(previous.beforeFile) ||
      previous.candidate !== null && JSON.stringify(previous.candidate) !== JSON.stringify(current.candidate))) throw new Error("迁移摘要链断开");
  }
  const latest = journals.at(-1) ?? null, complete = latest?.phase === "verified";
  let failure: { status: "failed" | "interrupted"; lastPhase: string | null } | null = null;
  if (names.includes("failure.json")) {
    const value = read(`${root}/failure.json`).value as Record<string, unknown>;
    if (!value || Object.keys(value).sort().join(",") !== "error,kind,lastPhase,operationId,projectId,status,version" || value.version !== 1 ||
      value.kind !== "migration-failure" || value.operationId !== operationId || value.projectId !== plan.projectId ||
      !["failed", "interrupted"].includes(String(value.status)) || value.lastPhase !== (latest?.phase ?? null) || value.error !== "migration-incomplete-new-directory-required") throw new Error("迁移失败记录无效");
    failure = { status: value.status as "failed" | "interrupted", lastPhase: value.lastPhase as string | null };
  }
  if (requireComplete && (!complete || names.includes("failure.json"))) throw new Error("迁移尚未完成");
  if (complete) {
    const old = transferBackupFile(output, `${root}/old.bin`, budget), candidate = transferBackupFile(output, `${root}/candidate.bin`, budget);
    if (old.sha256 !== latest.beforeFile.sha256 || old.bytes !== latest.beforeFile.bytes || old.mode !== latest.beforeFile.mode || candidate.sha256 !== latest.candidate!.sha256 ||
      candidate.bytes !== latest.candidate!.bytes || candidate.mode !== latest.candidate!.mode) throw new Error("迁移保留原库或候选内容变化");
    if (names.includes("compatibility-before.json") !== (plan.previousCompatibilityHash !== null)) throw new Error("迁移旧兼容标记存在性不符");
    if (names.includes("compatibility-before.json")) {
      // 兼容标记原字节摘要已封存在计划，迁移历史检查不需访问原备份路径。
      const { parseStorageCompatibilityMarker } = require("./storage-compatibility") as typeof import("./storage-compatibility");
      if (parseStorageCompatibilityMarker(read(`${root}/compatibility-before.json`, plan.previousCompatibilityHash!).value).projectId !== plan.projectId) throw new Error("迁移旧兼容标记身份不符");
    }
  }
  let current = false;
  if (complete && observeCurrent) {
    try {
      const file = transferBackupFile(output, "rag/vectors.sqlite", budget);
      const wal = backupJoin(output, "rag/vectors.sqlite-wal");
      current = file.sha256 === latest.candidate!.sha256 && (!fs.existsSync(wal) || fs.statSync(wal).size === 0);
    } catch { /* 历史完成结果仍保留；当前库缺失/变化独立报告。 */ }
  }
  return { plan, planHash: saved.sha256, journals, latest, complete, current, names, failure };
}
