/**
 * v3副本升级的严格计划/阶段读取器。完整历史可在源码离线时检查，GET不恢复、不重放。
 * source/candidate原字节分别保留，当前账本可以在成功升级后继续人审；历史成功与当前状态分开。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash } from "./paths";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { evolutionExact } from "./evolution-validation";
import { backupJoin, BackupBudget, readBackupJson, transferBackupFile } from "./project-backup-files";
import { parseStorageCompatibilityMarker, RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import type { MemoryUpgradePlan } from "./memory-upgrade-types";
import type { MaintenanceKind } from "./types";
export const MEMORY_UPGRADES = "storage/memory-upgrades";
export const ledgerRelative = (kind: MaintenanceKind) => kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const absolute = (v: unknown): v is string => typeof v === "string" && v.length <= 32000 && !/[\x00-\x1f]/.test(v) && (path.win32.isAbsolute(v) || path.posix.isAbsolute(v));
export function memoryUpgradeRoot(id: string): string { if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("memory-upgrade-id"); return `${MEMORY_UPGRADES}/${id}`; }
export function parseMemoryUpgradePlan(raw: unknown): MemoryUpgradePlan {
    const p = evolutionExact(raw, "version,kind,target,operationId,projectId,createdAt,protocolHash,config,sourceRoot,outputRoot,snapshotHash,backup,previousCompatibilityHash,ledgers");
    if (p.version !== 1 || p.kind !== "memory-upgrade-plan" || p.target !== "memory-v3" || typeof p.operationId !== "string" || !/^[a-f0-9]{32}$/.test(p.operationId) || typeof p.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(p.projectId) || typeof p.createdAt !== "string" || !Number.isFinite(Date.parse(p.createdAt)) || ![p.protocolHash, p.snapshotHash].every(sha) || p.previousCompatibilityHash !== null && !sha(p.previousCompatibilityHash) || !absolute(p.sourceRoot) || !absolute(p.outputRoot)) throw new Error("memory-upgrade-plan-invalid");
    const c = evolutionExact(p.config, "path,sha256,parsedHash,profile"), b = evolutionExact(p.backup, "directory,manifestHash");
    if (!absolute(c.path) || !sha(c.sha256) || !sha(c.parsedHash) || c.profile !== null && (typeof c.profile !== "string" || !c.profile.trim()) || !absolute(b.directory) || !sha(b.manifestHash)) throw new Error("memory-upgrade-input-invalid");
    if (!Array.isArray(p.ledgers) || p.ledgers.length < 1 || p.ledgers.length > 2) throw new Error("memory-upgrade-selection");
    const kinds = new Set<string>();
    for (const rawLedger of p.ledgers) {
        const l = evolutionExact(rawLedger, "kind,path,sourceHash,targetHash,revisions,appliedOperations");
        if (!["knowledge", "experience"].includes(String(l.kind)) || l.path !== ledgerRelative(l.kind as MaintenanceKind) || kinds.has(String(l.kind)) || !sha(l.sourceHash) || !sha(l.targetHash) || [l.revisions, l.appliedOperations].some(n => !Number.isSafeInteger(n) || Number(n) < 0 || Number(n) > 10000)) throw new Error("memory-upgrade-ledger-invalid");
        kinds.add(String(l.kind));
    }
    return raw as MemoryUpgradePlan;
}

/** 确定性转换仅替换外壳版本并增加空导入回执；旧修订/维护回执按JSON值完整保留。 */
export function memoryV3Candidate(bytes: Buffer, kind: MaintenanceKind, projectId: string) {
    if (bytes.length > 8000000) throw new Error("memory-upgrade-source-size");
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    const ledger = kind === "knowledge" ? parseKnowledgeLedger(raw, projectId) : parseExperienceLedger(raw, projectId);
    if (ledger.version !== 2) throw new Error("memory-upgrade-requires-v2-use-explicit-legacy-migration-first");
    const result = { ...ledger, version: 3 as const, candidateImports: [] };
    if (kind === "knowledge") parseKnowledgeLedger(result, projectId); else parseExperienceLedger(result, projectId);
    const target = Buffer.from(JSON.stringify(result, null, 2) + "\n");
    if (target.length > 8000000) throw new Error("memory-upgrade-ledger-size");
    return { ledger, target, targetHash: hash(target) };
}
export function readUpgradeJson(root: string, relative: string, budget: BackupBudget, expected?: string) {
    const stat = fs.lstatSync(backupJoin(root, relative)); budget.read(stat.size);
    return readBackupJson(root, relative, expected);
}

