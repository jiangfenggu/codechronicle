/**
 * 备份专用文件边界：逐项枚举、流式摘要/复制、独占创建；保留普通 .git 文件但绝不跟随链接。
 * 不放宽既有 safeJoin 对 .git 的限制：只有本模块的验证副本路径能进入私有 Git 存储。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { assertCacheRoot } from "./cache-storage";
import { hash, isWithin, relativePath } from "./paths";
import { taskSignal } from "../cancellation";
import type { BackupExclusion, BackupFile } from "./project-backup-types";

export const BACKUP_LIMITS = Object.freeze({ entries: 100000, bytes: 2048000000, metadataBytes: 32000000, timeoutMs: 300000 });
export const BACKUP_LOCKS = Object.freeze([".project.lock", ".project.lock.recovery", ".service-transition.lock", ".service-transition.lock.recovery",
  "service-jobs/.service.lock", "service-jobs/.service.lock.recovery", ".vector-database.lock", ".vector-database.lock.recovery"]);

/** 清单必须使用与系统语言无关的二进制顺序；否则同一包换一台主机可能无法核对。 */
export const backupOrder = (left: string, right: string): number => left < right ? -1 : left > right ? 1 : 0;

/** 一次操作共享预算；plan/run/inspect 各有自己的新预算，而不是每文件拥有全部总量。 */
export class BackupBudget {
  bytes = 0;
  readonly started = performance.now();
  constructor(readonly signal: AbortSignal | undefined = taskSignal()) {}
  check(): void {
    this.signal?.throwIfAborted();
    if (performance.now() - this.started > BACKUP_LIMITS.timeoutMs) throw new Error("备份操作超过时间预算");
  }
  read(bytes: number): void {
    this.check(); this.bytes += bytes;
    if (!Number.isSafeInteger(this.bytes) || this.bytes > BACKUP_LIMITS.bytes * 4) throw new Error("备份累计读取超出预算");
  }
}

/** 文件路径必须可移植；.git 只允许出现在已有 reviews/workspace 副本，不能输入任意元数据路径。 */
export function backupRelative(relative: string): string {
  if (typeof relative !== "string") throw new Error("备份相对路径无效");
  if (relative.split("/").some(part => part.toLowerCase() === ".git")) {
    if (!/^reviews\/[^/]+\/workspace\/[^/]+\/\.git(?:\/|$)/.test(relative)) throw new Error("备份只允许验证副本内的私有 Git 路径");
    relativePath(relative.split("/").map(part => part === ".git" ? "git-private" : part).join("/"));
    // Git 外部对象/工作区指针无法由本包自包含恢复，明确拒绝而不是读取包外路径。
    if (/\/\.git\/(?:objects\/info\/(?:alternates|http-alternates)|commondir|gitdir)$/.test(relative)) throw new Error("备份不支持引用外部对象的 Git 私有存储");
  } else relativePath(relative);
  return relative;
}

