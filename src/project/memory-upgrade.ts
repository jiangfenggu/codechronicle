/**
 * MEMORY-5b-1：仅在全新输出副本把明确选择的K/X v2账本升级到v3。
 * 先核对完整备份和原字节；隔离标记最后移除。失败副本不自动续跑，原目录永不替换。
 * Java对照：应用服务协调多个文件，没有跨文件事务；故保留每阶段证据并以guard控制可写性。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { loadProjectConfig } from "./config";
import { hash } from "./paths";
import { taskSignal } from "../cancellation";
import { assertBackupSpace, backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { backupConfigHash, backupIdentity, snapshotProjectBackup, validateBackupAuthority, inspectBackupClosure } from "./project-backup-snapshot";
import { backupJoin, BackupBudget, createBackupDirectory, newBackupDirectory, readBackupJson, writeBackupJson, transferBackupFile, inventoryBackup } from "./project-backup-files";
import { inMaintenance } from "./storage-maintenance";
import { COMPATIBILITY_FILE, RESTORE_IN_PROGRESS_FILE, parseStorageCompatibilityMarker } from "./storage-compatibility";
import { MEMORY_UPGRADES, ledgerRelative, memoryUpgradeRoot, memoryV3Candidate, parseMemoryUpgradePlan, readMemoryUpgrade, readUpgradeJson } from "./memory-upgrade-store";
import type { MemoryUpgradeHooks } from "./memory-upgrade-types";
import type { MaintenanceKind } from "./types";
import { evolutionExact } from "./evolution-validation";

const APPLICATION_ROOT = path.resolve(__dirname, "../..");
/** 新副本内原子替换，沿用既有文件权限；guard不代替操作系统权限，不能先放宽再补chmod。 */
function installCopy(root: string, relative: string, bytes: Buffer) {
    const file = backupJoin(root, relative), temporary = backupJoin(root, `${relative}.${randomUUID()}.tmp`);
    const mode = fs.existsSync(file) ? fs.lstatSync(file).mode & 0o777 : 0o600;
    const fd = fs.openSync(temporary, "wx", mode);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // 出错时保留临时文件；只读检查会报告额外现场，不删除以隐藏半写。
    backupJoin(root, relative); fs.renameSync(temporary, file);
}
function selection(kind: string): MaintenanceKind[] {
    if (!["knowledge", "experience", "both"].includes(kind)) throw new Error("memory-upgrade-kind-requires-knowledge-experience-or-both");
    return kind === "both" ? ["knowledge", "experience"] : [kind as MaintenanceKind];
}
/** 只写独立计划；原生项目需停机且完整备份精确覆盖当前output，不自动建立身份、账本或索引。 */
export async function planMemoryUpgrade(options: { config: string; profile?: string; kind: string; backup: string; output: string }) {
    const kinds = selection(options.kind), cfg = loadProjectConfig(options.config, options.profile);
    const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, options.config, options.backup, APPLICATION_ROOT]);
    return inMaintenance(cfg, async () => {
        const budget = new BackupBudget(), configHash = backupConfigHash(options.config), source = snapshotProjectBackup(cfg, "full-output", budget);
        const backup = loadCompleteBackup(options.backup);
        if (backup.manifest.backupKind !== "full-output" || backup.manifest.projectId !== source.projectId || backup.plan.outputRoot !== cfg.output || backup.plan.snapshotHash !== source.snapshotHash) throw new Error("memory-upgrade-requires-current-full-backup");
        const ledgers = kinds.map(kind => {
            const relative = ledgerRelative(kind), file = readUpgradeJson(cfg.output, relative, budget);
            const result = memoryV3Candidate(file.bytes, kind, source.projectId);
            return { kind, path: relative, sourceHash: file.sha256, targetHash: result.targetHash, revisions: result.ledger.revisions.length, appliedOperations: result.ledger.appliedOperations!.length };
        });
        const plan = parseMemoryUpgradePlan({ version: 1, kind: "memory-upgrade-plan", target: "memory-v3", operationId: randomUUID().replaceAll("-", ""), projectId: source.projectId, createdAt: new Date().toISOString(), protocolHash: backupProtocolHash(),
            config: { path: path.resolve(options.config), sha256: configHash, parsedHash: hash(JSON.stringify(cfg)), profile: options.profile ?? null }, sourceRoot: cfg.root, outputRoot: cfg.output, snapshotHash: source.snapshotHash,
            backup: { directory: backup.directory, manifestHash: backup.manifestHash }, previousCompatibilityHash: source.files.find(file => file.path === COMPATIBILITY_FILE)?.sha256 ?? null, ledgers });
        if (backupConfigHash(options.config) !== configHash || snapshotProjectBackup(cfg, "full-output", budget).snapshotHash !== source.snapshotHash) throw new Error("memory-upgrade-plan-source-changed");
        createBackupDirectory(directory);
        const planHash = writeBackupJson(directory, "plan.json", plan);
        return { status: "planned", directory, planHash, kind: options.kind, target: "memory-v3", execution: "explicit-run-to-new-output" };
    });
}

