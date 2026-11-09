/**
 * SQLite v2 元数据和 namespace 归属。vectors 原行保持 v1 含义，本模块只扩展固定元数据。
 * Java 对照：固定 schema 的 Repository；SQL 参数绑定值，调用方不能注入 SQL 或列名。
 */
import type { DatabaseSync } from "node:sqlite";
import { hash } from "./paths";

export const VECTOR_V2_PRODUCER = "native-source-vector-v2";
export const VECTOR_METADATA_SQL = "CREATE TABLE metadata (project_id TEXT NOT NULL PRIMARY KEY, schema_epoch INTEGER NOT NULL, producer TEXT NOT NULL, created_at TEXT NOT NULL)";
export const VECTOR_NAMESPACES_SQL = "CREATE TABLE namespaces (namespace TEXT NOT NULL PRIMARY KEY, ownership TEXT NOT NULL, config_hash TEXT, generation TEXT, created_at TEXT, last_synced_at TEXT, row_count INTEGER NOT NULL, dimensions TEXT NOT NULL)";

/** 校验格式版本，不通过 Number() 将字符串或未知版本悄悄变成支持的版本。 */
export function vectorDatabaseVersion(db: DatabaseSync): 1 | 2 {
  const value = db.prepare("PRAGMA user_version").get()?.user_version;
  if (value !== 1 && value !== 2) throw new Error("unsupported-version");
  return value;
}

const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const normalized = (sql: unknown): string => typeof sql === "string" ? sql.replace(/\s+/g, "").toUpperCase() : "";

/**
 * 验证 v2 表、项目身份、namespace 状态和（维护时）真实行统计。
 * @param expectedProject 原生身份，普通检索和备份传入；独立候选核验也需明确身份。
 * @param verifyRows 维护/迁移检查所有计数，普通连接避免每次扫描全库。
 * @throws 额外 schema、未知元数据、错误项目或 unmanaged 带伪造归属时拒绝。
 */
export function validateVectorMetadata(db: DatabaseSync, expectedProject?: string, verifyRows = true): void {
  const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name<>'vectors' AND name<>'sqlite_autoindex_vectors_1' ORDER BY name").all();
  const wanted = new Map([["metadata", VECTOR_METADATA_SQL], ["namespaces", VECTOR_NAMESPACES_SQL]]);
  if (schema.length !== 4 || schema.some(row => row.type === "table" ? normalized(row.sql) !== normalized(wanted.get(String(row.name))) || !wanted.has(String(row.name)) || row.tbl_name !== row.name :
    row.type !== "index" || !["sqlite_autoindex_metadata_1", "sqlite_autoindex_namespaces_1"].includes(String(row.name)) || row.sql !== null || !wanted.has(String(row.tbl_name)))) throw new Error("unsupported-v2-schema");
  const metadata = db.prepare("SELECT * FROM metadata LIMIT 2").all(), row = metadata[0];
  if (metadata.length !== 1 || !row || typeof row.project_id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(row.project_id) ||
    expectedProject !== undefined && row.project_id !== expectedProject || row.schema_epoch !== 2 || row.producer !== VECTOR_V2_PRODUCER || !date(row.created_at)) throw new Error("vector-project-metadata-invalid");
  let entries = 0;
  for (const item of db.prepare("SELECT * FROM namespaces ORDER BY namespace").iterate()) {
    if (++entries > 10000 || typeof item.namespace !== "string" || !item.namespace || item.namespace.length > 512 || !Number.isSafeInteger(item.row_count) || Number(item.row_count) < 0 ||
      typeof item.dimensions !== "string" || item.dimensions.length > 200) throw new Error("namespace-metadata-invalid");
    const dimensions: unknown = JSON.parse(item.dimensions);
    if (!Array.isArray(dimensions) || dimensions.length > 32 || dimensions.some(value => !Number.isSafeInteger(value) || value < 1 || value > 8192) ||
      JSON.stringify([...new Set(dimensions)].sort((a, b) => a - b)) !== item.dimensions || (item.row_count === 0) !== (dimensions.length === 0)) throw new Error("namespace-dimensions-invalid");
    if (item.ownership === "unmanaged") {
      if ([item.config_hash, item.generation, item.created_at, item.last_synced_at].some(value => value !== null)) throw new Error("unmanaged-namespace-claimed");
    } else if (item.ownership !== "managed" || !digest(item.config_hash) || !digest(item.generation) || !date(item.created_at) || !date(item.last_synced_at) ||
      item.last_synced_at < item.created_at || item.namespace !== vectorV2Namespace(row.project_id, item.config_hash)) throw new Error("managed-namespace-invalid");
    if (verifyRows) {
      const actual = namespaceStatistics(db, item.namespace);
      if (actual.rows !== item.row_count || JSON.stringify(actual.dimensions) !== item.dimensions) throw new Error("namespace-statistics-mismatch");
    }
  }
  if (verifyRows && db.prepare("SELECT 1 FROM vectors LEFT JOIN namespaces USING(namespace) WHERE namespaces.namespace IS NULL LIMIT 1").get()) throw new Error("namespace-metadata-missing");
}

