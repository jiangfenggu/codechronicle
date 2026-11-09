/**
 * 维护详情只读投影。复用三种原生日志读取器，GET不以“查看状态”为理由启动SQLite。
 * 原生日志说明历史过程；实际数据库当前性与隔离库完整性在此保持未评估。
 */
import { hash } from "./paths";
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { listStorageMetadata, type StorageMetadataObserver } from "./storage-metadata-read";
import { loadStorageOperation } from "./storage-maintenance-store";
import { readCompactionOperation } from "./storage-compaction-store";
import { readCompactInstallHistory } from "./sqlite-compaction-install";
import { readNamespaceOperation, namespacePlanPath } from "./namespace-maintenance-store";
import { parseNamespaceMaintenanceRecord } from "./namespace-maintenance-plan";
import { parseNamespaceIsolationRegistration, namespaceIsolationRecord } from "./namespace-isolation-register";
import { queryStoragePlans, readStorageWebJson } from "./storage-web-plans";
import type { StorageWebKind, StorageWebPlanSummary } from "./storage-web-types";
import type { StorageWebPlanFilter } from "./storage-web-plans";

/**
 * 原生读取前扣实际字节预算，读取后绑定同一份字节，最终QuerySnapshot.verify再次核全部输入。
 * 目录含候选SQLite时仅枚举名字/类型，绝不为了浏览日志去hash大型数据库。
 */
function observer(s: QuerySnapshot): StorageMetadataObserver {
    return {
        beforeRead: (_relative, bytes) => s.accountNativeReads(bytes),
        afterRead: (relative, bytes) => {
            const bound = s.read(relative, bytes.length);
            if (bound === null || hash(bound) !== hash(bytes)) throw new QueryError(409, "storage-read-changed");
        },
        directory: (relative, limit, entries) => {
            s.accountNativeReads(0);
            s.bind(`storage-directory:${relative}`, hash(JSON.stringify(entries)), () => {
                s.accountNativeReads(0);
                try { return hash(JSON.stringify(listStorageMetadata(s.cfg.output, relative, limit))); }
                catch { throw new QueryError(409, "snapshot-changed"); }
            });
        },
    };
}

