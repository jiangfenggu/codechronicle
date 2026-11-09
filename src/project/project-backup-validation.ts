/** 计划与清单的严格 DTO 读取器；用户文件是 unknown，只有完整校验后才能驱动复制。 */
import { hash } from "./paths";
import { BACKUP_LIMITS, BACKUP_LOCKS, backupOrder, backupRelative } from "./project-backup-files";
import * as path from "node:path";
import type { BackupFile, BackupPlan, BackupManifest, RestorePlan, BackupExclusion } from "./project-backup-types";

function object(raw: unknown, names: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== names.length || names.some(name => !Object.hasOwn(raw, name))) throw new Error("备份计划字段不符");
  return raw as Record<string, unknown>;
}
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const identity = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const date = (value: unknown): boolean => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
// 历史包可来自 Windows 或 POSIX，检查路径格式不等于当前机器要访问这些历史位置。
const absolute = (value: unknown): value is string => typeof value === "string" && value.length <= 32000 && !/[\x00-\x1f]/.test(value) &&
  (path.posix.isAbsolute(value) || path.win32.isAbsolute(value));

/** 数据和目录路径共享可移植规则，大小写别名和文件/父目录重叠均不能进入恢复集合。 */
function fileSet(raw: unknown, rawDirectories: unknown): { files: BackupFile[]; directories: string[] } {
  if (!Array.isArray(raw) || !Array.isArray(rawDirectories) || raw.length + rawDirectories.length > BACKUP_LIMITS.entries) throw new Error("备份文件集合超限");
  const names = new Set<string>(), files: BackupFile[] = []; let bytes = 0;
  for (const value of raw) {
    const item = object(value, ["path", "bytes", "sha256", "mode"]);
    if (typeof item.path !== "string" || !digest(item.sha256) || !Number.isSafeInteger(item.bytes) || (item.bytes as number) < 0 ||
      !Number.isSafeInteger(item.mode) || (item.mode as number) < 0 || (item.mode as number) > 0o777) throw new Error("备份文件描述无效");
    backupRelative(item.path); if (BACKUP_LOCKS.includes(item.path) || names.has(item.path.toLowerCase())) throw new Error("备份文件重复或包含进程锁");
    bytes += item.bytes as number; if (bytes > BACKUP_LIMITS.bytes) throw new Error("备份总容量超限");
    names.add(item.path.toLowerCase()); files.push(item as unknown as BackupFile);
  }
  const directories = rawDirectories.map(value => {
    if (typeof value !== "string") throw new Error("备份目录无效"); backupRelative(value);
    if (names.has(value.toLowerCase())) throw new Error("备份目录与文件冲突"); names.add(value.toLowerCase()); return value;
  });
  const dirs = new Set(directories);
  for (const name of [...files.map(file => file.path), ...directories]) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) if (!dirs.has(parts.slice(0, i).join("/"))) throw new Error("备份缺少父目录");
  }
  if (JSON.stringify(files.map(file => file.path)) !== JSON.stringify(files.map(file => file.path).sort(backupOrder)) ||
    JSON.stringify(directories) !== JSON.stringify([...directories].sort(backupOrder))) throw new Error("备份清单顺序不固定");
  return { files, directories };
}

