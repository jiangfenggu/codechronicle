/**
 * 紧凑化应用层：原生锁/独立开关/完整备份/保护闭包→不可变计划→人审→候选→安装。
 * 普通apply对既有尝试只读返回，不自动重放。resume只继续已证明同一批准、同一候选的阶段。
 * Java对照：UseCase组合已有Repository/ProcessBuilder/锁，而不是向CLI暴露任意SQL。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { hash, safeJoin, validateOutput } from "./paths";
import { taskSignal } from "../cancellation";
import { readCacheFile } from "./cache-storage";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { storageId, writeStorageRecord } from "./storage-maintenance-store";
import { inMaintenance, inspectVectorDatabase, verifyBackup, verifyProtection } from "./storage-maintenance";
import { backupIdentity, snapshotProjectBackup } from "./project-backup-snapshot";
import { backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { BackupBudget, inventoryCompactionGuard } from "./project-backup-files";
import { vectorFiles, sameVectorFiles, vectorFile } from "./vector-database-files";
import { appendCompactionReview, parseCompactionPlanRecord, COMPACTION_STEPS, COMPACTION_PRECONDITIONS } from "./storage-compaction-plan";
import { loadCompactionPlan, compactionPlanPath, compactionOperationRoot, readCompactionOperation, saveCompactionOperationRecord } from "./storage-compaction-store";
import { executeCompactCandidate, prepareCompactInstallation } from "./sqlite-compaction-execution";
import { inspectCompactInstallation, installCompactCandidate, compactInstallationBinding } from "./sqlite-compaction-install";
import type { CompactionPlanRecord } from "./storage-compaction-plan";
import type { CompactCandidate, CompactInstallReady } from "./sqlite-compaction-types";
import type { ProjectConfig } from "./types";

export interface CompactionApplyInput { id: string; expectedHash: string; approvalHash: string; operationId: string }
export interface CompactionHooks { signal?: AbortSignal; timeoutMs?: number; point?: (phase: string) => void }
/** 新阶段创建前预检完整候选、原库保留和日志余量，不把结果当实际空间预留。 */
function checkSpace(cfg: ProjectConfig, additional: bigint) {
    const settings = storageMaintenanceSettings(cfg), stat = fs.statfsSync(cfg.output, { bigint: true });
    if (stat.bavail * stat.bsize < additional + BigInt(settings.minFreeBytes)) throw new Error("compaction-insufficient-space");
}
function authorize(cfg: ProjectConfig) {
    const settings = storageMaintenanceSettings(cfg);
    if (!settings.enabled || settings.allowSqliteCompaction !== true) throw new Error("SQLite紧凑化默认关闭，需要独立allowSqliteCompaction");
    validateOutput(cfg.root, cfg.output); return settings;
}
const identityHash = (cfg: ProjectConfig) => readCacheFile(cfg.output, "knowledge/project-identity.json", 4096).hash;

/** 忽略本次操作自身记录的新增；任何其他权威/来源/报告变动仍令计划过期。数据库逻辑另独立核验。 */
function protectionHash(cfg: ProjectConfig, id: string) {
    verifyProtection(cfg);
    const inventory = snapshotProjectBackup(cfg, "full-output", new BackupBudget());
    const self = (relative: string) => relative === compactionPlanPath(id) || relative.startsWith(compactionOperationRoot(id) + "/");
    return hash(JSON.stringify(inventory.files.filter(file => !self(file.path) && !/^rag\/vectors\.sqlite(?:-wal|-shm)?$/.test(file.path)).map(file => [file.path, file.bytes, file.sha256])));
}

/**
 * 安装中可能存在合法双链接，不能让普通备份读取器绕过其nlink保护。
 * 先核安装自身，再单独核其余文件与原已完整闭包的材料摘要，任何新增引用/规则变化仍拒绝。
 */