/** 原生升级现场解释：阶段文件都存在并相连才完成；failure优先，半写记录只报告异常。 */
export function readMemoryUpgrade(root: string, id: string, budget = new BackupBudget()) {
    const dir = memoryUpgradeRoot(id), names: string[] = [], handle = fs.opendirSync(backupJoin(root, dir));
    try { for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (names.length >= 12 || !entry.isFile() || entry.isSymbolicLink()) throw new Error("memory-upgrade-layout"); names.push(entry.name);
    } } finally { handle.closeSync(); }
    const saved = readUpgradeJson(root, `${dir}/plan.json`, budget), plan = parseMemoryUpgradePlan(saved.value);
    if (plan.operationId !== id) throw new Error("memory-upgrade-identity");
    const allowed = new Set(["plan.json", "compatibility-before.json", "compatibility-after.json", "verified.json", "failure.json", ...plan.ledgers.flatMap(l => [`source-${l.kind}.json`, `candidate-${l.kind}.json`, `${l.kind}-installed.json`])]);
    if (names.some(name => !allowed.has(name))) throw new Error("memory-upgrade-unknown-file");
    const stages: { kind: MaintenanceKind; installed: boolean; sourceHash: string | null; candidateHash: string | null; current: string }[] = [];
    for (const item of plan.ledgers) {
        const sourceName = `source-${item.kind}.json`, candidateName = `candidate-${item.kind}.json`, installedName = `${item.kind}-installed.json`;
        let candidateHash: string | null = null, sourceHash: string | null = null;
        if (names.includes(sourceName)) {
            const source = readUpgradeJson(root, `${dir}/${sourceName}`, budget, item.sourceHash), candidate = memoryV3Candidate(source.bytes, item.kind, plan.projectId);
            if (candidate.targetHash !== item.targetHash || candidate.ledger.revisions.length !== item.revisions || candidate.ledger.appliedOperations!.length !== item.appliedOperations) throw new Error("memory-upgrade-candidate-proof");
            sourceHash = source.sha256;
            if (names.includes(candidateName)) {
                const file = readUpgradeJson(root, `${dir}/${candidateName}`, budget, item.targetHash);
                if (!file.bytes.equals(candidate.target)) throw new Error("memory-upgrade-candidate-bytes"); candidateHash = file.sha256;
            }
        } else if (names.includes(candidateName) || names.includes(installedName)) throw new Error("memory-upgrade-stage-gap");
        if (names.includes(installedName)) {
            const record = evolutionExact(readUpgradeJson(root, `${dir}/${installedName}`, budget).value, "version,kind,operationId,projectId,planHash,sourceHash,targetHash");
            if (!candidateHash || record.version !== 1 || record.kind !== item.kind || record.operationId !== id || record.projectId !== plan.projectId || record.planHash !== saved.sha256 || record.sourceHash !== item.sourceHash || record.targetHash !== item.targetHash) throw new Error("memory-upgrade-installed-binding");
        }
        let current = "missing-or-invalid";
        try { const live = readUpgradeJson(root, item.path, budget), ledger = item.kind === "knowledge" ? parseKnowledgeLedger(live.value, plan.projectId) : parseExperienceLedger(live.value, plan.projectId);
            current = live.sha256 === item.targetHash ? "same-as-installed" : ledger.version === 3 ? "subsequently-changed-v3" : "not-v3";
        } catch { /* 升级早期可能尚未复制权威账本；不读取源目录补全。 */ }
        stages.push({ kind: item.kind, installed: names.includes(installedName), sourceHash, candidateHash, current });
    }
    let previousMarker: ReturnType<typeof parseStorageCompatibilityMarker> | null = null;
    if (names.includes("compatibility-before.json")) {
        if (!plan.previousCompatibilityHash) throw new Error("memory-upgrade-unexpected-marker");
        previousMarker = parseStorageCompatibilityMarker(readUpgradeJson(root, `${dir}/compatibility-before.json`, budget, plan.previousCompatibilityHash).value);
    }
    let compatibilityHash: string | null = null;
    if (names.includes("compatibility-after.json")) {
        if (stages.some(s => !s.installed) || plan.previousCompatibilityHash && !names.includes("compatibility-before.json")) throw new Error("memory-upgrade-marker-stage-gap");
        const markerFile = readUpgradeJson(root, `${dir}/compatibility-after.json`, budget), marker = parseStorageCompatibilityMarker(markerFile.value);
        if (marker.projectId !== plan.projectId || marker.schemaEpoch < 3 || marker.minReaderEpoch < 3 || marker.minWriterEpoch < 3 || plan.ledgers.some(l => marker.formats[`${l.kind}-ledger`] !== 3)) throw new Error("memory-upgrade-marker-invalid");
        const expectedFormats = { ...(previousMarker?.formats ?? {}), ...Object.fromEntries(plan.ledgers.map(l => [`${l.kind}-ledger`, 3])), "memory-upgrade": 1 };
        if (JSON.stringify(marker.formats) !== JSON.stringify(expectedFormats) || previousMarker && (marker.schemaEpoch < previousMarker.schemaEpoch || marker.minReaderEpoch < previousMarker.minReaderEpoch || marker.minWriterEpoch < previousMarker.minWriterEpoch)) throw new Error("memory-upgrade-marker-preservation");
        compatibilityHash = markerFile.sha256;
    }
    let verified = false;
    if (names.includes("verified.json")) {
        const value = evolutionExact(readUpgradeJson(root, `${dir}/verified.json`, budget).value, "version,kind,operationId,projectId,planHash,files,compatibilityHash");
        const files = names.filter(n => !["verified.json", "failure.json"].includes(n)).sort().map(name => { const f = transferBackupFile(root, `${dir}/${name}`, budget); return { name, hash: f.sha256 }; });
        if (!compatibilityHash || value.version !== 1 || value.kind !== "memory-upgrade-verified" || value.operationId !== id || value.projectId !== plan.projectId || value.planHash !== saved.sha256 || value.compatibilityHash !== compatibilityHash || JSON.stringify(value.files) !== JSON.stringify(files)) throw new Error("memory-upgrade-verified-invalid");
        verified = true;
    }
    let failure: string | null = null;
    if (names.includes("failure.json")) {
        const f = evolutionExact(readUpgradeJson(root, `${dir}/failure.json`, budget).value, "version,kind,operationId,projectId,planHash,status,reason");
        if (f.version !== 1 || f.kind !== "memory-upgrade-failure" || f.operationId !== id || f.projectId !== plan.projectId || f.planHash !== saved.sha256 || !["failed", "interrupted"].includes(String(f.status)) || f.reason !== "new-copy-incomplete-original-preserved") throw new Error("memory-upgrade-failure-invalid");
        failure = String(f.status);
    }
    return { plan, planHash: saved.sha256, stages, verified, failure, compatibilityHash, status: failure ?? (verified ? "verified" : "incomplete"), guarded: fs.existsSync(backupJoin(root, RESTORE_IN_PROGRESS_FILE)) };
}