/**
 * 不覆盖已有输出、不在旧失败副本继续；每份新副本有完整原字节与确定性候选。
 * 只要guard尚在，普通写命令必须拒绝。源码/原output/备份没有业务写入，也不切换服务。
 */
export async function runMemoryUpgrade(options: { plan: string; expectedHash: string; output: string }, hooks: MemoryUpgradeHooks = {}) {
    if (!/^[a-f0-9]{64}$/.test(options.expectedHash) || fs.readdirSync(options.plan).sort().join(",") !== "plan.json") throw new Error("memory-upgrade-plan-directory");
    const saved = readBackupJson(options.plan, "plan.json", options.expectedHash), plan = parseMemoryUpgradePlan(saved.value);
    const cfg = loadProjectConfig(plan.config.path, plan.config.profile ?? undefined);
    const verifyConfig = () => {
        if (backupProtocolHash() !== plan.protocolHash || backupConfigHash(plan.config.path) !== plan.config.sha256 || hash(JSON.stringify(cfg)) !== plan.config.parsedHash || cfg.root !== plan.sourceRoot || cfg.output !== plan.outputRoot) throw new Error("memory-upgrade-config-or-protocol-changed");
    };
    verifyConfig();
    const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, options.plan, plan.config.path, plan.backup.directory, APPLICATION_ROOT]);
    const signal = hooks.signal ?? taskSignal(), budget = new BackupBudget(signal); budget.check();
    return inMaintenance(cfg, async () => {
        const source = snapshotProjectBackup(cfg, "full-output", budget), backup = loadCompleteBackup(plan.backup.directory, plan.backup.manifestHash);
        if (source.snapshotHash !== plan.snapshotHash || source.projectId !== plan.projectId || backup.plan.snapshotHash !== plan.snapshotHash || backup.manifest.backupKind !== "full-output" || backup.manifest.projectId !== plan.projectId || backup.plan.outputRoot !== cfg.output) throw new Error("memory-upgrade-source-or-backup-changed");
        const operationRoot = memoryUpgradeRoot(plan.operationId);
        if (backup.manifest.files.some(file => file.path.startsWith(operationRoot + "/"))) throw new Error("memory-upgrade-operation-conflict");
        assertBackupSpace(directory, backup.manifest.files.reduce((n, f) => n + f.bytes, 0) + 64000000);
        createBackupDirectory(directory);
        const guardHash = writeBackupJson(directory, RESTORE_IN_PROGRESS_FILE, { version: 1, kind: "memory-upgrade-in-progress", operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash });
        const extra = new Set<string>([RESTORE_IN_PROGRESS_FILE, `${operationRoot}/plan.json`]);
        try {
            writeBackupJson(directory, `${operationRoot}/plan.json`, plan);
            await hooks.point?.("before-copy"); budget.check();
            for (const relative of backup.manifest.directories) fs.mkdirSync(backupJoin(directory, relative), { recursive: true });
            for (const file of backup.manifest.files) {
                if (JSON.stringify(transferBackupFile(path.join(backup.directory, "output"), file.path, budget, directory)) !== JSON.stringify(file)) throw new Error("memory-upgrade-copy-changed");
            }
            await hooks.point?.("copied"); budget.check();
            for (const item of plan.ledgers) {
                const sourceFile = readUpgradeJson(directory, item.path, budget, item.sourceHash), candidate = memoryV3Candidate(sourceFile.bytes, item.kind, plan.projectId);
                if (candidate.targetHash !== item.targetHash) throw new Error("memory-upgrade-candidate-changed");
                const oldRelative = `${operationRoot}/source-${item.kind}.json`, candidateRelative = `${operationRoot}/candidate-${item.kind}.json`, installedRelative = `${operationRoot}/${item.kind}-installed.json`;
                fs.copyFileSync(backupJoin(directory, item.path), backupJoin(directory, oldRelative), fs.constants.COPYFILE_EXCL); extra.add(oldRelative);
                const old = fs.openSync(backupJoin(directory, oldRelative), "r+"); try { fs.fsyncSync(old); } finally { fs.closeSync(old); }
                readUpgradeJson(directory, oldRelative, budget, item.sourceHash);
                await hooks.point?.("source-preserved", item.kind); budget.check();
                const candidateHash = writeBackupJson(directory, candidateRelative, JSON.parse(candidate.target.toString("utf8"))); extra.add(candidateRelative);
                if (candidateHash !== item.targetHash) throw new Error("memory-upgrade-candidate-serialization");
                await hooks.point?.("candidate-verified", item.kind); budget.check();
                // 原子替换仅针对本次独占的新副本。guard保持，不能调用普通写入口绕过隔离。
                readUpgradeJson(directory, item.path, budget, item.sourceHash);
                readUpgradeJson(directory, candidateRelative, budget, item.targetHash);
                installCopy(directory, item.path, candidate.target);
                readUpgradeJson(directory, item.path, budget, item.targetHash);
                writeBackupJson(directory, installedRelative, { version: 1, kind: item.kind, operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash, sourceHash: item.sourceHash, targetHash: item.targetHash }); extra.add(installedRelative);
                await hooks.point?.("installed", item.kind); budget.check();
            }
            let formats: Record<string, number> = {};
            if (plan.previousCompatibilityHash) {
                const previous = readUpgradeJson(directory, COMPATIBILITY_FILE, budget, plan.previousCompatibilityHash);
                const marker = parseStorageCompatibilityMarker(previous.value); formats = marker.formats;
                const relative = `${operationRoot}/compatibility-before.json`;
                fs.copyFileSync(backupJoin(directory, COMPATIBILITY_FILE), backupJoin(directory, relative), fs.constants.COPYFILE_EXCL); extra.add(relative);
                const fd = fs.openSync(backupJoin(directory, relative), "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
            } else if (fs.existsSync(backupJoin(directory, COMPATIBILITY_FILE))) throw new Error("memory-upgrade-unexpected-marker");
            const compatibility = parseStorageCompatibilityMarker({ version: 1, kind: "project-storage-compatibility", projectId: plan.projectId, schemaEpoch: 3, minReaderEpoch: 3, minWriterEpoch: 3,
                formats: { ...formats, ...Object.fromEntries(plan.ledgers.map(l => [`${l.kind}-ledger`, 3])), "memory-upgrade": 1 } });
            const compatibilityHash = writeBackupJson(directory, `${operationRoot}/compatibility-after.json`, compatibility); extra.add(`${operationRoot}/compatibility-after.json`);
            installCopy(directory, COMPATIBILITY_FILE, Buffer.from(JSON.stringify(compatibility, null, 2) + "\n")); extra.add(COMPATIBILITY_FILE);
            await hooks.point?.("before-publish"); budget.check();
            const changed = new Set([...plan.ledgers.map(l => l.path), COMPATIBILITY_FILE]);
            for (const file of backup.manifest.files.filter(file => !changed.has(file.path))) if (JSON.stringify(transferBackupFile(directory, file.path, budget)) !== JSON.stringify(file)) throw new Error("memory-upgrade-unrelated-copy-changed");
            verifyConfig(); readBackupJson(options.plan, "plan.json", options.expectedHash);
            if (snapshotProjectBackup(cfg, "full-output", budget).snapshotHash !== plan.snapshotHash) throw new Error("memory-upgrade-original-changed");
            loadCompleteBackup(plan.backup.directory, plan.backup.manifestHash); validateBackupAuthority(directory, plan.projectId);
            for (const l of plan.ledgers) readUpgradeJson(directory, l.path, budget, l.targetHash);
            readUpgradeJson(directory, COMPATIBILITY_FILE, budget, compatibilityHash);
            const files = fs.readdirSync(backupJoin(directory, operationRoot)).sort().map(name => ({ name, hash: transferBackupFile(directory, `${operationRoot}/${name}`, budget).sha256 }));
            writeBackupJson(directory, `${operationRoot}/verified.json`, { version: 1, kind: "memory-upgrade-verified", operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash, files, compatibilityHash }); extra.add(`${operationRoot}/verified.json`);
            if (!readMemoryUpgrade(directory, plan.operationId, budget).verified) throw new Error("memory-upgrade-not-verified");
            const inventory = inventoryBackup(directory, budget), expectedFiles = new Set([...backup.manifest.files.map(f => f.path), ...extra]), expectedDirs = new Set(backup.manifest.directories);
            for (const f of expectedFiles) { const parts = f.split("/"); for (let i = 1; i < parts.length; i++) expectedDirs.add(parts.slice(0, i).join("/")); }
            if (inventory.files.length !== expectedFiles.size || inventory.files.some(f => !expectedFiles.has(f.path)) || inventory.directories.length !== expectedDirs.size || inventory.directories.some(d => !expectedDirs.has(d)) || inventory.exclusions.length) throw new Error("memory-upgrade-unexpected-inventory");
            inspectBackupClosure(directory, plan.projectId, inventory.files.filter(f => f.path !== RESTORE_IN_PROGRESS_FILE));
            await hooks.point?.("verified"); budget.check();
            // hook之后复核最后状态，测试注入/并发外部写入不能在verified之后绕过。
            for (const l of plan.ledgers) readUpgradeJson(directory, l.path, budget, l.targetHash);
            readUpgradeJson(directory, COMPATIBILITY_FILE, budget, compatibilityHash);
            const finalInventory = inventoryBackup(directory, budget);
            if (JSON.stringify(finalInventory) !== JSON.stringify(inventory)) throw new Error("memory-upgrade-final-copy-changed");
            if (snapshotProjectBackup(cfg, "full-output", budget).snapshotHash !== plan.snapshotHash) throw new Error("memory-upgrade-final-source-changed");
            verifyConfig(); readBackupJson(options.plan, "plan.json", options.expectedHash);
            if (readUpgradeJson(directory, RESTORE_IN_PROGRESS_FILE, budget).sha256 !== guardHash) throw new Error("memory-upgrade-guard-changed");
            fs.unlinkSync(backupJoin(directory, RESTORE_IN_PROGRESS_FILE));
            return { status: "complete", directory, operationId: plan.operationId, projectId: plan.projectId, target: "memory-v3", ledgers: plan.ledgers.map(l => l.kind), tasks: "not-replayed", service: "not-switched", source: "original-preserved" };
        } catch (error) {
            try { writeBackupJson(directory, `${operationRoot}/failure.json`, { version: 1, kind: "memory-upgrade-failure", operationId: plan.operationId, projectId: plan.projectId, planHash: options.expectedHash, status: signal?.aborted ? "interrupted" : "failed", reason: "new-copy-incomplete-original-preserved" }); } catch { /* 保留包括半写元数据在内的全部现场。 */ }
            throw error;
        }
    });
}