/** 配置摘要不含密钥值，项目 ID 替代源码绝对路径；v1 名称空间永远不会自动认领。 */
export function vectorV2Namespace(projectId: string, configHash: string): string {
  return hash(JSON.stringify([VECTOR_V2_PRODUCER, projectId, configHash]));
}

/** 汇总单个 namespace 的行数和维度，来自 SQLite 实际数据，不能采用客户端自报计数。 */
export function namespaceStatistics(db: DatabaseSync, namespace: string) {
  const grouped = db.prepare("SELECT dimensions,count(*) AS n FROM vectors WHERE namespace=? GROUP BY dimensions ORDER BY dimensions").all(namespace);
  return { rows: grouped.reduce((sum, row) => sum + Number(row.n), 0), dimensions: grouped.map(row => Number(row.dimensions)) };
}

/**
 * 仅在迁移副本的事务中调用：旧行全部登记 unmanaged，不伪造配置/时间/generation。
 * @param db 已验证的 v1 副本连接；调用者负责 BEGIN/COMMIT 和迁移前后全行摘要比较。
 */
export function createVectorV2Metadata(db: DatabaseSync, projectId: string, now: string): void {
  if (vectorDatabaseVersion(db) !== 1 || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(projectId) || !date(now)) throw new Error("migration-input-invalid");
  db.exec(`${VECTOR_METADATA_SQL}; ${VECTOR_NAMESPACES_SQL};`);
  db.prepare("INSERT INTO metadata VALUES(?,?,?,?)").run(projectId, 2, VECTOR_V2_PRODUCER, now);
  const insert = db.prepare("INSERT INTO namespaces VALUES(?, 'unmanaged', NULL, NULL, NULL, NULL, ?, ?)");
  for (const row of db.prepare("SELECT DISTINCT namespace FROM vectors ORDER BY namespace").all()) {
    const name = String(row.namespace), statistics = namespaceStatistics(db, name);
    insert.run(name, statistics.rows, JSON.stringify(statistics.dimensions));
  }
  db.exec("PRAGMA user_version=2;");
  validateVectorMetadata(db, projectId);
}

/**
 * 新原生同步的归属与向量行处在同一事务。已有 unmanaged/不同配置绝不覆盖。
 * @param db 调用者已开始事务的连接，本函数不自行提交。
 * @param projectId 已核对的原生项目身份。
 * @param namespace 由固定生产者、身份和配置摘要计算的名称。
 * @param configHash 解析后 embedding 配置摘要，不保存环境变量的值。
 * @param generation 当前已验证源码 chunk 集合摘要。
 * @param now 本次成功同步时间；失败事务不写该时间。
 * @throws 身份或归属不符时抛错，由外层回滚向量行与元数据。
 */
export function syncVectorNamespace(db: DatabaseSync, projectId: string, namespace: string, configHash: string, generation: string, now: string): void {
  if (namespace !== vectorV2Namespace(projectId, configHash) || !digest(configHash) || !digest(generation) || !date(now)) throw new Error("namespace-sync-input");
  const old = db.prepare("SELECT * FROM namespaces WHERE namespace=?").get(namespace);
  if (old && (old.ownership !== "managed" || old.config_hash !== configHash)) throw new Error("namespace-ownership-conflict");
  if (old && typeof old.created_at === "string" && now < old.created_at) throw new Error("namespace-clock-moved-backward");
  const stats = namespaceStatistics(db, namespace);
  db.prepare("INSERT INTO namespaces VALUES(?, 'managed', ?, ?, ?, ?, ?, ?) ON CONFLICT(namespace) DO UPDATE SET generation=excluded.generation,last_synced_at=excluded.last_synced_at,row_count=excluded.row_count,dimensions=excluded.dimensions")
    .run(namespace, configHash, generation, old?.created_at ?? now, now, stats.rows, JSON.stringify(stats.dimensions));
}
