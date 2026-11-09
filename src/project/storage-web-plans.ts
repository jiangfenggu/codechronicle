/**
 * STORAGE-4a 已保存计划投影：只通过查询快照读取固定元数据，不打开SQLite、不运行worker。
 * 原生解析器负责协议与审核摘要，投影层负责来源身份、累计预算和最小公开字段。
 */
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { parseContractJson } from "./contract-json-source";
import { parseStoragePlanRecord } from "./storage-maintenance-validation";
import { parseCompactionPlanRecord } from "./storage-compaction-plan";
import { parseNamespaceMaintenanceRecord } from "./namespace-maintenance-plan";
import type { StorageWebKind, StorageWebPlanSummary } from "./storage-web-types";

const directories: Record<StorageWebKind, { plans: string; operations: string }> = {
    "sqlite-maintain": { plans: "maintenance/storage-plans", operations: "maintenance/storage-operations" },
    "sqlite-compact": { plans: "maintenance/sqlite-compaction-plans", operations: "maintenance/sqlite-compactions" },
    namespace: { plans: "maintenance/namespace-plans", operations: "maintenance/namespace-operations" },
};
export interface StorageWebPlanFilter { kind?: string; action?: string; id?: string }

/** 校验所有字段，不能把 kind 拼写错误退化为“查询所有记录”。 */
function validateFilter(filter: StorageWebPlanFilter): void {
    if (Object.keys(filter).some(key => !["kind", "action", "id"].includes(key))) throw new QueryError(400, "storage-filter-invalid");
    if (filter.kind !== undefined && !Object.hasOwn(directories, filter.kind)) throw new QueryError(400, "storage-kind-invalid");
    if (filter.action !== undefined && (filter.kind !== "namespace" || !["retire", "restore"].includes(filter.action))) throw new QueryError(400, "storage-action-invalid");
    if (filter.id !== undefined && !/^[a-f0-9]{32}$/.test(filter.id)) throw new QueryError(400, "storage-id-invalid");
}

/**
 * QuerySnapshot.json 使用普通JSON.parse；本入口额外拒绝重复键后才交给原生协议解析器。
 * read 同时为当前响应和最终复核记账，禁止绕过它另用 readFileSync 读“详情”。
 */
export function readStorageWebJson(snapshot: QuerySnapshot, relative: string): unknown {
    const bytes = snapshot.read(relative, 16000000);
    if (bytes === null) throw new QueryError(409, "storage-record-missing");
    try {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        parseContractJson(text, 400000, 64);
        return JSON.parse(text) as unknown;
    } catch { throw new QueryError(409, "storage-record-json-invalid"); }
}

/** 显式逐字段构造；不返回backup.directory、isolation.directory、配置、SQL或审核自由正文。 */
function projectPlan(snapshot: QuerySnapshot, kind: StorageWebKind, id: string, raw: unknown): StorageWebPlanSummary {
    const record = kind === "namespace" ? parseNamespaceMaintenanceRecord(raw)
        : kind === "sqlite-compact" ? parseCompactionPlanRecord(raw) : parseStoragePlanRecord(raw);
    const plan = record.plan, review = record.reviews.at(-1);
    if (plan.projectId !== snapshot.projectId || plan.id !== id) throw new QueryError(409, "storage-plan-identity");
    const namespacePlan = plan.kind === "namespace-maintenance-plan" ? plan : null;
    return {
        kind, action: namespacePlan?.action ?? (kind === "sqlite-compact" ? "compact" : "checkpoint"),
        id, projectId: plan.projectId, planHash: record.planHash, createdAt: plan.createdAt,
        review: review?.decision ?? "pending-review", reviewCount: record.reviews.length,
        approvalHash: review?.approvalHash ?? null, reviewAt: review?.reviewedAt ?? null,
        database: { version: plan.database.userVersion, rows: plan.database.rows, bytes: plan.database.bytes,
            walBytes: plan.database.wal.bytes, contentHash: plan.database.contentHash },
        targetNamespaces: namespacePlan?.selection.targets.length ?? null,
        targetRows: namespacePlan?.selection.targetRows ?? null,
        targetVectorBytes: namespacePlan?.selection.targetVectorBytes ?? null,
        previousOperationId: namespacePlan?.action === "restore" ? namespacePlan.previousOperationId : null,
        backupManifestHash: plan.backup.manifestHash, execution: "not-read-select-operation",
        currentness: "not-evaluated-use-stopped-service-cli", physicalFreedBytes: null,
    };
}

/**
 * 固定目录集合先绑定，明确过滤再选择正文；分页由 ProjectQueryService 在返回后统一执行。
 * 即使没有选中某类，也枚举其固定目录并核名字，新增/消失记录不能跨页被悄悄忽略。
 * 所有实际读取共享一次 QuerySnapshot 预算；无法完成时抛错，不把读到的部分称作完整列表。
 */
export function queryStoragePlans(snapshot: QuerySnapshot, filter: StorageWebPlanFilter = {}) {
    validateFilter(filter);
    const items: StorageWebPlanSummary[] = [];
    for (const kind of Object.keys(directories) as StorageWebKind[]) {
        const location = directories[kind], names = snapshot.list(location.plans, 1000);
        const operations = snapshot.list(location.operations, 1000, "directory");
        if (names.some(name => !/^[a-f0-9]{32}\.json$/.test(name)) || operations.some(name => !/^[a-f0-9]{32}$/.test(name))) throw new QueryError(409, "storage-directory-invalid");
        if (operations.some(id => !names.includes(id + ".json"))) throw new QueryError(409, "storage-operation-plan-missing");
        if (filter.kind && filter.kind !== kind) continue;
        for (const name of names) {
            const id = name.slice(0, -5);
            if (filter.id && filter.id !== id) continue;
            try {
                const row = projectPlan(snapshot, kind, id, readStorageWebJson(snapshot, `${location.plans}/${name}`));
                if (!filter.action || row.action === filter.action) items.push(row);
            } catch (error) {
                // HTTP只输出稳定代码，原生异常可能含本机路径，不能直接暴露message。
                throw error instanceof QueryError ? error : new QueryError(409, "storage-plan-invalid");
            }
        }
    }
    if (filter.id && !items.length) throw new QueryError(404, "storage-plan-not-found");
    items.sort((left, right) => right.createdAt.localeCompare(left.createdAt) || left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
    return { data: { status: items.length ? "saved" : "not-built", currentness: "not-evaluated", execution: "readonly-saved-records", physicalFreedBytes: null }, items };
}