/** 只读副本历史；不访问旧源码/旧输出/网络，也不清除guard。 */
export function inspectMemoryUpgrade(output: string) {
    const root = backupJoin(output, MEMORY_UPGRADES), budget = new BackupBudget();
    if (!fs.existsSync(root)) return { status: "not-built", operations: [], execution: "read-only-no-replay" };
    const operations = [], handle = fs.opendirSync(root);
    try { for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
        if (operations.length >= 1000 || !entry.isDirectory() || entry.isSymbolicLink()) throw new Error("memory-upgrade-history-invalid");
        operations.push(readMemoryUpgrade(output, entry.name, budget));
    } } finally { handle.closeSync(); }
    const guarded = fs.existsSync(backupJoin(output, RESTORE_IN_PROGRESS_FILE));
    let projectId: string;
    try { projectId = backupIdentity(output); } catch {
        const guard = evolutionGuard(readUpgradeJson(output, RESTORE_IN_PROGRESS_FILE, budget).value);
        if (!operations.some(op => op.plan.operationId === guard.operationId && op.plan.projectId === guard.projectId && op.planHash === guard.planHash)) throw new Error("memory-upgrade-early-identity");
        projectId = guard.projectId;
    }
    if (operations.some(op => op.plan.projectId !== projectId)) throw new Error("memory-upgrade-project-mismatch");
    if (guarded) {
        const guard = evolutionGuard(readUpgradeJson(output, RESTORE_IN_PROGRESS_FILE, budget).value);
        if (guard.projectId !== projectId || !operations.some(op => op.plan.operationId === guard.operationId && op.planHash === guard.planHash)) throw new Error("memory-upgrade-guard-binding");
    }
    if (!guarded && operations.length) {
        const marker = parseStorageCompatibilityMarker(readUpgradeJson(output, COMPATIBILITY_FILE, budget).value);
        if (marker.projectId !== projectId || marker.minWriterEpoch < 3 || marker.minReaderEpoch < 3 || operations.some(op => op.plan.ledgers.some(l => marker.formats[`${l.kind}-ledger`] !== 3))) throw new Error("memory-upgrade-live-marker-invalid");
    }
    return { status: !guarded && operations.length && operations.every(op => op.verified && !op.failure) ? "complete" : "incomplete", projectId, guarded, operations, execution: "read-only-no-replay" };
}
function evolutionGuard(raw: unknown): { operationId: string; projectId: string; planHash: string } {
    const value = evolutionExact(raw, "version,kind,operationId,projectId,planHash");
    if (value.version !== 1 || value.kind !== "memory-upgrade-in-progress" || typeof value.operationId !== "string" || !/^[a-f0-9]{32}$/.test(value.operationId) || typeof value.projectId !== "string" || typeof value.planHash !== "string" || !/^[a-f0-9]{64}$/.test(value.planHash)) throw new Error("memory-upgrade-guard-invalid");
    return value as unknown as { operationId: string; projectId: string; planHash: string };
}
