/**
 * 原生向量库的固定 schema 校验与连接互斥。
 * 备份和维护共用同一校验器；未知表、触发器、列约束均不能被当作已知 v1/v2。
 * 向量任务从读取缓存到写回完成一直持有独立锁，避免网络等待期间被维护器接管。
 */
import * as fs from "node:fs";
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { acquireLock } from "./lock";
import { assertCacheRoot } from "./cache-storage";
import { hash, safeJoin } from "./paths";
import { assertWritableStorage } from "./storage-compatibility";
import { validateVectorMetadata, vectorDatabaseVersion } from "./vector-v2";

export const VECTOR_DATABASE_LOCK = ".vector-database.lock";

/** 固定加锁顺序：服务切换门 → 项目锁 → 向量锁；普通向量任务仅持最后一个。 */
export function acquireVectorDatabase(output: string): () => void {
  assertWritableStorage(output); assertCacheRoot(output);
  fs.mkdirSync(output, { recursive: true });
  return acquireLock(safeJoin(output, VECTOR_DATABASE_LOCK));
}

/**
 * 复核 v1/v2 schema；checkIntegrity=false 用于普通向量打开，避免每次查询都全库扫描。
 * @returns 实际 schema 和列定义的稳定摘要。
 * @throws 版本、schema、默认值、主键或完整性未知时拒绝，错误不包含数据正文。
 */
export function validateVectorSchema(db: DatabaseSync, checkIntegrity = true, expectedProject?: string): string {
  const version = vectorDatabaseVersion(db);
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all();
  if (schema.length !== (version === 1 ? 2 : 6) || !schema.some(row => row.type === "table" && row.name === "vectors" && row.tbl_name === "vectors") ||
    !schema.some(row => row.type === "index" && row.name === "sqlite_autoindex_vectors_1" && row.tbl_name === "vectors" && row.sql === null)) throw new Error("unsupported-schema");
  const columns = db.prepare("PRAGMA table_xinfo(vectors)").all();
  const names = ["namespace", "id", "input_hash", "file", "file_hash", "start_line", "end_line", "dimensions", "vector"];
  const types = ["TEXT", "TEXT", "TEXT", "TEXT", "TEXT", "INTEGER", "INTEGER", "INTEGER", "BLOB"];
  if (columns.length !== names.length || columns.some((row, i) => row.name !== names[i] || row.type !== types[i] || row.hidden !== 0 ||
    row.notnull !== 1 || row.dflt_value !== null || row.pk !== (i < 2 ? i + 1 : 0))) throw new Error("unsupported-columns");
  // table_xinfo 不覆盖 CHECK、COLLATE 等约束；规范化 SQL 后仍只接受原生生产者的语句。
  const sql = String(schema.find(row => row.type === "table" && row.name === "vectors")!.sql).replace(/\s+/g, "").toUpperCase();
  const expected = "CREATETABLEVECTORS(NAMESPACETEXTNOTNULL,IDTEXTNOTNULL,INPUT_HASHTEXTNOTNULL,FILETEXTNOTNULL,FILE_HASHTEXTNOTNULL,START_LINEINTEGERNOTNULL,END_LINEINTEGERNOTNULL,DIMENSIONSINTEGERNOTNULL,VECTORBLOBNOTNULL,PRIMARYKEY(NAMESPACE,ID))";
  if (sql !== expected) throw new Error("unsupported-constraints");
  if (version === 2) validateVectorMetadata(db, expectedProject, checkIntegrity);
  if (checkIntegrity && Object.values(db.prepare("PRAGMA integrity_check(1)").get() ?? {})[0] !== "ok") throw new Error("integrity-failed");
  return hash(JSON.stringify([schema, columns]));
}

/**
 * 按主键流式摘要所有行。只保留摘要和 namespace 计数，不保存源码或向量正文。
 * 每行先写入长度前缀，避免字符串和 BLOB 拼接边界产生相同摘要输入。
 */
export function describeVectorData(db: DatabaseSync, expectedProject?: string) {
  const schemaHash = validateVectorSchema(db, true, expectedProject), digest = createHash("sha256");
  const namespaces = new Map<string, { rows: number; dimensions: Set<number> }>();
  let rows = 0;
  for (const row of db.prepare("SELECT * FROM vectors ORDER BY namespace,id").iterate()) {
    if (++rows > 1000000 || typeof row.namespace !== "string" || !row.namespace || row.namespace.length > 512 ||
      ![row.id, row.input_hash, row.file, row.file_hash].every(value => typeof value === "string" && value.length <= 32768) ||
      ![row.start_line, row.end_line].every(value => Number.isSafeInteger(value) && (value as number) >= 1) || Number(row.end_line) < Number(row.start_line) ||
      typeof row.dimensions !== "number" || !Number.isSafeInteger(row.dimensions) || row.dimensions < 1 || row.dimensions > 8192 ||
      !(row.vector instanceof Uint8Array) || row.vector.length !== row.dimensions * 4) throw new Error("invalid-vector-row");
    const vector = Buffer.from(row.vector), metadata = Buffer.from(JSON.stringify([row.namespace, row.id, row.input_hash, row.file,
      row.file_hash, row.start_line, row.end_line, row.dimensions]));
    for (let i = 0; i < vector.length; i += 4) if (!Number.isFinite(vector.readFloatLE(i))) throw new Error("invalid-vector-number");
    const size = Buffer.alloc(8); size.writeUInt32LE(metadata.length); size.writeUInt32LE(vector.length, 4);
    digest.update(size).update(metadata).update(vector);
    const entry = namespaces.get(row.namespace) ?? { rows: 0, dimensions: new Set<number>() };
    entry.rows++; entry.dimensions.add(row.dimensions); namespaces.set(row.namespace, entry);
    if (namespaces.size > 10000 || entry.dimensions.size > 32) throw new Error("namespace-budget");
  }
  // v2 元数据独立摘要；数据迁移比较只看原向量行，checkpoint 还必须保证归属信息未变。
  const metadata = vectorDatabaseVersion(db) === 2 ? { metadataHash: hash(JSON.stringify([
    db.prepare("SELECT * FROM metadata ORDER BY project_id").all(), db.prepare("SELECT * FROM namespaces ORDER BY namespace").all()
  ])) } : {};
  return { schemaHash, contentHash: digest.digest("hex"), ...metadata, rows,
    namespaces: [...namespaces].map(([namespace, entry]) => ({ namespace, rows: entry.rows, dimensions: [...entry.dimensions].sort((a, b) => a - b) })) };
}