export function backupJoin(root: string, relative: string): string {
  backupRelative(relative); assertCacheRoot(root);
  let full = path.resolve(root);
  for (const part of relative.split("/")) {
    full = path.join(full, part);
    try { if (fs.lstatSync(full).isSymbolicLink()) throw new Error("备份路径拒绝符号链接或 junction"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  return full;
}

/** 新产物不能嵌套源、工具或另一个产物；使用绝对路径核对，拒绝任一方向的包含。 */
export function newBackupDirectory(output: string, forbidden: readonly string[]): string {
  const directory = path.resolve(output); assertCacheRoot(directory);
  if (fs.existsSync(directory) || forbidden.some(root => isWithin(path.resolve(root), directory) || isWithin(directory, path.resolve(root)))) {
    throw new Error("备份/恢复输出必须是独立新目录，不能覆盖或包含源码、原输出和输入产物");
  }
  return directory;
}

/**
 * 独占创建最后一级目录，避免检查“尚不存在”之后另一个进程创建目标时被合并写入。
 * 父目录可自动创建；目标本身存在即失败，且不会删除或接管其他进程的内容。
 */
export function createBackupDirectory(directory: string): void {
  assertCacheRoot(directory);
  if (fs.existsSync(directory)) throw new Error("备份目标目录已存在；不会接管其他进程或旧失败现场");
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  assertCacheRoot(path.dirname(directory));
  fs.mkdirSync(directory, { mode: 0o700 });
}

/** 摘要和复制采用同一次打开的只读句柄，并核对前后身份、大小、模式和时间。 */
export function transferBackupFile(root: string, relative: string, budget: BackupBudget, destination?: string): BackupFile {
  budget.check();
  const target = backupJoin(root, relative), before = fs.lstatSync(target, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(BACKUP_LIMITS.bytes)) throw new Error("备份文件类型、链接或容量无效");
  const same = (stat: fs.BigIntStats) => stat.isFile() && stat.dev === before.dev && stat.ino === before.ino && stat.size === before.size &&
    stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs && stat.mode === before.mode && stat.nlink === 1n;
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  let out: number | undefined;
  try {
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw new Error("备份文件打开期间变化");
    if (destination !== undefined) {
      const dest = backupJoin(destination, relative); fs.mkdirSync(path.dirname(dest), { recursive: true });
      backupJoin(destination, relative); out = fs.openSync(dest, "wx", Number(before.mode & 0o777n));
    }
    const digest = createHash("sha256"), buffer = Buffer.alloc(65536); let copied = 0;
    while (copied < Number(before.size)) {
      budget.check();
      const size = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - copied), null);
      if (!size) throw new Error("备份读取提前结束"); budget.read(size); digest.update(buffer.subarray(0, size));
      if (out !== undefined) {
        let written = 0;
        while (written < size) { const n = fs.writeSync(out, buffer, written, size - written); if (!n) throw new Error("备份写入未完成"); written += n; }
      }
      copied += size;
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(backupJoin(root, relative), { bigint: true }))) throw new Error("备份读取期间来源变化");
    if (out !== undefined) { fs.fchmodSync(out, Number(before.mode & 0o777n)); fs.fsyncSync(out); }
    return { path: relative, bytes: copied, sha256: digest.digest("hex"), mode: Number(before.mode & 0o777n) };
  } finally { fs.closeSync(fd); if (out !== undefined) fs.closeSync(out); }
}