export function queryStorageOperation(s: QuerySnapshot, kind: string | undefined, id: string | undefined, known?: StorageWebPlanSummary) {
    if (!kind || !id) throw new QueryError(400, "storage-operation-fields-required");
    const summary = known ?? queryStoragePlans(s, { kind, id }).items[0]!;
    if (summary.id !== id || summary.kind !== kind) throw new QueryError(409, "storage-summary-mismatch");
    const root = s.cfg.output, watched = observer(s), limit = 16000000;
    const directories: Record<StorageWebKind, string> = { "sqlite-maintain": "storage-plans", "sqlite-compact": "sqlite-compaction-plans", namespace: "namespace-plans" };
    const rawPlan = readStorageWebJson(s, `maintenance/${directories[summary.kind]}/${id}.json`);
    const samePlan = (record: unknown) => { if (JSON.stringify(record) !== JSON.stringify(rawPlan)) throw new QueryError(409, "storage-operation-plan-mismatch"); };
    const base = { plan: summary, currentness: "not-evaluated-use-stopped-service-cli", physicalFreedBytes: null,
        execution: "readonly-saved-records", isolationIntegrity: "not-evaluated" };
    try {
        if (summary.kind === "sqlite-maintain") {
            const op = loadStorageOperation(root, id, limit, watched);
            if (op) samePlan(op.record);
            return { data: { ...base, status: op ? op.latest?.status === "prepared" || !op.latest ? "outcome-unknown" : op.latest.status : "not-started",
                reviews: (op?.record ?? rawPlan as NonNullable<typeof op>["record"]).reviews.map((row, index) => ({ revision: index + 1, decision: row.decision, at: row.reviewedAt, approvalHash: row.approvalHash })),
                journals: op?.journals.map(row => ({ revision: row.revision, stage: row.phase, at: row.updatedAt, status: row.status, hash: row.journalHash })) ?? [],
                result: op?.latest?.status === "complete" ? { rows: op.latest.after?.rows, contentHash: op.latest.after?.contentHash, checkpoint: op.latest.checkpoint } : null } };
        }
        if (summary.kind === "sqlite-compact") {
            const op = readCompactionOperation(root, id, limit, undefined, watched);
            if (op) samePlan(op.record);
            const install = readCompactInstallHistory(root, id, undefined, watched);
            if (install && !op) throw new QueryError(409, "storage-install-without-operation");
            if (install && op && (!op.ready || install.binding.planHash !== op.record.planHash || install.binding.approvalHash !== op.record.reviews.at(-1)?.approvalHash || install.binding.projectId !== s.projectId || JSON.stringify(install.binding.candidate) !== JSON.stringify(op.candidate) || JSON.stringify(install.binding.before) !== JSON.stringify(op.ready.snapshot))) throw new QueryError(409, "storage-install-binding-mismatch");
            const record = op?.record ?? rawPlan as NonNullable<typeof op>["record"];
            return { data: { ...base, status: op?.stage ?? "not-started",
                reviews: record.reviews.map(row => ({ revision: row.revision, decision: row.decision, at: row.reviewedAt, approvalHash: row.approvalHash })),
                journals: install?.journals.map(row => ({ revision: row.revision, stage: row.stage, hash: row.journalHash })) ?? [],
                result: op?.result ? { status: "complete-recorded", bindingHash: op.result.bindingHash, originalPreserved: true } : null } };
        }
        const record = parseNamespaceMaintenanceRecord(rawPlan), op = readNamespaceOperation(root, id, limit, undefined, watched);
        if (op) samePlan(op.record);
        const plan = record.plan, isolationId = plan.action === "restore" ? plan.previousOperationId : plan.id;
        const registration = parseNamespaceIsolationRegistration(readStorageWebJson(s, namespaceIsolationRecord(isolationId)));
        if (registration.id !== isolationId || registration.projectId !== s.projectId || registration.selectionHash !== plan.selection.selectionHash || registration.manifestHash !== plan.isolation.manifestHash || registration.files.find(file => file.path.endsWith("/isolation.sqlite"))?.sha256 !== plan.isolation.databaseHash) throw new QueryError(409, "storage-isolation-registration-mismatch");
        if (plan.action === "restore") {
            const previousPlan = parseNamespaceMaintenanceRecord(readStorageWebJson(s, namespacePlanPath(plan.previousOperationId)));
            const previous = readNamespaceOperation(root, plan.previousOperationId, limit, undefined, watched);
            if (!previous || previous.record.plan.action !== "retire" || previous.record.plan.projectId !== s.projectId || JSON.stringify(previous.record) !== JSON.stringify(previousPlan) || previous.latest?.stage !== "committed" || previous.latest.resultHash !== plan.previousResultHash || previous.record.plan.selection.selectionHash !== plan.selection.selectionHash || previous.record.plan.isolation.manifestHash !== plan.isolation.manifestHash) throw new QueryError(409, "storage-restore-origin-invalid");
        }
        return { data: { ...base, status: op?.state ?? "not-started",
            reviews: record.reviews.map(row => ({ revision: row.revision, decision: row.decision, action: row.action, at: row.reviewedAt, approvalHash: row.approvalHash })),
            journals: op?.journals.map(row => ({ revision: row.revision, stage: row.stage, at: row.recordedAt, hash: row.journalHash, resultHash: row.resultHash })) ?? [],
            targets: plan.selection.targets.map(row => ({ namespace: row.namespace, ownership: row.ownership, rows: row.rows, vectorBytes: row.vectorBytes, rowsHash: row.rowsHash, metadataHash: row.metadataHash })),
            policy: plan.action === "retire" ? plan.policy : null,
            previous: plan.action === "restore" ? { operationId: plan.previousOperationId, resultHash: plan.previousResultHash } : null,
            isolation: { registrationHash: registration.registrationHash, manifestHash: registration.manifestHash, databaseHash: plan.isolation.databaseHash },
            result: op?.result ?? null } };
    } catch (error) { throw error instanceof QueryError ? error : new QueryError(409, "storage-operation-invalid"); }
}

/** 总览统计的是保存计划，不能相加历史数据库字节来冒充当前磁盘占用。 */
export function queryStorageOverview(s: QuerySnapshot) {
    const plans = queryStoragePlanViews(s), counts: Record<string, number> = {}, states: Record<string, number> = {};
    for (const row of plans.items) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
    for (const row of plans.items) states[row.operationStatus] = (states[row.operationStatus] ?? 0) + 1;
    return { data: { status: plans.items.length ? "saved" : "not-built", savedPlans: plans.items.length, counts, states,
        reviews: { pending: plans.items.filter(row => row.review === "pending-review").length, approved: plans.items.filter(row => row.review === "approved").length, rejected: plans.items.filter(row => row.review === "rejected").length },
        currentCapacity: "not-measured", currentness: "not-evaluated", webWrites: false, maintenanceRequiresStoppedService: true,
        nativePermissions: { enabled: s.cfg.storageMaintenance?.enabled === true, checkpoint: s.cfg.storageMaintenance?.allowSqliteMaintenance === true,
            compaction: s.cfg.storageMaintenance?.allowSqliteCompaction === true, namespaceRetirement: s.cfg.storageMaintenance?.allowNamespaceRetirement === true } } };
}

/** 列表与详情共享原生历史状态；先核全部被选中记录，再交给统一分页，损坏不能隐藏在后页。 */
export function queryStoragePlanViews(s: QuerySnapshot, filter: StorageWebPlanFilter = {}) {
    const selected = queryStoragePlans(s, filter);
    return { ...selected, items: selected.items.map(row => ({ ...row,
        operationStatus: queryStorageOperation(s, row.kind, row.id, row).data.status,
    })) };
}
