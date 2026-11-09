/**
 * 有界只读容量扫描。目录枚举、内容读取和复核分别计量，不通过 SQLite 连接读取活动数据库。
 * 大文件逐块摘要，内存不随数据库/缓存体积增长；未知路径与链接只报告，绝不跟随或修复。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { relativePath, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import type { StorageCategory, StorageFile, StorageInspectionConfig } from "./storage-types";

/** 供扫描和保护闭包共享的实际读取预算；只有使用方显式读取才扣减。 */
export class StorageReadBudget {
  readBytes = 0;
  readonly started = performance.now();
  constructor(readonly config: StorageInspectionConfig) {}

  /** 截止时间使用单调时钟，不受用户调整电脑时间影响。 */
  check(): void {
    if (performance.now() - this.started > this.config.timeoutMs) throw new Error("scan-timeout");
  }

  /** 原子式预检并扣除将读取的字节；失败后的读取成本也不退还。 */
  charge(bytes: number): void {
    this.check();
    if (!Number.isSafeInteger(bytes) || bytes < 0 || this.readBytes + bytes > this.config.maxReadBytes) throw new Error("read-budget-exhausted");
    this.readBytes += bytes;
  }
}

export interface StorageInventory {
  files: StorageFile[];
  metadata: Map<string, string>;
  enumerationComplete: boolean;
  contentComplete: boolean;
  blockers: string[];
}

