/** 迁移计划和日志的纯校验；摘要只是内容绑定，不替代本机访问控制或人工授权。 */
import * as path from "node:path";
import { hash } from "./paths";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import type { MigrationJournal, ProjectMigrationPlan } from "./project-migration-types";

const digest = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
const date = (raw: unknown): boolean => typeof raw === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw) && Number.isFinite(Date.parse(raw));
const absolute = (raw: unknown): boolean => typeof raw === "string" && raw.length <= 32000 && !/[\x00-\x1f]/.test(raw) && (path.win32.isAbsolute(raw) || path.posix.isAbsolute(raw));
const object = (raw: unknown, keys: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== keys.sort().join(",")) throw new Error("迁移记录字段无效");
  return raw as Record<string, unknown>;
};
const project = (raw: unknown): boolean => typeof raw === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw);
const id = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{32}$/.test(raw);
export const MIGRATION_PHASES = ["prepared", "candidate-verified", "old-preserved", "new-installed", "verified"] as const;

/** 路径只能由本模块生成，输入 ID 不能指定另一位置或遍历目录。 */
export function migrationRoot(operationId: string): string {
  if (!id(operationId)) throw new Error("迁移 ID 无效");
  return `storage/migrations/${operationId}`;
}

/** 从不可信 JSON 构造严格计划视图；运行时还必须核对完整备份和实际原输出。 */
export function parseProjectMigrationPlan(raw: unknown): ProjectMigrationPlan {
  const value = object(raw, ["version", "kind", "target", "operationId", "createdAt", "projectId", "protocolHash", "config", "sourceRoot", "outputRoot", "snapshotHash", "previousCompatibilityHash", "database", "backup"]);
  if (value.version !== 1 || value.kind !== "project-migration-plan" || value.target !== "sqlite-v2" || !id(value.operationId) || !date(value.createdAt) || !project(value.projectId) ||
    !digest(value.protocolHash) || !digest(value.snapshotHash) || value.previousCompatibilityHash !== null && !digest(value.previousCompatibilityHash) || !absolute(value.sourceRoot) || !absolute(value.outputRoot)) throw new Error("迁移计划身份无效");
  const config = object(value.config, ["path", "sha256", "parsedHash", "profile"]);
  if (!absolute(config.path) || !digest(config.sha256) || !digest(config.parsedHash) || config.profile !== null && (typeof config.profile !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(config.profile))) throw new Error("迁移配置绑定无效");
  const backup = object(value.backup, ["directory", "manifestHash"]);
  if (!absolute(backup.directory) || !digest(backup.manifestHash) || parseVectorSnapshot(value.database).userVersion !== 1) throw new Error("迁移仅允许已备份的 v1 向量库");
  return value as unknown as ProjectMigrationPlan;
}

/** 物理阶段顺序固定；未验证候选不能进入 old-preserved 或安装。 */
export function parseMigrationJournal(raw: unknown): MigrationJournal {
  const value = object(raw, ["version", "kind", "operationId", "projectId", "planHash", "phase", "revision", "updatedAt", "contentHash", "beforeFile", "candidate", "previousHash", "journalHash"]);
  if (value.version !== 1 || value.kind !== "project-migration-journal" || !id(value.operationId) || !project(value.projectId) || !digest(value.planHash) || !digest(value.contentHash) ||
    !Number.isSafeInteger(value.revision) || Number(value.revision) < 1 || Number(value.revision) > 5 || MIGRATION_PHASES[Number(value.revision) - 1] !== value.phase || !date(value.updatedAt)) throw new Error("迁移日志阶段无效");
  const file = (raw: unknown, expected: string) => {
    const row = object(raw, ["path", "bytes", "sha256", "mode"]);
    if (row.path !== expected || !digest(row.sha256) || !Number.isSafeInteger(row.bytes) || Number(row.bytes) < 1 || Number(row.bytes) > 2048000000 ||
      !Number.isSafeInteger(row.mode) || Number(row.mode) < 0 || Number(row.mode) > 0o777) throw new Error("迁移文件摘要无效");
  };
  file(value.beforeFile, "rag/vectors.sqlite");
  if (value.revision === 1 ? value.candidate !== null : !value.candidate) throw new Error("迁移候选缺失或过早出现");
  if (value.candidate !== null) file(value.candidate, `${migrationRoot(value.operationId)}/candidate.bin`);
  if (value.revision === 1 ? value.previousHash !== null : !digest(value.previousHash)) throw new Error("迁移日志链无效");
  const { journalHash, ...body } = value;
  if (journalHash !== hash(JSON.stringify(body))) throw new Error("迁移日志摘要无效");
  return value as unknown as MigrationJournal;
}
