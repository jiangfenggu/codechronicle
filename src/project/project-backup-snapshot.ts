/** 备份快照与保护选择；只读复用已有权威格式/引用检查，不把备份动作变成知识审核。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { inspectArtifactReferences } from "./artifact-references";
import { StorageReadBudget, storageCategory } from "./storage-inventory";
import { STORAGE_INSPECTION_DEFAULTS } from "./storage-config";
import { projectIdentity } from "./identity";
import { inspectStorageCompatibility } from "./storage-compatibility";
import { hash } from "./paths";
import { inventoryBackup, BackupBudget, backupJoin, BACKUP_LIMITS } from "./project-backup-files";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { parseEventLedger } from "./events";
import {parseTermLedger} from "./term-validation";
import type { ProjectConfig } from "./types";
import type { BackupFile, BackupPlan, ProjectBackupKind } from "./project-backup-types";
import type { StorageFile } from "./storage-types";

/** 没有保存身份的目录不能被备份器自动初始化，否则“原始身份不变”没有依据。 */
export function backupIdentity(output: string): string {
  const file = readCacheFile(output, "knowledge/project-identity.json", 4096);
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as Record<string, unknown>;
  if (raw.version !== 1 || typeof raw.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw.id) ||
    Object.keys(raw).sort().join(",") !== "createdAt,id,migrated,version" || typeof raw.createdAt !== "string" || typeof raw.migrated !== "boolean") throw new Error("备份原生身份不完整");
  return raw.id;
}

/** 备份/恢复都复用权威 parser，未知版本或坏历史不能仅靠文件哈希相同被宣布可恢复。 */
export function validateBackupAuthority(output: string, projectId: string): void {
  assertCacheRoot(output);
  if (backupIdentity(output) !== projectId || !inspectStorageCompatibility(output, projectId).readable) throw new Error("备份身份或数据读取版本不兼容");
  for (const [relative, limit, parser] of [
    ["knowledge/domain.json", 8000000, (value: unknown) => parseKnowledgeLedger(value, projectId)],
    ["knowledge/experiences.json", 8000000, (value: unknown) => parseExperienceLedger(value, projectId)],
    ["knowledge/engineering-events.json", 32000000, (value: unknown) => parseEventLedger(value, projectId)],
    ["knowledge/terms.json",8000000,(value:unknown)=>parseTermLedger(value,projectId)],
  ] as const) {
    try { parser(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readCacheFile(output, relative, limit).bytes))); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("备份权威账本格式或修订无效"); }
  }
}

/** 获取确定性保护闭包和候选文件；full-output 可保留验证副本原字节，authority 不包含私有 .git。 */
export function snapshotProjectBackup(cfg: ProjectConfig, kind: ProjectBackupKind, budget: BackupBudget) {
  const projectId = backupIdentity(cfg.output);
  if (projectIdentity(cfg) !== projectId) throw new Error("备份配置身份不一致");
  validateBackupAuthority(cfg.output, projectId);
  const inventory = inventoryBackup(cfg.output, budget);
  const { files, protection } = inspectBackupClosure(cfg.output, projectId, inventory.files);
  // 归属清单本身随 authority 保留；其负载不能被当作“未被业务引用”而省略成断链清单。
  for (const file of files) if (file.ownership === "managed") file.protected = true;
  const byPath = new Map(files.map(file => [file.path, file]));
  const selected = inventory.files.filter(file => {
    if (file.path === "rag/vectors.sqlite-wal") return false;
    if (kind === "full-output") return true;
    if (file.path.split("/").includes(".git")) return false;
    if (/^reviews\/[^/]+\/workspace\//.test(file.path)) return true;
    const metadata = byPath.get(file.path)!;
    const retainedCompactionDatabase = /^maintenance\/sqlite-compactions\/[a-f0-9]{32}\/(candidate|original)\.sqlite$/.test(file.path);
    return (metadata.category !== "database" || retainedCompactionDatabase || /^maintenance\/namespace-isolations\/[a-f0-9]{32}\/isolation\.sqlite$/.test(file.path)) && metadata.protected;
  }).map(file => file.path);
  return { ...inventory, projectId, selected, closureHash: protection.closure.hash };
}

/** 源目录与备份 payload 用同一引用读取器；SQLite 转换后如果旧事件摘要不再匹配，拒绝发布。 */
export function inspectBackupClosure(output: string, projectId: string, entries: BackupFile[]) {
  const files: StorageFile[] = entries.filter(file => !/^reviews\/[^/]+\/workspace\//.test(file.path)).map(file => ({
    path: file.path, bytes: file.bytes, kind: "file", category: storageCategory(file.path), allocatedBytes: null,
    physicalId: null, links: 1, sha256: file.sha256, ownership: "unmanaged", producer: null, protected: true, reasons: [],
  }));
  const protection = inspectArtifactReferences(output, projectId, files,
    new StorageReadBudget({ ...STORAGE_INSPECTION_DEFAULTS, maxReadBytes: BACKUP_LIMITS.bytes, timeoutMs: BACKUP_LIMITS.timeoutMs }));
  if (!protection.closure.complete) throw new Error("备份引用闭包不完整；请先用 storage-inspect 核对未知格式或缺失依据");
  return { files, protection };
}

