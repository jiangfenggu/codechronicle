/** 原生源码向量查询；全任务持向量互斥锁，确保维护期间不打开连接或发送待写回请求。 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { legacySourceVectorNamespace, sourceVectorIdentity, type SourceVectorReceipt } from "./vector-namespace-identity";
export { VECTOR_VERSION } from "./vector-namespace-identity";
import { embedTexts } from "./embeddings";
import { chunkEmbeddingText } from "./context";
import { hash, safeJoin } from "./paths";
import type { SourceChunk } from "./chunks";
import type { ProjectConfig } from "./types";
import { assertWritableStorage, COMPATIBILITY_FILE, parseStorageCompatibilityMarker } from "./storage-compatibility";
import { acquireVectorDatabase, validateVectorSchema } from "./vector-database";
import { assertVectorFileBoundaries } from "./vector-database-files";
import { backupIdentity } from "./project-backup-snapshot";
import { createVectorV2Metadata, syncVectorNamespace, vectorDatabaseVersion } from "./vector-v2";
import { readCacheFile } from "./cache-storage";


function database(cfg: ProjectConfig): DatabaseSync {
  assertWritableStorage(cfg.output, cfg.projectId);
  let requiredVersion: number | undefined;
  try { requiredVersion = parseStorageCompatibilityMarker(JSON.parse(readCacheFile(cfg.output, COMPATIBILITY_FILE, 16000).bytes.toString("utf8"))).formats["vector-sqlite"]; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  const file = safeJoin(cfg.output, "rag/vectors.sqlite"); fs.mkdirSync(path.dirname(file), { recursive: true });
  // 已存在的库及 sidecar 必须是本输出普通文件；不能通过硬链接写到另一个项目。
  assertVectorFileBoundaries(cfg.output);
  let db: DatabaseSync;
  try {
    const sqlite = require("node:sqlite") as typeof import("node:sqlite");
    db = new sqlite.DatabaseSync(file, { allowExtension: false });
  } catch { throw new Error("无法打开本地向量数据库，需要支持node:sqlite的Node.js（建议22.13+）；请检查输出目录或派生数据库"); }
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version !== 0 && version !== 1 && version !== 2) throw new Error("schema");
    if (version !== 0 && requiredVersion !== undefined && requiredVersion !== version) throw new Error("database-compatibility-mismatch");
    if (version === 2) {
      const projectId = backupIdentity(cfg.output);
      if (cfg.projectId !== undefined && cfg.projectId !== projectId) throw new Error("vector-project-mismatch");
      validateVectorSchema(db, false, projectId);
    } else if (version === 1) validateVectorSchema(db, false);
    else if (db.prepare("SELECT name FROM sqlite_schema").all().length) throw new Error("unknown-unversioned-schema");
    db.exec("PRAGMA journal_mode=WAL;");
    if (version === 0) {
      // authority 恢复可只带 v2 兼容标记而不含派生库；新建空库遵守该标记，不退回 v1。
      // 普通旧项目没有 v2 标记，仍维持既有 v1 新建行为，不偷偷迁移历史数据库。
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec("CREATE TABLE vectors (namespace TEXT NOT NULL, id TEXT NOT NULL, input_hash TEXT NOT NULL, file TEXT NOT NULL, file_hash TEXT NOT NULL, start_line INTEGER NOT NULL, end_line INTEGER NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(namespace,id)); PRAGMA user_version=1;");
        if (requiredVersion === 2) createVectorV2Metadata(db, backupIdentity(cfg.output), new Date().toISOString());
        db.exec("COMMIT;");
      } catch (error) { db.exec("ROLLBACK;"); throw error; }
    }
    return db;
  } catch { db.close(); throw new Error("本地派生向量数据库损坏或版本不兼容，请移开rag/vectors.sqlite后重建"); }
}

/** 向量维度与已存索引不一致：需要操作者更换模型或清理派生缓存，原样上抛而不归并为通用失败。 */
export class VectorDimensionError extends Error {}

function packed(vector: number[]): Buffer {
  let norm = 0; for (const value of vector) norm += value ** 2; norm = Math.sqrt(norm);
  if (!norm || !Number.isFinite(norm)) throw new Error("无效向量长度");
  const result = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i++) result.writeFloatLE(vector[i]! / norm, i * 4);
  return result;
}

/**
 * 检索从缓存读取到网络返回/事务提交一直持锁；Promise 的 finally 在异步完成后才释放。
 * 项目调用者可能已持项目锁，本函数只取向量锁，避免不可重入的项目锁发生自锁。
 */
export async function searchVectors(cfg: ProjectConfig, chunks: SourceChunk[], query: string, limit: number) {
  const release = acquireVectorDatabase(cfg.output);
  try { return await searchVectorsUnlocked(cfg, chunks, query, limit); } finally { release(); }
}