/** 路径分类只决定保守保护，不能单凭目录位置授予 managed 所有权。 */
export function storageCategory(relative: string): StorageCategory {
  if(relative.startsWith("service-candidate-commands/"))return "run";
  if(relative.startsWith("evolution/generation-runs/"))return "governance";
  if (/^evolution\/candidate-(bundles|imports)\//.test(relative)) return "governance";
  if(relative.startsWith("storage/memory-upgrades/"))return "governance";
  if(relative.startsWith("evolution/commit-triggers/"))return "governance";
  if(relative.startsWith("knowledge/semantic-memory-reviews/"))return "authority";
  if(relative.startsWith("evolution/semantic-conversions/"))return "governance";
  if(relative.startsWith("evolution/semantic-analyses/"))return "governance";
  if(relative.startsWith("evolution/term-candidates/"))return "governance";
  if(relative.startsWith("knowledge/evolution-relations/"))return "authority";
  if(relative.startsWith("evolution/relation-conversions/"))return "governance";
  if(relative.startsWith("knowledge/evolution-reviews/"))return "authority";
  if(relative.startsWith("evolution/conversions/"))return "governance";
  if(relative.startsWith("service-evolution-commands/"))return "run";
  if(relative.startsWith("service-relation-commands/"))return "run";
  if(relative.startsWith("service-term-commands/"))return "run";
  if(/^evolution\/analyses\/[a-f0-9-]{36}\/(start|failure)\.json$/.test(relative)||/^evolution\/(latest|last-attempt)\.json$/.test(relative))return "governance";
  if (relative === "answer.md" || relative === "understanding.md") return "run";
  if (relative === "storage-compatibility.json") return "authority";
  // 构建尝试及失败日志属于操作历史；没有最终 manifest 也不能由派生目录规则丢弃。
  if (/^contracts\/[a-f0-9]{64}\/[a-f0-9-]{36}\/(start|failure)\.json$/.test(relative)) return "governance";
  if (/\.(sqlite|db)(-wal|-shm)?$/i.test(relative)) return "database";
  if (/^(maintenance|storage\/(artifacts|restores|migrations)|knowledge\/maintenance|knowledge\/evolution-reviews)\//.test(relative)) return "governance";
  if (/^knowledge\/(project-identity|domain|experiences|engineering-events|terms)\.json$/.test(relative) || relative === "curated.md") return "authority";
  if (/^knowledge\//.test(relative) || ["index.json", "knowledge.md", "knowledge-status.json", "omissions.json"].includes(relative)) return "evidence";
  if (/^(runs|reviews|audits|sync|service-jobs|service-commands|service-submissions)\//.test(relative) || /^latest-[^/]+\.json$/.test(relative)) return "run";
  if (/^(rag|graph|contracts|evolution)\//.test(relative)) return "derived";
  return "unknown";
}

/** 物理身份和变更时间都进入扫描指纹，忽略读取可能更新的 atime。 */
const metadata = (stat: fs.BigIntStats) => JSON.stringify([String(stat.dev), String(stat.ino), String(stat.mode), String(stat.size),
  String(stat.nlink), String(stat.mtimeNs), String(stat.ctimeNs)]);

/**
 * 枚举固定输出树，不一次性 readdir 巨大目录，不跟随 symlink/junction。
 * @param root 已由应用确认与源码分离的输出路径。
 * @param budget 与内容解析共享的时间和字节限制。
 * @param withHashes 首轮计算普通文件摘要，复核轮只检查目录项及元数据。
 * @returns 即使预算耗尽也保留已枚举项和明确 incomplete 原因。
 */
export function inventoryStorage(root: string, budget: StorageReadBudget, withHashes: boolean): StorageInventory {
  assertCacheRoot(root);
  const result: StorageInventory = { files: [], metadata: new Map(), enumerationComplete: true, contentComplete: true, blockers: [] };
  if (!fs.existsSync(root)) { result.metadata.set("", "missing"); return result; }
  result.metadata.set("", metadata(fs.lstatSync(root, { bigint: true })));
  const aliases = new Set<string>(), pending = [""];
  let entries = 0;
  try {
    while (pending.length) {
      budget.check();
      const parent = pending.pop()!, directory = parent ? safeJoin(root, parent) : root;
      const handle = fs.opendirSync(directory);
      try {
        for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
          budget.check();
          if (++entries > budget.config.maxEntries) throw new Error("entry-budget-exhausted");
          const relative = parent ? `${parent}/${entry.name}` : entry.name;
          const category = storageCategory(relative);
          const row: StorageFile = { path: relative, kind: "unreadable", category, bytes: null, allocatedBytes: null,
            physicalId: null, links: null, sha256: null, ownership: "unmanaged", producer: null, protected: true, reasons: [] };
          result.files.push(row);
          try {
            // .git 作为验证副本的私有目录整体保留，既不当普通缓存扫描，也不假装已统计其内部容量。
            if (entry.name.toLowerCase() === ".git") throw new Error("opaque-git-storage");
            relativePath(relative);
            if (aliases.has(relative.toLowerCase())) throw new Error("case-alias");
            aliases.add(relative.toLowerCase());
            const full = path.join(directory, entry.name), stat = fs.lstatSync(full, { bigint: true });
            result.metadata.set(relative, metadata(stat));
            row.links = Number(stat.nlink);
            row.physicalId = stat.ino !== 0n ? `${stat.dev}:${stat.ino}` : null;
            if (stat.isSymbolicLink()) { row.kind = "link"; throw new Error("link-not-followed"); }
            if (stat.isDirectory()) { row.kind = "directory"; pending.push(relative); continue; }
            if (!stat.isFile()) { row.kind = "special"; throw new Error("special-file"); }
            row.kind = "file";
            if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("file-size-overflow");
            row.bytes = Number(stat.size);
            // Windows 的 blocks 不能作为稳定的实际分配证据；保持 null，不由逻辑字节推算物理占用。
            row.allocatedBytes = process.platform !== "win32" && typeof stat.blocks === "bigint" ? Number(stat.blocks * 512n) : null;
            row.reasons.push(category === "derived" ? "ownership-not-established" : "retained-by-category");
            if (stat.nlink > 1n) row.reasons.push("hardlink-protected");
            if (category === "database") { row.reasons.push("database-not-opened"); continue; }
            if (withHashes) row.sha256 = hashStorageFile(root, relative, stat, budget);
          } catch (error) {
            const reason = error instanceof Error && /^[a-z][a-z-]+$/.test(error.message) ? error.message : "entry-unreadable-or-changed";
            row.reasons.push(reason); result.blockers.push(`${reason}:${relative}`);
            result.contentComplete = false;
            if (row.kind !== "file") result.enumerationComplete = false;
            if (["scan-timeout", "read-budget-exhausted"].includes(reason)) throw error;
          }
        }
      } finally { handle.closeSync(); }
    }
  } catch (error) {
    result.enumerationComplete = false; result.contentComplete = false;
    const reason = error instanceof Error && /^[a-z][a-z-]+$/.test(error.message) ? error.message : "inventory-incomplete";
    result.blockers.push(reason);
  }
  result.files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return result;
}

/** 分块 SHA-256 与前后 fstat/lstat 复核；读取大文件不会分配同等大小 Buffer。 */
function hashStorageFile(root: string, relative: string, before: fs.BigIntStats, budget: StorageReadBudget): string {
  const target = safeJoin(root, relative);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (metadata(fs.fstatSync(fd, { bigint: true })) !== metadata(before)) throw new Error("file-changed-before-read");
    const digest = createHash("sha256"), buffer = Buffer.alloc(65536);
    let total = 0;
    while (true) {
      budget.check();
      // 只读首轮声明的长度，随后用 fstat 检查增长；不为探测 EOF 超出本轮字节预算。
      const wanted = Math.min(buffer.length, Number(before.size) - total);
      if (wanted === 0) break;
      const remaining = budget.config.maxReadBytes - budget.readBytes;
      if (remaining < wanted) throw new Error("read-budget-exhausted");
      const size = fs.readSync(fd, buffer, 0, wanted, null);
      budget.charge(size);
      if (!size) break;
      total += size; digest.update(buffer.subarray(0, size));
    }
    if (total !== Number(before.size) || metadata(fs.fstatSync(fd, { bigint: true })) !== metadata(before) ||
      metadata(fs.lstatSync(safeJoin(root, relative), { bigint: true })) !== metadata(before)) throw new Error("file-changed-during-read");
    return digest.digest("hex");
  } finally { fs.closeSync(fd); }
}

/** 给固定格式读取器提供有界正文，重读字节计入同一预算，并与首轮摘要比对。 */
export function readStorageBody(root: string, file: StorageFile, budget: StorageReadBudget, limit = 16000000): Buffer {
  if (file.kind !== "file" || file.bytes === null || file.sha256 === null || file.bytes > limit || file.category === "database") throw new Error("body-not-readable");
  budget.charge(file.bytes);
  const bytes = readCacheFile(root, file.path, Math.min(file.bytes, limit)).bytes;
  if (bytes.length !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== file.sha256) throw new Error("body-changed");
  return bytes;
}