/** 不打开数据库；main/wal 原字节纳入封存基线，SHM 是进程协调数据只记录排除。 */
function inventoryBackupCore(root: string, budget: BackupBudget, compactionGuardId?: string) {
  assertCacheRoot(root);
  if (!fs.existsSync(root)) throw new Error("备份原输出目录不存在");
  const files: BackupFile[] = [], directories: string[] = [], exclusions: BackupExclusion[] = [], pending = [""];
  const aliases = new Set<string>(); let entries = 0, bytes = 0;
  while (pending.length) {
    budget.check(); const parent = pending.pop()!, full = parent ? backupJoin(root, parent) : root;
    const handle = fs.opendirSync(full);
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        budget.check(); if (++entries > BACKUP_LIMITS.entries) throw new Error("备份目录项超出预算");
        const relative = parent ? `${parent}/${entry.name}` : entry.name;
        // 仅紧凑化恢复守卫使用：本操作双链接和正式库由安装状态机核验；这里核对其余已封存保护资料。
        // 普通备份永远不传此参数，不允许通过跳过内容来宣称完整备份。
        if (compactionGuardId && (relative === `maintenance/sqlite-compaction-plans/${compactionGuardId}.json` ||
            relative === `maintenance/sqlite-compactions/${compactionGuardId}` || /^rag\/vectors\.sqlite(?:-wal|-shm)?$/.test(relative))) continue;
        if (aliases.has(relative.toLowerCase())) throw new Error("备份路径有大小写碰撞"); aliases.add(relative.toLowerCase());
        const stat = fs.lstatSync(backupJoin(root, relative));
        if (BACKUP_LOCKS.includes(relative)) {
          if (!stat.isFile() || stat.nlink !== 1) throw new Error("备份排除项不是普通锁文件");
          exclusions.push({ path: relative, reason: "process-lock" }); continue;
        }
        if (stat.isDirectory()) { directories.push(relative); pending.push(relative); continue; }
        if (!stat.isFile() || stat.nlink !== 1 || /\/\.git$/.test(relative)) throw new Error("备份拒绝链接、设备或外部 Git 指针");
        if (/\.(?:sqlite|db)(?:-wal|-shm|-journal)?$/i.test(relative) && !/^rag\/vectors\.sqlite(?:-wal|-shm)?$/.test(relative) && !/^maintenance\/sqlite-compactions\/[a-f0-9]{32}\/(candidate|original)\.sqlite$/.test(relative) && !/^maintenance\/namespace-isolations\/[a-f0-9]{32}\/isolation\.sqlite$/.test(relative)) throw new Error("备份遇到尚未支持的数据库文件");
        if (relative === "rag/vectors.sqlite-shm") { exclusions.push({ path: relative, reason: "sqlite-sidecar" }); continue; }
        const file = transferBackupFile(root, relative, budget); bytes += file.bytes;
        if (bytes > BACKUP_LIMITS.bytes) throw new Error("备份总字节超过预算"); files.push(file);
      }
    } finally { handle.closeSync(); }
  }
  files.sort((a, b) => backupOrder(a.path, b.path)); directories.sort(backupOrder); exclusions.sort((a, b) => backupOrder(a.path, b.path));
  if (files.some(file => file.path === "rag/vectors.sqlite-wal") && !files.some(file => file.path === "rag/vectors.sqlite")) throw new Error("备份发现孤立 WAL");
  return { files, directories, exclusions, snapshotHash: hash(JSON.stringify([files, directories])) };
}

/** 原完整备份入口不接受跳过规则，保持全部原生文件检查。 */
export function inventoryBackup(root: string, budget: BackupBudget) { return inventoryBackupCore(root, budget); }

/**
 * 安装恢复的只读守卫，不能作为备份清单使用。操作自身先由日志/物理状态机核验，
 * 剩余文件逐字节匹配原计划的完整保护集合；同协议+同材料才能沿用此前闭包证明。
 */
export function inventoryCompactionGuard(root: string, id: string, budget: BackupBudget) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("compaction-guard-id");
  return inventoryBackupCore(root, budget, id).files;
}

/** 元数据独占写并 fsync，manifest 最后调用；没有最后清单的包一直保持未完成。 */
export function writeBackupJson(root: string, relative: string, value: unknown): string {
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text) > BACKUP_LIMITS.metadataBytes) throw new Error("备份元数据超出预算");
  const file = backupJoin(root, relative); fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, "wx", 0o600);
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return hash(text);
}

/** 严格 UTF-8 元数据读取，同时验证期望摘要；不把 JSON 错误原文泄露到日志。 */
export function readBackupJson(root: string, relative: string, expectedHash?: string) {
  if (fs.lstatSync(backupJoin(root, relative)).size > BACKUP_LIMITS.metadataBytes) throw new Error("备份元数据容量超限");
  const record = transferBackupFile(root, relative, new BackupBudget());
  if (record.bytes > BACKUP_LIMITS.metadataBytes || expectedHash !== undefined && record.sha256 !== expectedHash) throw new Error("备份元数据容量或摘要不符");
  const fd = fs.openSync(backupJoin(root, relative), "r");
  try {
    const bytes = Buffer.alloc(record.bytes); let offset = 0;
    while (offset < bytes.length) { const n = fs.readSync(fd, bytes, offset, bytes.length - offset, null); if (!n) break; offset += n; }
    if (offset !== bytes.length || hash(bytes) !== record.sha256) throw new Error("changed");
    return { value: JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)) as unknown, sha256: record.sha256, bytes };
  } catch { throw new Error("备份元数据格式无效或读取期间变化"); }
  finally { fs.closeSync(fd); }
}