/** 事务同步后做全库精确余弦排序；词法排名不预先截断向量候选。 */
async function searchVectorsUnlocked(cfg: ProjectConfig, chunks: SourceChunk[], query: string, limit: number): Promise<{
  hits: { id: string; score: number }[];
  stats: { backend: "sqlite"; search: "exact-cosine"; indexedChunks: number; upserted: number; removed: number; cacheHits: number; generation: string; namespaceReceipt?: SourceVectorReceipt };
}> {
  const embedding = cfg.rag?.embedding; if (!embedding) throw new Error("向量检索需要embedding配置");
  if (chunks.length > (cfg.rag?.maxIndexChunks ?? 20000)) throw new Error("源码片段超过rag.maxIndexChunks，无法建立完整向量索引；请缩小范围或提高上限");
  let namespace = legacySourceVectorNamespace(cfg); const generation = hash(JSON.stringify(chunks.map((c) => c.id)));
  let identity: ReturnType<typeof sourceVectorIdentity> | null = null;
  const inputs = chunks.map(chunkEmbeddingText); const cached = new Set<string>();
  const read = database(cfg);
  const version = vectorDatabaseVersion(read);
  const projectId = version === 2 ? backupIdentity(cfg.output) : null;
  try {
    if (projectId) {
      identity = sourceVectorIdentity(cfg, projectId); namespace = identity.namespace;
      const owner = read.prepare("SELECT ownership,config_hash FROM namespaces WHERE namespace=?").get(namespace);
      if (owner && (owner.ownership !== "managed" || owner.config_hash !== identity.configHash)) throw new Error("namespace-ownership-conflict");
      if (!owner && read.prepare("SELECT 1 FROM vectors WHERE namespace=? LIMIT 1").get(namespace)) throw new Error("namespace-ownership-missing");
    }
    const rows = read.prepare("SELECT id,input_hash,dimensions,length(vector) AS bytes FROM vectors WHERE namespace=?").all(namespace);
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (let i = 0; i < chunks.length; i++) {
      const row = byId.get(chunks[i]!.id);
      if (row && row.input_hash === hash(inputs[i]!) && typeof row.dimensions === "number" && row.dimensions >= 1 &&
        row.dimensions <= 8192 && row.bytes === row.dimensions * 4) cached.add(chunks[i]!.id);
    }
  } catch { throw new Error("本地派生向量数据库读取失败，请检查数据库结构或移开后重建"); }
  finally { read.close(); }
  const missing = chunks.map((_, i) => i).filter((i) => !cached.has(chunks[i]!.id));
  const embedded = await embedTexts(embedding, cfg.output, [query, ...missing.map((i) => inputs[i]!)]);
  const queryVector = packed(embedded.vectors[0]!); const dimensions = embedded.vectors[0]!.length;
  const db = database(cfg); let removed = 0;
  try {
    if (vectorDatabaseVersion(db) !== version) throw new Error("向量数据库版本在请求期间变化");
    db.exec("BEGIN IMMEDIATE; CREATE TEMP TABLE wanted (id TEXT PRIMARY KEY);");
    try {
      const wanted = db.prepare("INSERT OR IGNORE INTO wanted(id) VALUES (?)");
      for (const chunk of chunks) wanted.run(chunk.id);
      removed = Number(db.prepare("DELETE FROM vectors WHERE namespace=? AND id NOT IN (SELECT id FROM wanted)").run(namespace).changes);
      const insert = db.prepare("INSERT INTO vectors(namespace,id,input_hash,file,file_hash,start_line,end_line,dimensions,vector) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(namespace,id) DO UPDATE SET input_hash=excluded.input_hash,dimensions=excluded.dimensions,vector=excluded.vector");
      for (let j = 0; j < missing.length; j++) {
        const i = missing[j]!; const chunk = chunks[i]!; const vector = embedded.vectors[j + 1]!;
        if (vector.length !== dimensions) throw new VectorDimensionError("向量维度不一致");
        insert.run(namespace, chunk.id, hash(inputs[i]!), chunk.file.id, chunk.file.hash, chunk.startLine, chunk.endLine, dimensions, packed(vector));
      }
      const mismatch = db.prepare("SELECT count(*) AS n FROM vectors WHERE namespace=? AND dimensions<>?").get(namespace, dimensions)?.n;
      if (mismatch !== 0) throw new VectorDimensionError("模型向量维度已变化，请更换固定模型版本或清理派生缓存");
      if (projectId) syncVectorNamespace(db, projectId, namespace, identity!.configHash, generation, new Date().toISOString());
      db.exec("COMMIT");
    } catch (e) { db.exec("ROLLBACK"); throw e; }
    db.function("cc_similarity", { deterministic: true }, (value) => {
      if (!(value instanceof Uint8Array) || value.byteLength !== queryVector.byteLength) throw new Error("向量数据库包含无效向量");
      const source = Buffer.from(value.buffer, value.byteOffset, value.byteLength); let score = 0;
      for (let i = 0; i < dimensions; i++) {
        const component = source.readFloatLE(i * 4);
        if (!Number.isFinite(component)) throw new Error("向量数据库包含无效数值");
        score += component * queryVector.readFloatLE(i * 4);
      }
      return score;
    });
    const rows = db.prepare("SELECT id, cc_similarity(vector) AS score FROM vectors WHERE namespace=? ORDER BY score DESC,id ASC LIMIT ?")
      .all(namespace, Math.min(limit, chunks.length));
    return { hits: rows.map((row) => ({ id: String(row.id), score: Number(row.score) })),
      stats: { backend: "sqlite", search: "exact-cosine", indexedChunks: chunks.length, upserted: missing.length, removed,
        cacheHits: cached.size + embedded.cacheHits, generation, ...(identity ? { namespaceReceipt: { ...identity, generation } } : {}) } };
  } catch (e) {
    if (e instanceof VectorDimensionError) throw e;
    throw new Error("本地向量索引更新或检索失败，请检查派生数据库、并发任务和模型维度");
  } finally { db.close(); }
}
