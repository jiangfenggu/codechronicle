/**
 * 固定 SQLite 备份助手。子进程让主进程能在超时或取消时终止阻塞的 SQLite 检查。
 * 只接收主控给出的一个源库和独占目标文件，不读取模型、源码或任何待执行 SQL。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { assertCacheRoot } from "./cache-storage";

import { validateVectorSchema } from "./vector-database";
import { prepareVectorRead, sameVectorFiles, vectorFiles } from "./vector-database-files";
import { vectorDatabaseVersion } from "./vector-v2";
import { backupIdentity } from "./project-backup-snapshot";

async function main(): Promise<void> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const value of process.stdin) { const part = Buffer.from(value); size += part.length; if (size > 16000) throw new Error("input-limit"); chunks.push(part); }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))) as { source: string; target: string; maxBytes: number };
  if (!input || Object.keys(input).sort().join(",") !== "maxBytes,source,target" || !path.isAbsolute(input.source) || !path.isAbsolute(input.target) ||
    !Number.isSafeInteger(input.maxBytes) || input.maxBytes < 1 || input.maxBytes > 2048000000 || input.source === input.target) throw new Error("input");
  assertCacheRoot(path.dirname(input.source)); assertCacheRoot(path.dirname(input.target));
  const stat = fs.lstatSync(input.source);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || fs.existsSync(input.target)) throw new Error("file-boundary");
  if (path.basename(input.source) !== "vectors.sqlite" || path.basename(path.dirname(input.source)) !== "rag") throw new Error("source-boundary");
  const root = path.dirname(path.dirname(input.source)), prepared = prepareVectorRead(root, process.cwd(), input.maxBytes);
  const source = new DatabaseSync(prepared.file, { readOnly: !prepared.copied, allowExtension: false });
  let version: 1 | 2;
  const projectId = backupIdentity(root);
  try {
    // 仅独占临时副本允许修改 journal_mode；原生主库与 WAL 始终保持原字节。
    if (prepared.copied) source.prepare("PRAGMA journal_mode=DELETE").get();
    source.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN;");
    version = vectorDatabaseVersion(source); validateVectorSchema(source, true, projectId);
    const pages = Number(source.prepare("PRAGMA page_count").get()?.page_count), pageSize = Number(source.prepare("PRAGMA page_size").get()?.page_size);
    if (!Number.isSafeInteger(pages * pageSize) || pages * pageSize > input.maxBytes) throw new Error("database-capacity");
    // Node 的 backup API 读取包含已提交 WAL 的同一事务快照，不是仅复制主库文件。
    await backup(source, input.target, { rate: 64 });
    source.exec("ROLLBACK");
  } finally { source.close(); if (prepared.copied) fs.unlinkSync(prepared.file); }
  if (!sameVectorFiles(prepared.files, vectorFiles(root, input.maxBytes))) throw new Error("source-changed");
  const target = new DatabaseSync(input.target, { allowExtension: false });
  try {
    target.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;");
    target.prepare("PRAGMA journal_mode=DELETE").get(); validateVectorSchema(target, true, projectId);
  } finally { target.close(); }
  // Windows 不允许 fsync 只读句柄；这里只重新打开本助手新建的目标，源库始终 readOnly。
  const file = fs.openSync(input.target, "r+"); try { fs.fsyncSync(file); } finally { fs.closeSync(file); }
  process.stdout.write(JSON.stringify({ version: 1, status: "complete", userVersion: version }) + "\n");
}

if (require.main === module) main().catch(() => {
  process.stderr.write("SQLite 一致备份失败：格式、连接、容量或文件边界未通过；原始库未修改。\n"); process.exitCode = 2;
});