/** 配置概要只保留路径、布尔开关、数量和凭证环境变量名；不持久化执行命令/端点/环境值。 */
export function backupConfigSummary(cfg: ProjectConfig, projectId: string): BackupPlan["configSummary"] {
  const credentialNames = new Set<string>();
  for (const model of [cfg.ai, cfg.rag?.embedding, ...Object.values(cfg.models ?? {}), ...(cfg.knowledgeServices ?? [])]) {
    if (!model) continue;
    for (const name of ["apiKeyEnv", "proxyEnv", "noProxyEnv"] as const) {
      if (name in model && typeof model[name as keyof typeof model] === "string") credentialNames.add(model[name as keyof typeof model] as string);
    }
  }
  if (cfg.server?.tokenEnv) credentialNames.add(cfg.server.tokenEnv);
  if (cfg.sync?.proxyEnv) credentialNames.add(cfg.sync.proxyEnv);
  return { root: cfg.root, output: cfg.output, projectId, modelConfigured: !!cfg.ai || !!Object.keys(cfg.models ?? {}).length,
    embeddingConfigured: !!cfg.rag?.embedding, validationCommands: Object.values(cfg.validation).reduce((sum, commands) => sum + commands.length, 0),
    credentialEnvironmentNames: [...credentialNames].sort() };
}

/** 这是索引时的源码说明，不伪装为业务源目录备份或全部未提交内容清单。 */
export function backupSourceSummary(cfg: ProjectConfig): BackupPlan["sourceSummary"] {
  try {
    const file = readCacheFile(cfg.output, "index.json", Math.min(cfg.maxIndexBytes, BACKUP_LIMITS.metadataBytes));
    const index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as Record<string, unknown>;
    if (index.version !== 1 || !Array.isArray(index.repositories) || !Array.isArray(index.files) || !Array.isArray(index.omissions)) throw new Error("index");
    return { state: "indexed-snapshot-not-a-source-backup", indexHash: file.hash, repositories: index.repositories.map(repo => ({ id: repo.id, head: repo.head })),
      indexedFiles: index.files.length, omissions: index.omissions.length };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "no-index", indexHash: null, repositories: [], indexedFiles: 0, omissions: 0 };
    throw new Error("备份索引说明无法核对");
  }
}

/** 单次 payload 的目录集合由选中文件闭包产生；full-output 额外保留原空目录。 */
export function backupPayloadDirectories(files: string[], all: string[], preserveEmpty: boolean): string[] {
  const directories = new Set(preserveEmpty ? all : []);
  for (const file of files) {
    const parts = file.split("/"); for (let i = 1; i < parts.length; i++) directories.add(parts.slice(0, i).join("/"));
  }
  return [...directories].sort();
}

/** 元数据配置核对，不将 config 原文放入包中。 */
export function backupConfigHash(configFile: string): string {
  const full = path.resolve(configFile), bytes = readCacheFile(path.dirname(full), path.basename(full), 1000000);
  if (fs.lstatSync(backupJoin(path.dirname(full), path.basename(full))).nlink !== 1) throw new Error("备份配置不接受硬链接");
  return hash(bytes.bytes);
}
