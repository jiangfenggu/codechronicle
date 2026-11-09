/**
 * 固定SQLite紧凑化worker：从原库的一致读取事务复制工作库，再VACUUM INTO独占候选。
 * 不安装候选、不删除namespace、不修改权威账本。主进程必须先持有维护锁并核验完整备份/审批。
 * 同步SQLite计算留在子进程中，父进程才可以真实终止超时或取消，半成品保留而不重放。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { assertCacheRoot } from "./cache-storage";
import { safeJoin, isWithin } from "./paths";
import { describeVectorData } from "./vector-database";
import { vectorDatabaseVersion } from "./vector-v2";
import { prepareVectorRead, vectorFile, vectorFiles, sameVectorFiles } from "./vector-database-files";
import { backupIdentity } from "./project-backup-snapshot";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { parseContractJson } from "./contract-json-source";
import type { CompactCandidate, CompactData, CompactWorkerInput, CompactInstallReady } from "./sqlite-compaction-types";

/** 不比较物理页布局：VACUUM会改变字节，但schema、每行字节和v2元数据必须全部相同。 */
function sameData(data: CompactData, expected: CompactData): boolean {
    return data.schemaHash === expected.schemaHash && data.contentHash === expected.contentHash && data.metadataHash === expected.metadataHash &&
        data.rows === expected.rows && JSON.stringify(data.namespaces) === JSON.stringify(expected.namespaces);
}

/** worker的DTO入口仍是unknown；即使父进程已检查过，也不信任字符串路径和自报版本。 */
function inputValue(raw: unknown): CompactWorkerInput {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "action,expected,maxBytes,minFreeBytes,operationId,output,projectId,version") throw new Error("compact-input-shape");
    const value = raw as CompactWorkerInput;
    if (value.version !== 1 || !["candidate", "prepare-install"].includes(value.action) || typeof value.output !== "string" || !path.isAbsolute(value.output) || /[\x00\r\n]/.test(value.output) ||
        typeof value.operationId !== "string" || !/^[a-f0-9]{32}$/.test(value.operationId) || typeof value.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) ||
        !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || value.maxBytes > 2048000000 || !Number.isSafeInteger(value.minFreeBytes) || value.minFreeBytes < 0 || value.minFreeBytes > 2048000000) throw new Error("compact-input-invalid");
    return { ...value, expected: parseVectorSnapshot(value.expected) };
}

/**
 * 已授权安装前用SQLite自身checkpoint并关闭全部sidecar，不手删WAL/SHM。
 * 此阶段会改变原库物理页；调用前必须有durable intent和完整备份，失败不能宣称源字节保持。
 */