function verifyResumeProtection(cfg: ProjectConfig, record: CompactionPlanRecord) {
    const bound = compactInstallationBinding(cfg.output, record.plan.id), state = inspectCompactInstallation(cfg.output, record.plan.id);
    if (!bound || state.status === "conflict" || bound.planHash !== record.planHash || bound.approvalHash !== record.reviews.at(-1)?.approvalHash || bound.protocolHash !== record.plan.protocolHash) throw new Error("compaction-resume-binding-conflict");
    const files = inventoryCompactionGuard(cfg.output, record.plan.id, new BackupBudget());
    if (hash(JSON.stringify(files.map(file => [file.path, file.bytes, file.sha256]))) !== record.plan.protectionHash) throw new Error("compaction-resume-protection-stale");
}
function materials(cfg: ProjectConfig, record: CompactionPlanRecord) {
    const plan = record.plan;
    if (backupIdentity(cfg.output) !== plan.projectId || identityHash(cfg) !== plan.identityHash || backupProtocolHash() !== plan.protocolHash || hash(JSON.stringify(cfg)) !== plan.configHash) throw new Error("compaction-plan-stale-identity-config-protocol");
    if (loadCompleteBackup(plan.backup.directory, plan.backup.manifestHash).manifest.projectId !== plan.projectId) throw new Error("compaction-backup-project");
}
async function beforeWrite(cfg: ProjectConfig, record: CompactionPlanRecord, signal?: AbortSignal) {
    materials(cfg, record);
    const current = await inspectVectorDatabase(cfg, signal);
    if (!sameVectorFiles(current, record.plan.database) || current.contentHash !== record.plan.database.contentHash || current.metadataHash !== record.plan.database.metadataHash) throw new Error("compaction-database-stale");
    await verifyBackup(cfg, record.plan.backup.directory, current, record.plan.backup.manifestHash, signal);
    if (protectionHash(cfg, record.plan.id) !== record.plan.protectionHash) throw new Error("compaction-protection-stale");
    return current;
}

/** 只读原库并保存未批准计划；完整备份验证与默认关闭开关都先于任何候选创建。 */
export async function planStorageCompaction(cfg: ProjectConfig, backupDirectory: string): Promise<CompactionPlanRecord> {
    const settings = authorize(cfg);
    return inMaintenance(cfg, async () => {
        const id = randomUUID().replaceAll("-", ""), projectId = backupIdentity(cfg.output), database = await inspectVectorDatabase(cfg);
        const backup = await verifyBackup(cfg, backupDirectory, database);
        const plan = { version: 1, kind: "sqlite-compaction-plan", operationKind: "sqlite-compact", id, projectId, createdAt: new Date().toISOString(),
            protocolHash: backupProtocolHash(), configHash: hash(JSON.stringify(cfg)), identityHash: identityHash(cfg), database, snapshotHash: hash(JSON.stringify(database)),
            protectionHash: protectionHash(cfg, id), backup, steps: [...COMPACTION_STEPS], preconditions: [...COMPACTION_PRECONDITIONS],
            limits: { maxDatabaseBytes: settings.maxDatabaseBytes, minFreeBytes: settings.minFreeBytes, maxRecordBytes: settings.maxPlanBytes },
            effects: { vectorRowsDeleted: 0, namespaceRowsDeleted: 0, originalPreserved: true, physicalFreedBytes: null } };
        const record = parseCompactionPlanRecord({ version: 1, plan, planHash: hash(JSON.stringify(plan)), reviews: [] });
        if (!sameVectorFiles(vectorFiles(cfg.output, settings.maxDatabaseBytes), database)) throw new Error("compaction-plan-source-drift");
        checkSpace(cfg, BigInt(settings.maxPlanBytes) * 5n);
        writeStorageRecord(cfg.output, compactionPlanPath(id), record, settings.maxPlanBytes); return record;
    });
}

/** 人审只追加精确批准/驳回，不会顺带创建候选或checkpoint。 */
export async function reviewStorageCompaction(cfg: ProjectConfig, input: { id: string; expectedHash: string; decision: "accept" | "reject"; note: string }) {
    const settings = authorize(cfg); storageId(input.id);
    if (Object.keys(input).sort().join(",") !== "decision,expectedHash,id,note" || !["accept", "reject"].includes(input.decision)) throw new Error("compaction-review-input");
    return inMaintenance(cfg, async () => {
        const record = loadCompactionPlan(cfg.output, input.id, settings.maxPlanBytes);
        if (record.planHash !== input.expectedHash || fs.existsSync(safeJoin(cfg.output, compactionOperationRoot(input.id)))) throw new Error("compaction-review-stale-or-started");
        materials(cfg, record); if (input.decision === "accept") await beforeWrite(cfg, record);
        const updated = appendCompactionReview(record, input.decision === "accept" ? "approved" : "rejected", input.note, new Date().toISOString());
        checkSpace(cfg, BigInt(settings.maxPlanBytes) * 2n);
        writeStorageRecord(cfg.output, compactionPlanPath(input.id), updated, settings.maxPlanBytes, true); return updated;
    });
}

