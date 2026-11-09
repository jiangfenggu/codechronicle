/**
 * 固定 SQLite 检查/维护助手。主进程通过有界 stdin JSON 传参，不允许传入 SQL 或脚本。
 * SQLite 同步操作留在子进程中，父进程才能在完整性检查阻塞时取消/超时并保留日志。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { safeJoin } from "./paths";
import { describeVectorData } from "./vector-database";
import { vectorFiles, sameVectorFiles, prepareVectorRead } from "./vector-database-files";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { vectorDatabaseVersion } from "./vector-v2";
import { backupIdentity } from "./project-backup-snapshot";

async function main(): Promise<void> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const value of process.stdin) {
    const part = Buffer.from(value); size += part.length;
    if (size > 1000000) throw new Error("input-limit"); chunks.push(part);
  }
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as Record<string, unknown>;
  if (!raw || Object.keys(raw).sort().join(",") !== "action,expected,maxBytes,output" || typeof raw.output !== "string" || !path.isAbsolute(raw.output) ||
    !["inspect", "checkpoint"].includes(String(raw.action)) || !Number.isSafeInteger(raw.maxBytes) ||
    (raw.maxBytes as number) < 1 || (raw.maxBytes as number) > 2048000000) throw new Error("input");
  const root = raw.output, maxBytes = raw.maxBytes as number, write = raw.action === "checkpoint";
  const expected = raw.expected === null ? null : parseVectorSnapshot(raw.expected);
  if (write && !expected) throw new Error("missing-expected");
  const files = vectorFiles(root, maxBytes);
  if (expected && !sameVectorFiles(files, expected)) throw new Error("stale-files");
  const source = safeJoin(root, "rag/vectors.sqlite");
  // SQLite 即使 readOnly 也可能为“WAL 模式但当前没有 WAL”的库创建协调文件。
  // 此时仅复制主库到父进程专属临时目录并检查该副本；非空 WAL 仍必须读取原事务快照。
  // 前后复核原主库和 WAL，不能用 immutable 参数绕过已提交 WAL。
  const prepared = write ? null : prepareVectorRead(root, process.cwd(), maxBytes);
  const copy = prepared?.copied ? prepared.file : null;
  const db = new DatabaseSync(copy ?? source, { readOnly: !write && !copy, allowExtension: false });
  let data: ReturnType<typeof describeVectorData>;
  let userVersion: 1 | 2;
  let checkpoint: { busy: number; logFrames: number; checkpointedFrames: number } | null = null;
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;");
    if (copy) db.prepare("PRAGMA journal_mode=DELETE").get();
    if (!write) db.exec("PRAGMA query_only=ON;");
    db.exec("BEGIN;");
    try {
      userVersion = vectorDatabaseVersion(db);
      data = describeVectorData(db, userVersion === 2 ? backupIdentity(root) : undefined);
    } finally { db.exec("ROLLBACK"); }
    if (expected) {
      const current = vectorFiles(root, maxBytes);
      // 写连接可能创建空 WAL；只有原本没有已提交 WAL 且逻辑内容相同才允许这个差别。
      const comparable = write && !expected.wal.exists && current.wal.bytes === 0 ? { ...current, wal: expected.wal } : current;
      if (data.contentHash !== expected.contentHash || data.schemaHash !== expected.schemaHash || data.metadataHash !== expected.metadataHash || !sameVectorFiles(comparable, expected)) throw new Error("stale-database");
    }
    if (write) {
      if (db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") throw new Error("wal-mode-required");
      // 必须在事务外 checkpoint；busy 可能已回写部分页，因此失败也不能自动重放。
      const row = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()!;
      checkpoint = { busy: Number(row.busy), logFrames: Number(row.log), checkpointedFrames: Number(row.checkpointed) };
      if (checkpoint.busy !== 0 || checkpoint.logFrames !== 0 || checkpoint.checkpointedFrames !== 0) {
        process.stdout.write(JSON.stringify({ version: 1, status: "busy", snapshot: null, checkpoint }) + "\n");
        return; // finally 仍关闭连接，但不能把可能发生的部分回写标为成功。
      }
      db.exec("BEGIN;");
      try {
        const after = describeVectorData(db);
        if (JSON.stringify(after) !== JSON.stringify(data)) throw new Error("data-changed");
      } finally { db.exec("ROLLBACK"); }
    }
  } finally {
    db.close();
    // copy 只可能是本助手独占创建的这个普通文件；其他失败资料留给父进程保留。
    if (copy) fs.unlinkSync(copy);
  }
  const afterFiles = vectorFiles(root, maxBytes);
  if (!write && !sameVectorFiles(files, afterFiles)) throw new Error("inspect-changed");
  if (write) {
    const fd = fs.openSync(safeJoin(root, "rag/vectors.sqlite"), "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (afterFiles.wal.bytes !== 0) throw new Error("wal-changed-after-close");
  }
  const snapshot = parseVectorSnapshot({ ...afterFiles, ...data, userVersion, integrity: "ok" });
  process.stdout.write(JSON.stringify({ version: 1, status: "complete", snapshot, checkpoint }) + "\n");
}

if (require.main === module) main().catch(() => {
  process.stderr.write("SQLite 检查或维护失败：版本、边界、完整性、忙连接或资料当前性未通过。\n");
  process.exitCode = 2;
});