function prepareInstall(value: CompactWorkerInput): CompactInstallReady {
    if (backupIdentity(value.output) !== value.projectId || !sameVectorFiles(vectorFiles(value.output, value.maxBytes), value.expected)) throw new Error("compact-install-source-changed");
    const db = new DatabaseSync(safeJoin(value.output, "rag/vectors.sqlite"), { allowExtension: false });
    try {
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;");
        try {
            if (vectorDatabaseVersion(db) !== value.expected.userVersion || !sameData(describeVectorData(db, value.projectId), value.expected)) throw new Error("compact-install-logical-change");
        } finally { db.exec("ROLLBACK"); }
        const status = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (!status || status.busy !== 0 || status.log !== 0 || status.checkpointed !== 0) throw new Error("compact-install-checkpoint-busy");
        if (!sameData(describeVectorData(db, value.projectId), value.expected)) throw new Error("compact-install-data-changed");
    } finally { db.close(); }
    const files = vectorFiles(value.output, value.maxBytes);
    if (files.wal.exists || files.shm.exists) throw new Error("compact-install-connections-or-sidecars-remain");
    const fd = fs.openSync(safeJoin(value.output, "rag/vectors.sqlite"), "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const { contentHash, schemaHash, rows, namespaces, metadataHash } = value.expected;
    const snapshot = parseVectorSnapshot({ ...files, contentHash, schemaHash, rows, namespaces, userVersion: value.expected.userVersion, integrity: "ok", ...(value.expected.userVersion === 2 ? { metadataHash } : {}) });
    return { version: 1, kind: "sqlite-compaction-install-ready", projectId: value.projectId, operationId: value.operationId, snapshot };
}

/**
 * 固定新候选路径位于本操作目录，且源/工作目录保持独立。
 * 目录由持锁主控显式创建，worker不接收任意target路径，也不覆盖已存在候选。
 */
async function candidate(value: CompactWorkerInput): Promise<CompactCandidate> {
    assertCacheRoot(value.output); assertCacheRoot(process.cwd());
    if (isWithin(value.output, process.cwd()) || isWithin(process.cwd(), value.output)) throw new Error("compact-scratch-overlap");
    if (backupIdentity(value.output) !== value.projectId) throw new Error("compact-project-identity");
    const relative = `maintenance/sqlite-compactions/${value.operationId}/candidate.sqlite`, destination = safeJoin(value.output, relative);
    assertCacheRoot(path.dirname(destination));
    if (!fs.statSync(path.dirname(destination)).isDirectory() || fs.existsSync(destination)) throw new Error("compact-target-exists-or-invalid");
    const files = vectorFiles(value.output, value.maxBytes);
    if (!sameVectorFiles(files, value.expected)) throw new Error("compact-original-files-changed");
    const space = fs.statfsSync(path.dirname(destination), { bigint: true });
    // 空间检查是预检，不是预留；真实写入失败仍保留工作库/候选供检查。
    if (space.bavail * space.bsize < BigInt(value.minFreeBytes) + BigInt(files.bytes + files.wal.bytes) * 2n) throw new Error("compact-insufficient-space");
    const prepared = prepareVectorRead(value.output, process.cwd(), value.maxBytes), working = path.join(process.cwd(), "working.sqlite");
    if (fs.existsSync(working)) throw new Error("compact-working-exists");
    const source = new DatabaseSync(prepared.file, { readOnly: !prepared.copied, allowExtension: false });
    let before: CompactData, version: 1 | 2;
    try {
        if (prepared.copied) source.prepare("PRAGMA journal_mode=DELETE").get();
        source.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA busy_timeout=1000; BEGIN;");
        try {
            version = vectorDatabaseVersion(source); before = describeVectorData(source, value.projectId);
            if (version !== value.expected.userVersion || !sameData(before, value.expected)) throw new Error("compact-original-data-changed");
            const pages = Number(source.prepare("PRAGMA page_count").get()?.page_count), pageSize = Number(source.prepare("PRAGMA page_size").get()?.page_size);
            if (!Number.isSafeInteger(pages * pageSize) || pages * pageSize > value.maxBytes) throw new Error("compact-page-budget");
            // backup读取同一事务中的已提交WAL，不能仅复制主文件再假装拥有完整最新数据。
            await backup(source, working, { rate: 64 });
        } finally { source.exec("ROLLBACK"); }
    } finally { source.close(); }
    if (!sameVectorFiles(files, vectorFiles(value.output, value.maxBytes))) throw new Error("compact-source-drift-after-copy");
    const work = new DatabaseSync(working, { allowExtension: false });
    try {
        work.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;"); work.prepare("PRAGMA journal_mode=DELETE").get();
        if (!sameData(describeVectorData(work, value.projectId), before)) throw new Error("compact-working-data-mismatch");
        // 占位符绑定完整文件名；这里没有调用方可修改的SQL/pragma拼接。
        work.prepare("VACUUM INTO ?").run(destination);
    } finally { work.close(); }
    const verified = new DatabaseSync(destination, { allowExtension: false });
    try {
        verified.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=1000;");
        if (!sameData(describeVectorData(verified, value.projectId), before) || vectorDatabaseVersion(verified) !== version) throw new Error("compact-candidate-data-mismatch");
        if (verified.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") throw new Error("compact-candidate-wal-mode");
    } finally { verified.close(); }
    // SQLite负责关闭后的sidecar管理，worker不会手工删除-WAL/-SHM来拼凑干净状态。
    if (fs.existsSync(destination + "-wal") || fs.existsSync(destination + "-shm")) throw new Error("compact-candidate-sidecars");
    const fd = fs.openSync(destination, "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const identity = vectorFile(value.output, relative, value.maxBytes);
    if (!sameVectorFiles(files, vectorFiles(value.output, value.maxBytes)) || backupIdentity(value.output) !== value.projectId) throw new Error("compact-source-drift-before-result");
    return { version: 1, kind: "sqlite-compaction-candidate", projectId: value.projectId, operationId: value.operationId, path: relative,
        identity, userVersion: version, data: before, before: value.expected, logicalFileReduction: value.expected.bytes - identity.bytes, physicalFreedBytes: null };
}

async function main(): Promise<void> {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const raw of process.stdin) { const chunk = Buffer.from(raw); if ((bytes += chunk.length) > 4000000) throw new Error("compact-input-limit"); chunks.push(chunk); }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
    // 复用既有严格JSON tokenizer，避免重复字段被JSON.parse覆盖后改变执行动作或输出根。
    parseContractJson(text, 200000, 32);
    const input = inputValue(JSON.parse(text)), result = input.action === "candidate" ? await candidate(input) : prepareInstall(input);
    const output = JSON.stringify(result); if (Buffer.byteLength(output) > 4000000) throw new Error("compact-result-limit");
    process.stdout.write(output + "\n");
}
if (require.main === module) main().catch(() => { process.stderr.write("SQLite紧凑化候选未完成：身份、来源、容量或完整性未通过；现场保留，不安装或重放。\n"); process.exitCode = 2; });
