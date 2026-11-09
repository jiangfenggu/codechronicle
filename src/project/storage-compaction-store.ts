/**
 * 紧凑化记录仓储：保存协议，查询进度，但不自行扫描/安装SQLite。
 * 所有路径由32位operationId派生。普通apply发现旧prepared时必须先读此记录，不重放候选或checkpoint。
 */
import * as fs from "node:fs";
import { safeJoin, hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { storageId, writeStorageRecord } from "./storage-maintenance-store";
import { parseContractJson } from "./contract-json-source";
import { parseCompactionPlanRecord } from "./storage-compaction-plan";
import { parseCompactCandidate } from "./sqlite-compaction-execution";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { readCompactInstallHistory } from "./sqlite-compaction-install";
import type { CompactionPlanRecord } from "./storage-compaction-plan";
import type { CompactInstallReady, CompactCandidate } from "./sqlite-compaction-types";
import { listStorageMetadata, readStorageMetadata, type StorageMetadataObserver } from "./storage-metadata-read";

export const compactionPlanPath = (id: string) => `maintenance/sqlite-compaction-plans/${storageId(id)}.json`;
export const compactionOperationRoot = (id: string) => `maintenance/sqlite-compactions/${storageId(id)}`;
const exact = (raw: unknown, keys: string): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).sort().join(",") === keys;

/** 维护记录严格UTF-8/JSON，重复键不能借JSON.parse的最后覆盖规则改写批准语义。 */
function readCompactJson(output: string, relative: string, maxBytes: number, accountRead?: (bytes: number) => void): unknown {
    const stat = fs.lstatSync(safeJoin(output, relative));
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("compaction-record-budget-or-identity");
    accountRead?.(stat.size + 1);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readCacheFile(output, relative, stat.size).bytes);
    parseContractJson(text, 400000, 32); return JSON.parse(text) as unknown;
}

/** 计划文件和操作prepared都用同一解析器，不能跨计划ID借用审核。 */
export function loadCompactionPlan(output: string, id: string, maxBytes: number): CompactionPlanRecord {
    const result = parseCompactionPlanRecord(readCompactJson(output, compactionPlanPath(id), maxBytes));
    if (result.plan.id !== id) throw new Error("compaction-plan-file-id"); return result;
}

/** 非JSON数据库文件由固定worker或安装层创建，本函数只能保存固定名字的操作记录。 */
export function saveCompactionOperationRecord(output: string, id: string, name: "prepared" | "candidate" | "checkpoint-intent" | "ready" | "result", value: unknown, maxBytes: number): void {
    if (!["prepared", "candidate", "checkpoint-intent", "ready", "result"].includes(name)) throw new Error("compaction-operation-record-name");
    writeStorageRecord(output, `${compactionOperationRoot(id)}/${name}.json`, value, maxBytes);
}

/**
 * 原子步骤未完成时仍返回阶段；不生成缺失回执，不以目录存在冒充已安装。
 * 候选SQLite暂时缺失可由install的物理状态解释，逻辑元数据依然严格校验。
 */
export function readCompactionOperation(output: string, id: string, maxBytes: number, accountRead?: (bytes: number) => void, observer?: StorageMetadataObserver) {
    const relative = compactionOperationRoot(id), entries = listStorageMetadata(output, relative, 12, observer);
    if (entries === null) return null;
    if (entries.some(entry => entry.kind !== (entry.name === "install" ? "directory" : "file"))) throw new Error("compaction-operation-layout");
    const names = entries.map(entry => entry.name);
    const allowed = new Set(["prepared.json", "candidate.json", "checkpoint-intent.json", "ready.json", "result.json", "candidate.sqlite", "candidate.sqlite-wal", "candidate.sqlite-shm", "original.sqlite", "install"]);
    if (!names.includes("prepared.json") || names.some(name => !allowed.has(name))) throw new Error("compaction-operation-layout");
    const readJson = (name: string) => readStorageMetadata(output, `${relative}/${name}`, maxBytes, accountRead, observer).value;
    const record = parseCompactionPlanRecord(readJson("prepared.json"));
    if (record.plan.id !== id || record.reviews.at(-1)?.decision !== "approved") throw new Error("compaction-prepared-approval");
    const plan = record.plan, approvalHash = record.reviews.at(-1)!.approvalHash;
    const read = (name: string) => names.includes(name + ".json") ? readJson(name + ".json") : null;
    const rawCandidate = read("candidate");
    const candidate: CompactCandidate | null = rawCandidate === null ? null : parseCompactCandidate(rawCandidate, { version: 1, action: "candidate", output, projectId: plan.projectId, operationId: id, maxBytes: plan.limits.maxDatabaseBytes, minFreeBytes: plan.limits.minFreeBytes, expected: plan.database });
    const intent = read("checkpoint-intent");
    if (intent !== null && (!candidate || !exact(intent, "approvalHash,candidateHash,kind,operationId,planHash,version") || intent.version !== 1 || intent.kind !== "sqlite-compaction-checkpoint-intent" ||
        intent.operationId !== id || intent.planHash !== record.planHash || intent.approvalHash !== approvalHash || intent.candidateHash !== hash(JSON.stringify(candidate)))) throw new Error("compaction-checkpoint-intent");
    const rawReady = read("ready"); let ready: CompactInstallReady | null = null;
    if (rawReady !== null) {
        if (!intent || !exact(rawReady, "kind,operationId,projectId,snapshot,version") || rawReady.version !== 1 || rawReady.kind !== "sqlite-compaction-install-ready" || rawReady.operationId !== id || rawReady.projectId !== plan.projectId) throw new Error("compaction-ready-binding");
        const snapshot = parseVectorSnapshot(rawReady.snapshot);
        if (snapshot.contentHash !== plan.database.contentHash || snapshot.schemaHash !== plan.database.schemaHash || snapshot.metadataHash !== plan.database.metadataHash || snapshot.userVersion !== plan.database.userVersion || snapshot.wal.exists || snapshot.shm.exists) throw new Error("compaction-ready-data");
        ready = rawReady as unknown as CompactInstallReady;
    }
    if (names.includes("install") && !ready) throw new Error("compaction-install-without-ready");
    const result = read("result");
    if (result !== null && (!ready || !exact(result, "approvalHash,bindingHash,kind,operationId,planHash,projectId,status,version") || result.version !== 1 || result.kind !== "sqlite-compaction-result" ||
        result.status !== "complete" || result.projectId !== plan.projectId || result.operationId !== id || result.planHash !== record.planHash || result.approvalHash !== approvalHash || typeof result.bindingHash !== "string" || !/^[a-f0-9]{64}$/.test(result.bindingHash))) throw new Error("compaction-result-binding");
    if (result !== null) {
        const history = readCompactInstallHistory(output, id, accountRead, observer);
        if (!history || history.journals.at(-1)?.stage !== "verified" || history.bindingHash !== result.bindingHash || history.binding.planHash !== record.planHash ||
            history.binding.approvalHash !== approvalHash || history.binding.protocolHash !== plan.protocolHash || history.binding.projectId !== plan.projectId ||
            JSON.stringify(history.binding.before) !== JSON.stringify(ready!.snapshot) || JSON.stringify(history.binding.candidate) !== JSON.stringify(candidate)) throw new Error("compaction-result-install-not-proven");
    }
    return { record, candidate, checkpointIntent: intent, ready, result, stage: result ? "complete-recorded" : names.includes("install") ? "installing" : ready ? "ready" : intent ? "checkpoint-outcome-unknown" : candidate ? "candidate-verified" : "prepared" };
}
