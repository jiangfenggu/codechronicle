/**
 * 紧凑化候选的受控进程边界。不能由配置传入SQL/worker脚本，普通查看不会执行本模块。
 * 返回值先以unknown核对，随后重新检查实际候选与原库；stdout自报success不算完成证明。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { readCacheFile } from "./cache-storage";
import { semanticEnvironment } from "./semantic-tools";
import { vectorFile, vectorFiles, sameVectorFiles } from "./vector-database-files";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { backupIdentity } from "./project-backup-snapshot";
import type { CompactCandidate, CompactWorkerInput, CompactInstallReady } from "./sqlite-compaction-types";

/** 精确字段、原生身份与逻辑摘要都必须一致，路径只能是当前operation的固定候选。 */
export function parseCompactCandidate(raw: unknown, input: CompactWorkerInput): CompactCandidate {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "before,data,identity,kind,logicalFileReduction,operationId,path,physicalFreedBytes,projectId,userVersion,version") throw new Error("compact-candidate-shape");
    const value = raw as CompactCandidate;
    if (value.version !== 1 || value.kind !== "sqlite-compaction-candidate" || value.projectId !== input.projectId || value.operationId !== input.operationId ||
        value.path !== `maintenance/sqlite-compactions/${input.operationId}/candidate.sqlite` || value.userVersion !== input.expected.userVersion ||
        JSON.stringify(value.before) !== JSON.stringify(input.expected) || value.physicalFreedBytes !== null || !value.identity || !value.data ||
        Object.keys(value.identity).sort().join(",") !== "bytes,device,inode,mtimeNs,nlink,sha256" ||
        Object.keys(value.data).sort().join(",") !== (value.userVersion === 2 ? "contentHash,metadataHash,namespaces,rows,schemaHash" : "contentHash,namespaces,rows,schemaHash")) throw new Error("compact-candidate-binding");
    const metadata = value.userVersion === 2 ? { metadataHash: value.data.metadataHash } : {};
    parseVectorSnapshot({ path: "rag/vectors.sqlite", ...value.identity, userVersion: value.userVersion, ...value.data, ...metadata,
        wal: { exists: false, bytes: 0, sha256: null }, shm: { exists: false, bytes: 0, sha256: null }, integrity: "ok" });
    if (value.data.contentHash !== input.expected.contentHash || value.data.schemaHash !== input.expected.schemaHash || value.data.metadataHash !== input.expected.metadataHash ||
        value.data.rows !== input.expected.rows || JSON.stringify(value.data.namespaces) !== JSON.stringify(input.expected.namespaces) ||
        !Number.isSafeInteger(value.logicalFileReduction) || value.logicalFileReduction !== input.expected.bytes - value.identity.bytes || value.identity.bytes > input.maxBytes) throw new Error("compact-candidate-data-mismatch");
    return value;
}

/**
 * 本函数只准备新候选，调用方负责维护锁、备份、人审和操作目录；不会自动获得这些资格。
 * 超时只能缩短固定120秒限制；失败不重试，不把未完成候选清空后再跑。
 */
export async function executeCompactCandidate(input: CompactWorkerInput, control: { signal?: AbortSignal; timeoutMs?: number } = {}) {
    if (input.action !== "candidate") throw new Error("compact-action-not-candidate");
    const signal = control.signal ?? taskSignal(), timeoutMs = control.timeoutMs ?? 120000;
    signal?.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("compact-time-budget");
    const worker = "sqlite-compaction-worker.js", expected = readCacheFile(__dirname, worker, 1000000).hash;
    const payload = JSON.stringify(input); if (Buffer.byteLength(payload) > 4000000) throw new Error("compact-input-budget");
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-compaction-worker-"));
    let complete = false;
    try {
        const response = await runExpect(process.execPath, ["--max-old-space-size=256", path.join(__dirname, worker)], [0], { cwd: temporary,
            env: semanticEnvironment(temporary), envMode: "replace", stdin: payload, signal, timeoutMs, maxBuffer: 4000000, maxStderrBytes: 16000, strictUtf8: true });
        if (readCacheFile(__dirname, worker, 1000000).hash !== expected) throw new Error("compact-worker-changed");
        const value = parseCompactCandidate(JSON.parse(response.stdout), input);
        if (JSON.stringify(vectorFile(input.output, value.path, input.maxBytes)) !== JSON.stringify(value.identity) || !sameVectorFiles(vectorFiles(input.output, input.maxBytes), input.expected) || backupIdentity(input.output) !== input.projectId) throw new Error("compact-result-files-changed");
        signal?.throwIfAborted(); complete = true;
        return value;
    } finally {
        // 成功才移除明确创建的临时副本；失败现场保留，不递归删除未知目录或原库。
        if (complete && path.dirname(temporary) === path.resolve(os.tmpdir())) {
            for (const name of ["working.sqlite", "inspection.sqlite"]) {
                const file = path.join(temporary, name);
                if (fs.existsSync(file) && fs.lstatSync(file).isFile() && fs.lstatSync(file).nlink === 1) fs.unlinkSync(file);
            }
            try { fs.rmdirSync(temporary); } catch { /* 意外额外文件保留。 */ }
        }
    }
}

/** 安装前checkpoint是写操作，必须由上层单独保存意图；普通candidate/inspect绝不调用它。 */
export async function prepareCompactInstallation(input: CompactWorkerInput, control: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CompactInstallReady> {
    if (input.action !== "prepare-install") throw new Error("compact-action-not-install");
    const signal = control.signal ?? taskSignal(), timeoutMs = control.timeoutMs ?? 120000; signal?.throwIfAborted();
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120000) throw new Error("compact-time-budget");
    const worker = "sqlite-compaction-worker.js", workerHash = readCacheFile(__dirname, worker, 1000000).hash;
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-compaction-install-"));
    try {
        const response = await runExpect(process.execPath, [path.join(__dirname, worker)], [0], { cwd: temporary, env: semanticEnvironment(temporary), envMode: "replace",
            stdin: JSON.stringify(input), signal, timeoutMs, maxBuffer: 4000000, maxStderrBytes: 16000, strictUtf8: true });
        const raw = JSON.parse(response.stdout) as CompactInstallReady;
        if (!raw || Object.keys(raw).sort().join(",") !== "kind,operationId,projectId,snapshot,version" || raw.version !== 1 || raw.kind !== "sqlite-compaction-install-ready" || raw.operationId !== input.operationId || raw.projectId !== input.projectId) throw new Error("compact-install-ready-invalid");
        const snapshot = parseVectorSnapshot(raw.snapshot);
        if (snapshot.contentHash !== input.expected.contentHash || snapshot.schemaHash !== input.expected.schemaHash || snapshot.metadataHash !== input.expected.metadataHash || snapshot.userVersion !== input.expected.userVersion ||
            snapshot.wal.exists || snapshot.shm.exists || !sameVectorFiles(vectorFiles(input.output, input.maxBytes), snapshot) || readCacheFile(__dirname, worker, 1000000).hash !== workerHash) throw new Error("compact-install-ready-mismatch");
        signal?.throwIfAborted(); return raw;
    } finally { try { fs.rmdirSync(temporary); } catch { /* 失败额外文件保留。 */ } }
}