function summaries(o: Record<string, unknown>): void {
  const cfg = object(o.configSummary, ["root", "output", "projectId", "modelConfigured", "embeddingConfigured", "validationCommands", "credentialEnvironmentNames"]);
  if (!absolute(cfg.root) || !absolute(cfg.output) || cfg.projectId !== o.projectId ||
    typeof cfg.modelConfigured !== "boolean" || typeof cfg.embeddingConfigured !== "boolean" || !Number.isSafeInteger(cfg.validationCommands) || (cfg.validationCommands as number) < 0 ||
    !Array.isArray(cfg.credentialEnvironmentNames) || cfg.credentialEnvironmentNames.length > 256 ||
    cfg.credentialEnvironmentNames.some(name => typeof name !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) throw new Error("备份配置摘要无效");
  const source = object(o.sourceSummary, ["state", "indexHash", "repositories", "indexedFiles", "omissions"]);
  if (!["indexed-snapshot-not-a-source-backup", "no-index"].includes(String(source.state)) ||
    (source.indexHash !== null && !digest(source.indexHash)) || !Array.isArray(source.repositories) || source.repositories.length > 1000 ||
    ![source.indexedFiles, source.omissions].every(value => Number.isSafeInteger(value) && (value as number) >= 0)) throw new Error("备份源码说明无效");
  for (const entry of source.repositories) {
    const repo = object(entry, ["id", "head"]);
    if (typeof repo.id !== "string" || repo.id.includes("/") || backupRelative(repo.id) !== repo.id ||
      repo.head !== null && (typeof repo.head !== "string" || !/^[a-f0-9]{40,64}$/.test(repo.head))) throw new Error("备份仓库说明无效");
  }
  if (new Set(source.repositories.map(repo => repo.id)).size !== source.repositories.length ||
    (source.state === "no-index" ? source.indexHash !== null || source.repositories.length || source.indexedFiles || source.omissions : !digest(source.indexHash))) throw new Error("备份源码说明互相矛盾");
}

function exclusions(raw: unknown): BackupExclusion[] {
  if (!Array.isArray(raw) || raw.length > BACKUP_LIMITS.entries) throw new Error("备份排除列表超限");
  const seen = new Set<string>();
  for (const value of raw) {
    const row = object(value, ["path", "reason"]);
    if (typeof row.path !== "string" || seen.has(row.path) || !["process-lock", "sqlite-sidecar", "derived-not-selected"].includes(String(row.reason))) throw new Error("备份排除项无效");
    backupRelative(row.path); seen.add(row.path);
    if (row.reason === "process-lock" && !BACKUP_LOCKS.includes(row.path) || row.reason === "sqlite-sidecar" && !/^rag\/vectors\.sqlite-(wal|shm)$/.test(row.path)) throw new Error("备份不允许排除此路径");
  }
  return raw as BackupExclusion[];
}

/**
 * 校验计划的原始文件、实际选择、排除理由和档位语义。
 * @param raw 计划 JSON；摘要验证由读取层先完成，此处防止内容自身相互矛盾。
 * @returns 完整计划，不改字段、不重绑来源。
 * @throws 未知版本、缺失来源、越界路径或 full-output 遗漏时拒绝。
 */
export function parseBackupPlan(raw: unknown): BackupPlan {
  const o = object(raw, ["version", "kind", "backupKind", "operationId", "createdAt", "projectId", "protocolHash", "config", "sourceRoot", "outputRoot",
    "files", "directories", "selected", "exclusions", "snapshotHash", "closureHash", "configSummary", "sourceSummary"]);
  if (o.version !== 1 || o.kind !== "project-backup-plan" || !["authority", "full-output"].includes(String(o.backupKind)) ||
    typeof o.operationId !== "string" || !/^[a-f0-9-]{36}$/.test(o.operationId) || !date(o.createdAt) || !identity(o.projectId) || !digest(o.protocolHash) ||
    !absolute(o.sourceRoot) || !absolute(o.outputRoot) || !digest(o.snapshotHash) || !digest(o.closureHash)) throw new Error("备份计划身份无效");
  const cfg = object(o.config, ["path", "sha256", "profile", "parsedHash"]);
  if (!absolute(cfg.path) || !digest(cfg.sha256) || !digest(cfg.parsedHash) || cfg.profile !== null &&
    (typeof cfg.profile !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(cfg.profile))) throw new Error("备份原配置绑定无效");
  const set = fileSet(o.files, o.directories);
  if (o.snapshotHash !== hash(JSON.stringify([set.files, set.directories])) || !Array.isArray(o.selected) || !o.selected.length ||
    new Set(o.selected).size !== o.selected.length || o.selected.some(name => !set.files.some(file => file.path === name))) throw new Error("备份来源清单不符");
  const omitted = exclusions(o.exclusions); summaries(o);
  const summary = o.configSummary as BackupPlan["configSummary"];
  if (summary.root !== o.sourceRoot || summary.output !== o.outputRoot ||
    JSON.stringify(o.selected) !== JSON.stringify([...(o.selected as string[])].sort(backupOrder))) throw new Error("备份目录或选择顺序不符");
  const selected = new Set(o.selected as string[]), byPath = new Map(set.files.map(file => [file.path, file]));
  if (!selected.has("knowledge/project-identity.json") || selected.has("rag/vectors.sqlite-wal") ||
    o.backupKind === "authority" && selected.has("rag/vectors.sqlite")) throw new Error("备份档位选择无效");
  if (o.backupKind === "full-output" && set.files.some(file => file.path !== "rag/vectors.sqlite-wal" && !selected.has(file.path))) throw new Error("完整备份不得省略普通输出文件");
  for (const file of set.files) {
    const excluded = omitted.find(item => item.path === file.path);
    if (selected.has(file.path) ? !!excluded : !excluded || excluded.reason !== (file.path === "rag/vectors.sqlite-wal" ? "sqlite-sidecar" : "derived-not-selected")) throw new Error("备份排除项与实际选择不匹配");
  }
  if (omitted.some(item => item.reason === "derived-not-selected" && !byPath.has(item.path))) throw new Error("备份排除项没有原始文件依据");
  return o as unknown as BackupPlan;
}

/** 校验已发布备份清单；实际文件字节和原计划关联由 loadCompleteBackup 再核对。 */
export function parseBackupManifest(raw: unknown): BackupManifest {
  const o = object(raw, ["version", "kind", "status", "backupKind", "operationId", "projectId", "createdAt", "planHash", "files", "directories",
    "databases", "exclusions", "configSummary", "sourceSummary", "closureHash"]);
  if (o.version !== 1 || o.kind !== "project-backup" || o.status !== "complete" || !["authority", "full-output"].includes(String(o.backupKind)) ||
    !identity(o.projectId) || !date(o.createdAt) || typeof o.operationId !== "string" || !/^[a-f0-9-]{36}$/.test(o.operationId) || !digest(o.planHash) || !digest(o.closureHash)) throw new Error("备份清单身份无效");
  const set = fileSet(o.files, o.directories);
  if (!set.files.some(file => file.path === "knowledge/project-identity.json")) throw new Error("备份缺少原生项目身份");
  if (!Array.isArray(o.databases) || o.databases.length > 1) throw new Error("备份数据库清单无效");
  for (const rawDb of o.databases) {
    const db = object(rawDb, ["path", "sourceSha256", "snapshotSha256", "userVersion"]);
    if (db.path !== "rag/vectors.sqlite" || !digest(db.sourceSha256) || !digest(db.snapshotSha256) || ![1,2].includes(db.userVersion as number) ||
      set.files.find(file => file.path === db.path)?.sha256 !== db.snapshotSha256) throw new Error("备份数据库绑定不符");
  }
  if (set.files.some(file => /^rag\/vectors\.sqlite-(wal|shm)$/.test(file.path)) ||
    set.files.some(file => file.path === "rag/vectors.sqlite") !== (o.databases.length === 1)) throw new Error("备份数据库或sidecar未正确封存");
  exclusions(o.exclusions); summaries(o);
  return o as unknown as BackupManifest;
}

/** 校验新目录恢复计划；它不携带业务执行命令，也不能自行授予覆盖原目录的权限。 */
export function parseRestorePlan(raw: unknown): RestorePlan {
  const o = object(raw, ["version", "kind", "operationId", "createdAt", "backupDirectory", "manifestHash", "projectId", "protocolHash", "files", "directories"]);
  if (o.version !== 1 || o.kind !== "project-restore-plan" || typeof o.operationId !== "string" || !/^[a-f0-9-]{36}$/.test(o.operationId) || !date(o.createdAt) ||
    !absolute(o.backupDirectory) || !digest(o.manifestHash) || !identity(o.projectId) || !digest(o.protocolHash)) throw new Error("恢复计划无效");
  fileSet(o.files, o.directories); return o as unknown as RestorePlan;
}
