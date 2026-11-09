/**
 * 紧凑化计划的独立协议：旧checkpoint批准不具备本动作资格。
 * 类型声明是编译期约束，磁盘JSON必须经过本解析器；完整备份和当前性由应用层再次实查。
 */
import * as path from "node:path";
import { hash } from "./paths";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";

export interface CompactionPlan {
    version: 1;
    kind: "sqlite-compaction-plan";
    operationKind: "sqlite-compact";
    id: string;
    projectId: string;
    createdAt: string;
    protocolHash: string;
    configHash: string;
    identityHash: string;
    database: VectorDatabaseSnapshot;
    snapshotHash: string;
    protectionHash: string;
    backup: { directory: string; manifestHash: string };
    steps: ["prepare-consistent-candidate", "verify-candidate", "checkpoint-before-install", "preserve-original", "install-no-replace", "verify-installed"];
    preconditions: ["service-stopped", "project-lock", "vector-lock", "verified-full-backup", "complete-protection-closure"];
    limits: { maxDatabaseBytes: number; minFreeBytes: number; maxRecordBytes: number };
    effects: { vectorRowsDeleted: 0; namespaceRowsDeleted: 0; originalPreserved: true; physicalFreedBytes: null };
}
export interface CompactionReview {
    revision: number;
    decision: "approved" | "rejected";
    reviewedAt: string;
    note: string;
    previousHash: string | null;
    approvalHash: string;
}
export interface CompactionPlanRecord { version: 1; plan: CompactionPlan; planHash: string; reviews: CompactionReview[] }
const KEYS = ["version", "kind", "operationKind", "id", "projectId", "createdAt", "protocolHash", "configHash", "identityHash", "database", "snapshotHash", "protectionHash", "backup", "steps", "preconditions", "limits", "effects"];
export const COMPACTION_STEPS = Object.freeze<CompactionPlan["steps"]>(["prepare-consistent-candidate", "verify-candidate", "checkpoint-before-install", "preserve-original", "install-no-replace", "verify-installed"]);
export const COMPACTION_PRECONDITIONS = Object.freeze<CompactionPlan["preconditions"]>(["service-stopped", "project-lock", "vector-lock", "verified-full-backup", "complete-protection-closure"]);
const object = (raw: unknown, keys: string[]) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== [...keys].sort().join(",")) throw new Error("compaction-record-fields");
    return raw as Record<string, unknown>;
};
const digest = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
const date = (raw: unknown): raw is string => typeof raw === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(raw) && Number.isFinite(Date.parse(raw)) && new Date(raw).toISOString() === raw;

/** 不可变计划绑定整库逻辑数据及原物理快照；不能携带可扩展SQL、namespace清单或任意文件目标。 */
export function parseCompactionPlan(raw: unknown): CompactionPlan {
    const value = object(raw, KEYS);
    if (value.version !== 1 || value.kind !== "sqlite-compaction-plan" || value.operationKind !== "sqlite-compact" || typeof value.id !== "string" || !/^[a-f0-9]{32}$/.test(value.id) ||
        typeof value.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) || !date(value.createdAt) ||
        ![value.protocolHash, value.configHash, value.identityHash, value.snapshotHash, value.protectionHash].every(digest)) throw new Error("compaction-plan-identity");
    const database = parseVectorSnapshot(value.database), backup = object(value.backup, ["directory", "manifestHash"]), limits = object(value.limits, ["maxDatabaseBytes", "minFreeBytes", "maxRecordBytes"]);
    if (hash(JSON.stringify(database)) !== value.snapshotHash || typeof backup.directory !== "string" || backup.directory.length > 32000 || /[\x00-\x1f]/.test(backup.directory) ||
        !(path.win32.isAbsolute(backup.directory) || path.posix.isAbsolute(backup.directory)) || !digest(backup.manifestHash)) throw new Error("compaction-plan-material-binding");
    if (!Number.isSafeInteger(limits.maxDatabaseBytes) || Number(limits.maxDatabaseBytes) < 1 || Number(limits.maxDatabaseBytes) > 2048000000 ||
        !Number.isSafeInteger(limits.minFreeBytes) || Number(limits.minFreeBytes) < 0 || Number(limits.minFreeBytes) > 2048000000 ||
        !Number.isSafeInteger(limits.maxRecordBytes) || Number(limits.maxRecordBytes) < 4096 || Number(limits.maxRecordBytes) > 16000000 ||
        database.bytes + database.wal.bytes + database.shm.bytes > Number(limits.maxDatabaseBytes)) throw new Error("compaction-plan-budget");
    object(value.effects, ["vectorRowsDeleted", "namespaceRowsDeleted", "originalPreserved", "physicalFreedBytes"]);
    const effects = value.effects as CompactionPlan["effects"];
    if (effects.vectorRowsDeleted !== 0 || effects.namespaceRowsDeleted !== 0 || effects.originalPreserved !== true || effects.physicalFreedBytes !== null ||
        JSON.stringify(value.steps) !== JSON.stringify(COMPACTION_STEPS) || JSON.stringify(value.preconditions) !== JSON.stringify(COMPACTION_PRECONDITIONS)) throw new Error("compaction-plan-operation-scope");
    return value as unknown as CompactionPlan;
}

/** 批准摘要包含计划、完整前序链与本条备注；不能把旧审核对象贴到另一个计划上。 */
export function compactionApprovalHash(planHash: string, review: Omit<CompactionReview, "approvalHash">): string { return hash(JSON.stringify(["sqlite-compaction-review-v1", planHash, review])); }

export function parseCompactionPlanRecord(raw: unknown): CompactionPlanRecord {
    const value = object(raw, ["version", "plan", "planHash", "reviews"]), plan = parseCompactionPlan(value.plan);
    if (value.version !== 1 || value.planHash !== hash(JSON.stringify(plan)) || !Array.isArray(value.reviews) || value.reviews.length > 1000) throw new Error("compaction-plan-record");
    let previous: string | null = null, previousTime = plan.createdAt;
    for (let i = 0; i < value.reviews.length; i++) {
        const review = object(value.reviews[i], ["revision", "decision", "reviewedAt", "note", "previousHash", "approvalHash"]);
        if (review.revision !== i + 1 || !["approved", "rejected"].includes(String(review.decision)) || !date(review.reviewedAt) || review.reviewedAt < previousTime ||
            typeof review.note !== "string" || !review.note.trim() || review.note.length > 2000 || review.previousHash !== previous) throw new Error("compaction-review-chain");
        const { approvalHash, ...body } = review;
        if (approvalHash !== compactionApprovalHash(String(value.planHash), body as unknown as Omit<CompactionReview, "approvalHash">)) throw new Error("compaction-review-digest");
        previous = String(approvalHash); previousTime = review.reviewedAt;
    }
    return value as unknown as CompactionPlanRecord;
}

/**
 * 只产生待保存的新审核版本，不写盘/执行；上层在项目锁内核对原生当前性与最后审核。
 * Java对照：纯DTO转换返回深拷贝，不让调用方随后修改旧对象而悄悄改变已审材料。
 */
export function appendCompactionReview(record: CompactionPlanRecord, decision: "approved" | "rejected", note: string, reviewedAt: string): CompactionPlanRecord {
    parseCompactionPlanRecord(record);
    const body = { revision: record.reviews.length + 1, decision, reviewedAt, note, previousHash: record.reviews.at(-1)?.approvalHash ?? null };
    return parseCompactionPlanRecord(structuredClone({ ...record, reviews: [...record.reviews, { ...body, approvalHash: compactionApprovalHash(record.planHash, body) }] }));
}