/** 只读状态，区分历史完成记录与当前库随后发生的变化；绝不打开SQLite或重放写动作。 */
export function statusStorageCompaction(cfg: ProjectConfig, operationId: string) {
    validateOutput(cfg.root, cfg.output); storageId(operationId);
    const saved = readCompactionOperation(cfg.output, operationId, storageMaintenanceSettings(cfg).maxPlanBytes);
    if (!saved) return { status: "not-started", operationId, execution: "inspection-only" };
    if (saved.record.plan.projectId !== backupIdentity(cfg.output)) throw new Error("compaction-status-project");
    const installed = inspectCompactInstallation(cfg.output, operationId);
    return { status: installed.status === "conflict" ? "conflict" : saved.result ? "complete" : saved.stage, operationId, stage: saved.stage,
        historicalComplete: saved.result !== null, installation: installed, execution: "inspection-only" };
}

async function apply(cfg: ProjectConfig, input: CompactionApplyInput, resume: boolean, hooks: CompactionHooks) {
    const settings = authorize(cfg); storageId(input.id);
    if (Object.keys(input).sort().join(",") !== "approvalHash,expectedHash,id,operationId" || input.operationId !== input.id || !/^[a-f0-9]{64}$/.test(input.expectedHash) || !/^[a-f0-9]{64}$/.test(input.approvalHash)) throw new Error("compaction-apply-input");
    const signal = hooks.signal ?? taskSignal(); signal?.throwIfAborted();
    return inMaintenance(cfg, async () => {
        const record = loadCompactionPlan(cfg.output, input.id, settings.maxPlanBytes), plan = record.plan;
        if (record.planHash !== input.expectedHash || record.reviews.at(-1)?.decision !== "approved" || record.reviews.at(-1)?.approvalHash !== input.approvalHash) throw new Error("compaction-approval-mismatch");
        const point = (name: string) => { hooks.point?.(name); signal?.throwIfAborted(); };
        const save = (name: Parameters<typeof saveCompactionOperationRecord>[2], value: unknown) => saveCompactionOperationRecord(cfg.output, input.id, name, value, settings.maxPlanBytes);
        const saved = readCompactionOperation(cfg.output, input.id, settings.maxPlanBytes);
        if (saved) {
            if (JSON.stringify(saved.record) !== JSON.stringify(record)) throw new Error("compaction-operation-rebound");
            if (!resume || saved.result) return statusStorageCompaction(cfg, input.id);
        } else {
            if (resume) throw new Error("compaction-resume-not-started");
            await beforeWrite(cfg, record, signal); checkSpace(cfg, BigInt(plan.database.bytes + plan.database.wal.bytes) * 2n + BigInt(settings.maxPlanBytes) * 10n); point("before-prepared");
            const directory = safeJoin(cfg.output, compactionOperationRoot(input.id)); fs.mkdirSync(path.dirname(directory), { recursive: true });
            fs.mkdirSync(safeJoin(cfg.output, compactionOperationRoot(input.id))); save("prepared", record);
            point("prepared");
        }
        materials(cfg, record);
        let candidate: CompactCandidate | null = saved?.candidate ?? null, ready: CompactInstallReady | null = saved?.ready ?? null;
        const workerInput = { version: 1 as const, action: "candidate" as const, output: cfg.output, projectId: plan.projectId, operationId: input.id, maxBytes: settings.maxDatabaseBytes, minFreeBytes: settings.minFreeBytes, expected: plan.database };
        if (!candidate) {
            // 既有prepared但候选回执缺失，不自动再跑VACUUM；需要核对现场后新计划/新操作。
            if (resume) return statusStorageCompaction(cfg, input.id);
            await beforeWrite(cfg, record, signal); candidate = await executeCompactCandidate(workerInput, { signal, timeoutMs: hooks.timeoutMs }); save("candidate", candidate); point("candidate-verified");
        }
        if (!ready) {
            const actualCandidate = vectorFile(cfg.output, candidate.path, settings.maxDatabaseBytes);
            if (JSON.stringify(actualCandidate) !== JSON.stringify(candidate.identity)) throw new Error("compaction-candidate-changed");
            if (protectionHash(cfg, input.id) !== plan.protectionHash) throw new Error("compaction-protection-stale");
            if (saved?.checkpointIntent) {
                // 中断后只观察结果，不再次checkpoint；没有sidecar且完整逻辑保持才可记录ready。
                const current = await inspectVectorDatabase(cfg, signal);
                if (current.contentHash !== plan.database.contentHash || current.schemaHash !== plan.database.schemaHash || current.metadataHash !== plan.database.metadataHash || current.wal.exists || current.shm.exists) return statusStorageCompaction(cfg, input.id);
                ready = { version: 1, kind: "sqlite-compaction-install-ready", projectId: plan.projectId, operationId: input.id, snapshot: current };
            } else {
                await beforeWrite(cfg, record, signal);
                save("checkpoint-intent", { version: 1, kind: "sqlite-compaction-checkpoint-intent", operationId: input.id, planHash: record.planHash, approvalHash: input.approvalHash, candidateHash: hash(JSON.stringify(candidate)) }); point("checkpoint-intent");
                ready = await prepareCompactInstallation({ ...workerInput, action: "prepare-install" }, { signal, timeoutMs: hooks.timeoutMs }); point("checkpoint-complete");
            }
            save("ready", ready); point("ready");
        }
        materials(cfg, record);
        checkSpace(cfg, BigInt(settings.maxPlanBytes) * 8n);
        if (saved?.stage === "installing") verifyResumeProtection(cfg, record);
        else if (protectionHash(cfg, input.id) !== plan.protectionHash) throw new Error("compaction-protection-stale");
        const install = await installCompactCandidate(cfg.output, { version: 1, kind: "sqlite-compaction-install-binding", operationId: input.id, projectId: plan.projectId,
            planHash: record.planHash, approvalHash: input.approvalHash, protocolHash: plan.protocolHash, maxBytes: settings.maxDatabaseBytes, before: ready.snapshot, candidate }, async () => {
                const observed = await inspectVectorDatabase(cfg, signal);
                if (observed.contentHash !== plan.database.contentHash || observed.schemaHash !== plan.database.schemaHash || observed.metadataHash !== plan.database.metadataHash) throw new Error("compaction-installed-data-mismatch");
                materials(cfg, record);
                if (protectionHash(cfg, input.id) !== plan.protectionHash) throw new Error("compaction-protected-material-changed-during-install");
            }, { resume: saved?.stage === "installing", signal, point });
        if (install.status !== "complete") return statusStorageCompaction(cfg, input.id);
        save("result", { version: 1, kind: "sqlite-compaction-result", operationId: input.id, projectId: plan.projectId, planHash: record.planHash, approvalHash: input.approvalHash, bindingHash: install.bindingHash, status: "complete" });
        return statusStorageCompaction(cfg, input.id);
    });
}

export const applyStorageCompaction = (cfg: ProjectConfig, input: CompactionApplyInput, hooks: CompactionHooks = {}) => apply(cfg, input, false, hooks);
export const resumeStorageCompaction = (cfg: ProjectConfig, input: CompactionApplyInput, hooks: CompactionHooks = {}) => apply(cfg, input, true, hooks);

/** CLI按固定计划位置选择协议，随机ID碰撞时拒绝，不能把checkpoint批准解释成紧凑化许可。 */
export function usesCompactionPlan(cfg: ProjectConfig, id: string): boolean {
    storageId(id);
    const compact = fs.existsSync(safeJoin(cfg.output, compactionPlanPath(id)));
    if (compact && fs.existsSync(safeJoin(cfg.output, `maintenance/storage-plans/${id}.json`))) throw new Error("storage-plan-kind-ambiguous");
    return compact;
}
