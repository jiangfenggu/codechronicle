/** 固定只读worker与原生库存证明。只允许真实执行且文件仍当前的对象进入退役资格阶段。 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { backupIdentity } from "./project-backup-snapshot";
import { semanticEnvironment } from "./semantic-tools";
import { readCacheFile } from "./cache-storage";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { vectorFiles, sameVectorFiles } from "./vector-database-files";
import { hash } from "./paths";
import { vectorV2Namespace } from "./vector-v2";
import type { ProjectConfig } from "./types";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";
import type { describeNamespaceInventory } from "./vector-namespace-inventory";
type Inventory = ReturnType<typeof describeNamespaceInventory>;
const nativeInventories = new WeakMap<object, { output: string; identityHash: string; snapshot: VectorDatabaseSnapshot; inventoryHash: string; maxBytes: number }>();
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const exact = (v: unknown, keys: string): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(",") === keys;

/** 对worker完整DTO做独立统计/身份核验，不能只信任其自报inventoryHash。 */
function parseInventory(raw: unknown, projectId: string, snapshot: VectorDatabaseSnapshot): Inventory {
    if (!exact(raw, "database,execution,inventoryHash,kind,namespaces,projectId,rows,vectorBytes,vectorPayloadBytesHashed,version") || raw.version !== 1 || raw.kind !== "vector-namespace-inventory" || raw.projectId !== projectId || raw.execution !== "readonly-not-retirement-authorization") throw new Error("namespace-inventory-shape");
    const value = raw as unknown as Inventory, { inventoryHash, ...body } = value;
    if (!digest(inventoryHash) || hash(JSON.stringify(body)) !== inventoryHash || !Array.isArray(value.namespaces) || value.namespaces.length > 10000 || snapshot.userVersion !== 2) throw new Error("namespace-inventory-binding");
    if (!exact(value.database, "contentHash,metadataHash,namespaces,rows,schemaHash") || value.database.contentHash !== snapshot.contentHash || value.database.schemaHash !== snapshot.schemaHash || value.database.metadataHash !== snapshot.metadataHash || value.database.rows !== snapshot.rows || JSON.stringify(value.database.namespaces) !== JSON.stringify(snapshot.namespaces)) throw new Error("namespace-inventory-database");
    const names = new Set<string>(); let rows = 0, bytes = 0;
    for (const row of value.namespaces) {
        if (!exact(row, "configHash,createdAt,dimensions,generation,lastSyncedAt,metadataHash,namespace,ownership,rows,rowsHash,vectorBytes") || typeof row.namespace !== "string" || !row.namespace || row.namespace.length > 512 || names.has(row.namespace) || !digest(row.metadataHash) || !digest(row.rowsHash) ||
            !Number.isSafeInteger(row.rows) || row.rows < 0 || !Number.isSafeInteger(row.vectorBytes) || row.vectorBytes < 0 || !Array.isArray(row.dimensions) || row.dimensions.length > 32 ||
            row.dimensions.some(d => !Number.isSafeInteger(d) || d < 1 || d > 8192) || JSON.stringify([...new Set(row.dimensions)].sort((a,b)=>a-b)) !== JSON.stringify(row.dimensions)) throw new Error("namespace-inventory-row");
        const stats = snapshot.namespaces.find(item => item.namespace === row.namespace);
        if (row.rows !== (stats?.rows ?? 0) || JSON.stringify(row.dimensions) !== JSON.stringify(stats?.dimensions ?? []) || (row.rows === 0 && (row.vectorBytes !== 0 || row.rowsHash !== hash("")))) throw new Error("namespace-inventory-statistics");
        if (row.ownership === "unmanaged") { if ([row.configHash, row.generation, row.createdAt, row.lastSyncedAt].some(value => value !== null)) throw new Error("namespace-inventory-unmanaged"); }
        else if (row.ownership !== "managed" || !digest(row.configHash) || !digest(row.generation) || row.namespace !== vectorV2Namespace(projectId, row.configHash) || typeof row.createdAt !== "string" || typeof row.lastSyncedAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) || !Number.isFinite(Date.parse(row.lastSyncedAt)) || row.lastSyncedAt < row.createdAt) throw new Error("namespace-inventory-managed");
        names.add(row.namespace); rows += row.rows; bytes += row.vectorBytes;
    }
    if (rows !== snapshot.rows || value.rows !== rows || bytes !== value.vectorBytes || value.vectorPayloadBytesHashed !== bytes * 2 || !Number.isSafeInteger(bytes)) throw new Error("namespace-inventory-counts");
    return value;
}

export function assertNativeNamespaceInventory(inventory: Inventory, cfg: ProjectConfig): void {
    const saved = nativeInventories.get(inventory), { inventoryHash, ...body } = inventory;
    if (!saved || path.resolve(cfg.output) !== saved.output || saved.inventoryHash !== inventoryHash || hash(JSON.stringify(body)) !== inventoryHash ||
        backupIdentity(cfg.output) !== inventory.projectId || readCacheFile(cfg.output, "knowledge/project-identity.json", 4096).hash !== saved.identityHash || !sameVectorFiles(vectorFiles(cfg.output, saved.maxBytes), saved.snapshot)) throw new Error("namespace-inventory-not-native-or-stale");
}

/** 后续隔离/计划读取同一原生物理快照的副本，调用者不能回写注册表里的绑定。 */
export function namespaceInventorySnapshot(inventory: Inventory, cfg: ProjectConfig): VectorDatabaseSnapshot {
    assertNativeNamespaceInventory(inventory, cfg); return structuredClone(nativeInventories.get(inventory)!.snapshot);
}

/** 对现有库显式只读检查，维护窗口可取消，普通盘点GET不会调用此入口。 */
export async function inspectNativeNamespaces(cfg: ProjectConfig, control: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<Inventory> {
    const signal = control.signal ?? taskSignal(), timeoutMs = control.timeoutMs ?? 120000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("namespace-inventory-time-budget");
    signal?.throwIfAborted();
    return inNamespaceMaintenance(cfg, async () => {
        const projectId = backupIdentity(cfg.output), identityHash = readCacheFile(cfg.output, "knowledge/project-identity.json", 4096).hash, maxBytes = storageMaintenanceSettings(cfg).maxDatabaseBytes;
        const worker = "namespace-inventory-worker.js", workerHash = readCacheFile(__dirname, worker, 1000000).hash, scratch = fs.mkdtempSync(path.join(os.tmpdir(), "namespace-inventory-"));
        try {
            const result = await runExpect(process.execPath, ["--max-old-space-size=256", path.join(__dirname, worker)], [0], { cwd: scratch, env: semanticEnvironment(scratch), envMode: "replace", signal, timeoutMs,
                stdin: JSON.stringify({ version: 1, action: "inventory", output: cfg.output, projectId, maxBytes }), maxBuffer: 16000000, maxStderrBytes: 16000, strictUtf8: true });
            const response: unknown = JSON.parse(result.stdout);
            if (!exact(response, "inventory,snapshot,version") || response.version !== 1 || readCacheFile(__dirname, worker, 1000000).hash !== workerHash) throw new Error("namespace-worker-binding");
            const snapshot = parseVectorSnapshot(response.snapshot), inventory = parseInventory(response.inventory, projectId, snapshot);
            nativeInventories.set(inventory, { output: path.resolve(cfg.output), identityHash, snapshot, inventoryHash: inventory.inventoryHash, maxBytes });
            assertNativeNamespaceInventory(inventory, cfg); signal?.throwIfAborted(); return inventory;
        } finally { try { fs.rmdirSync(scratch); } catch { /* 只清空目录，失败副本保留。 */ } }
    });
}
