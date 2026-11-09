/**
 * v2逐namespace真实盘点。内部只读函数，调用方须提供已有维护事务与受控worker；不连接数据库、不写元数据。
 * 不输出向量/源码正文；每个namespace的长度前缀摘要可供后续精确退役计划绑定。
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { describeVectorData, validateVectorSchema } from "./vector-database";
import { vectorDatabaseVersion } from "./vector-v2";
import { hash } from "./paths";

export interface NamespaceInventoryRow {
    namespace: string;
    ownership: "managed" | "unmanaged";
    configHash: string | null;
    generation: string | null;
    createdAt: string | null;
    lastSyncedAt: string | null;
    metadataHash: string;
    rowsHash: string;
    rows: number;
    dimensions: number[];
    vectorBytes: number;
}
export interface NamespaceInventoryLimits { maxRows: number; maxVectorBytes: number; maxNamespaces: number }

/**
 * describeVectorData先复用原生v2/schema/行校验，第二遍逐namespace生成独立摘要。
 * 空namespace来自metadata表，不从SELECT DISTINCT vectors推断，否则会丢失空世代的所有权证据。
 */
export function describeNamespaceInventory(db: DatabaseSync, projectId: string, limits: NamespaceInventoryLimits, signal?: AbortSignal) {
    if (Object.keys(limits).sort().join(",") !== "maxNamespaces,maxRows,maxVectorBytes" || !Object.values(limits).every(n => Number.isSafeInteger(n) && n > 0) ||
        limits.maxRows > 1000000 || limits.maxNamespaces > 10000 || limits.maxVectorBytes > 2048000000) throw new Error("namespace-inventory-budget");
    signal?.throwIfAborted(); if (vectorDatabaseVersion(db) !== 2) throw new Error("namespace-inventory-requires-v2");
    // 先验证固定表形状，再只用计数/长度预检；不能读完大批BLOB后才发现调用者只允许很小的预算。
    validateVectorSchema(db, false, projectId);
    const counts = db.prepare("SELECT count(*) AS rows,coalesce(sum(length(vector)),0) AS bytes FROM vectors").get()!;
    const namespaceCount = Number(db.prepare("SELECT count(*) AS n FROM namespaces").get()!.n);
    if (Number(counts.rows) > limits.maxRows || Number(counts.bytes) > limits.maxVectorBytes || namespaceCount > limits.maxNamespaces) throw new Error("namespace-inventory-preflight-budget");
    const full = describeVectorData(db, projectId), rows: NamespaceInventoryRow[] = [];
    if (full.rows > limits.maxRows || full.namespaces.length > limits.maxNamespaces) throw new Error("namespace-inventory-row-budget");
    const states = new Map<string, { row: NamespaceInventoryRow; hash: ReturnType<typeof createHash>; dimensions: Set<number> }>();
    for (const meta of db.prepare("SELECT * FROM namespaces ORDER BY namespace").iterate()) {
        signal?.throwIfAborted(); if (states.size >= limits.maxNamespaces) throw new Error("namespace-inventory-count-budget");
        const row: NamespaceInventoryRow = { namespace: String(meta.namespace), ownership: meta.ownership as "managed" | "unmanaged", configHash: meta.config_hash as string | null,
            generation: meta.generation as string | null, createdAt: meta.created_at as string | null, lastSyncedAt: meta.last_synced_at as string | null, metadataHash: hash(JSON.stringify(meta)),
            rowsHash: "", rows: 0, dimensions: [], vectorBytes: 0 };
        states.set(row.namespace, { row, hash: createHash("sha256"), dimensions: new Set() }); rows.push(row);
    }
    let readRows = 0, vectorBytes = 0;
    for (const item of db.prepare("SELECT * FROM vectors ORDER BY namespace,id").iterate()) {
        signal?.throwIfAborted(); if (++readRows > limits.maxRows) throw new Error("namespace-inventory-row-budget");
        const state = states.get(String(item.namespace)); if (!state || !(item.vector instanceof Uint8Array)) throw new Error("namespace-inventory-unowned-row");
        const bytes = Buffer.from(item.vector), metadata = Buffer.from(JSON.stringify([item.namespace, item.id, item.input_hash, item.file, item.file_hash, item.start_line, item.end_line, item.dimensions]));
        if ((vectorBytes += bytes.length) > limits.maxVectorBytes) throw new Error("namespace-inventory-vector-budget");
        const size = Buffer.alloc(8); size.writeUInt32LE(metadata.length); size.writeUInt32LE(bytes.length, 4);
        state.hash.update(size).update(metadata).update(bytes); state.row.rows++; state.row.vectorBytes += bytes.length; state.dimensions.add(Number(item.dimensions));
    }
    for (const state of states.values()) {
        state.row.rowsHash = state.hash.digest("hex"); state.row.dimensions = [...state.dimensions].sort((a, b) => a - b);
        const observed = full.namespaces.find(item => item.namespace === state.row.namespace);
        if (state.row.rows !== (observed?.rows ?? 0) || JSON.stringify(state.row.dimensions) !== JSON.stringify(observed?.dimensions ?? [])) throw new Error("namespace-inventory-drift");
    }
    if (readRows !== full.rows) throw new Error("namespace-inventory-total-drift");
    const body = { version: 1 as const, kind: "vector-namespace-inventory" as const, projectId, database: full, namespaces: rows, vectorBytes, vectorPayloadBytesHashed: vectorBytes * 2, rows: readRows, execution: "readonly-not-retirement-authorization" as const };
    return { ...body, inventoryHash: hash(JSON.stringify(body)) };
}
