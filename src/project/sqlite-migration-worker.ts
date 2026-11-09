/**
 * 在新输出专属候选文件上执行 v1→v2，绝不打开原生源输出的写连接。
 * 先复制一致主库，再在事务中创建元数据，校验全行摘要和 integrity，fsync 后返回固定回执。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertCacheRoot } from "./cache-storage";
import { describeVectorData } from "./vector-database";
import { createVectorV2Metadata, vectorDatabaseVersion } from "./vector-v2";
import { vectorFile } from "./vector-database-files";

async function main(): Promise<void> {
  const parts: Buffer[] = []; let total = 0;
  for await (const raw of process.stdin) { const part = Buffer.from(raw); if ((total += part.length) > 16000) throw new Error("input-limit"); parts.push(part); }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts))) as Record<string, unknown>;
  if (!input || Object.keys(input).sort().join(",") !== "contentHash,createdAt,maxBytes,projectId,source,sourceHash,target" ||
    ![input.source, input.target].every(value => typeof value === "string" && path.isAbsolute(value)) ||
    typeof input.projectId !== "string" || typeof input.createdAt !== "string" || ![input.sourceHash, input.contentHash].every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)) ||
    !Number.isSafeInteger(input.maxBytes) || Number(input.maxBytes) < 1 || Number(input.maxBytes) > 2048000000) throw new Error("input");
  const source = input.source as string, target = input.target as string, max = Number(input.maxBytes);
  assertCacheRoot(path.dirname(source)); assertCacheRoot(path.dirname(target));
  const beforeFile = vectorFile(path.dirname(source), path.basename(source), max);
  if (beforeFile.sha256 !== input.sourceHash || fs.existsSync(target) || ["-wal", "-shm", "-journal"].some(suffix => fs.existsSync(source + suffix))) throw new Error("migration-source-not-standalone");
  fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
  if (vectorFile(path.dirname(target), path.basename(target), max).sha256 !== beforeFile.sha256) throw new Error("copy-changed");
  const db = new DatabaseSync(target, { allowExtension: false });
  try {
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;");
    if (vectorDatabaseVersion(db) !== 1 || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "delete") throw new Error("standalone-v1-required");
    const before = describeVectorData(db);
    if (before.contentHash !== input.contentHash) throw new Error("source-content-changed");
    db.exec("BEGIN IMMEDIATE;");
    try {
      createVectorV2Metadata(db, input.projectId, input.createdAt);
      const after = describeVectorData(db, input.projectId);
      if (after.contentHash !== before.contentHash || after.rows !== before.rows || JSON.stringify(after.namespaces) !== JSON.stringify(before.namespaces)) throw new Error("migration-data-changed");
      db.exec("COMMIT;");
    } catch (error) { db.exec("ROLLBACK;"); throw error; }
    describeVectorData(db, input.projectId);
  } finally { db.close(); }
  const fd = fs.openSync(target, "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  const candidate = vectorFile(path.dirname(target), path.basename(target), max);
  if (vectorFile(path.dirname(source), path.basename(source), max).sha256 !== beforeFile.sha256) throw new Error("source-changed");
  process.stdout.write(JSON.stringify({ version: 1, status: "complete", userVersion: 2, contentHash: input.contentHash, sha256: candidate.sha256 }) + "\n");
}

if (require.main === module) main().catch(() => {
  process.stderr.write("SQLite 副本迁移失败：格式、身份、容量或数据保留未通过，候选现场已保留。\n"); process.exitCode = 2;
});
