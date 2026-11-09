/**
 * 同盘紧凑化安装事务：每次文件动作前先落意图，原库独立保留，绝不覆盖已有目标。
 * 与数据库事务不同，两个文件移动没有一个共同COMMIT；恢复必须同时读日志和实际字节。
 * 这是内部机械安装层，上层必须持维护锁并重新核计划、审批、备份、原生保护资料。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot } from "./cache-storage";
import { backupIdentity } from "./project-backup-snapshot";
import { parseVectorSnapshot } from "./storage-maintenance-validation";
import { parseCompactCandidate } from "./sqlite-compaction-execution";
import { listStorageMetadata, readStorageMetadata, type StorageMetadataObserver } from "./storage-metadata-read";
import type { CompactCandidate, CompactFileIdentity } from "./sqlite-compaction-types";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";

export interface CompactInstallBinding {
    version: 1;
    kind: "sqlite-compaction-install-binding";
    operationId: string;
    projectId: string;
    planHash: string;
    approvalHash: string;
    protocolHash: string;
    maxBytes: number;
    before: VectorDatabaseSnapshot;
    candidate: CompactCandidate;
}
type Stage = "prepared" | "preserve-intent" | "old-preserved" | "install-intent" | "new-installed" | "verified";
interface Journal { version: 1; revision: number; bindingHash: string; previousHash: string | null; stage: Stage; journalHash: string }
type Physical = "original-and-candidate" | "old-linked" | "old-preserved" | "new-linked" | "new-installed" | "conflict";
const digest = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
const stages: Stage[] = ["prepared", "preserve-intent", "old-preserved", "install-intent", "new-installed", "verified"];

/** 严格固定绑定，approvalHash在本层只做一致性检查，真正人审资格由上层验证。 */
function bindingValue(raw: unknown): CompactInstallBinding {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "approvalHash,before,candidate,kind,maxBytes,operationId,planHash,projectId,protocolHash,version") throw new Error("compact-install-binding-shape");
    const value = raw as CompactInstallBinding;
    if (value.version !== 1 || value.kind !== "sqlite-compaction-install-binding" || !/^[a-f0-9]{32}$/.test(value.operationId) || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) ||
        ![value.planHash, value.approvalHash, value.protocolHash].every(digest) || !Number.isSafeInteger(value.maxBytes) || value.maxBytes < 1 || value.maxBytes > 2048000000) throw new Error("compact-install-binding-invalid");
    const before = parseVectorSnapshot(value.before);
    if (before.wal.exists || before.shm.exists) throw new Error("compact-install-sidecars-not-closed");
    parseCompactCandidate(value.candidate, { version: 1, action: "candidate", output: path.resolve("."), projectId: value.projectId, operationId: value.operationId, maxBytes: value.maxBytes, minFreeBytes: 0, expected: value.candidate.before });
    if (before.contentHash !== value.candidate.data.contentHash || before.schemaHash !== value.candidate.data.schemaHash || before.metadataHash !== value.candidate.data.metadataHash || before.userVersion !== value.candidate.userVersion) throw new Error("compact-install-logical-binding");
    return value;
}
const operationRoot = (id: string) => { if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("compact-operation-id"); return `maintenance/sqlite-compactions/${id}`; };

/** 专属事务临时双硬链接允许nlink=2，但必须再证明只有本记录绑定的两个名字指向同一inode。 */
function fileIdentity(root: string, relative: string, max: number): (CompactFileIdentity & { nlink: number }) | null {
    let before: fs.BigIntStats;
    try { before = fs.lstatSync(safeJoin(root, relative), { bigint: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (!before.isFile() || ![1n, 2n].includes(before.nlink) || before.size > BigInt(max)) throw new Error("compact-install-file-invalid");
    const same = (current: fs.BigIntStats) => current.isFile() && current.dev === before.dev && current.ino === before.ino && current.size === before.size && current.nlink === before.nlink && current.mtimeNs === before.mtimeNs && current.ctimeNs === before.ctimeNs;
    const file = safeJoin(root, relative), fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
        if (!same(fs.fstatSync(fd, { bigint: true }))) throw new Error("compact-install-file-changed");
        const digest = createHash("sha256"), buffer = Buffer.alloc(65536); let total = 0;
        while (total < Number(before.size)) { const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - total), null); if (!n) throw new Error("compact-install-short-read"); digest.update(buffer.subarray(0, n)); total += n; }
        if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(file, { bigint: true }))) throw new Error("compact-install-file-changed");
        return { bytes: total, sha256: digest.digest("hex"), device: String(before.dev), inode: String(before.ino), mtimeNs: String(before.mtimeNs), nlink: Number(before.nlink) };
    } finally { fs.closeSync(fd); }
}
const matches = (actual: CompactFileIdentity | null, expected: CompactFileIdentity) => !!actual && ["bytes", "sha256", "device", "inode", "mtimeNs"].every(key => actual[key as keyof CompactFileIdentity] === expected[key as keyof CompactFileIdentity]);

/** 状态查询只读实际三份可能的位置，不根据最后一次内存状态猜移动是否完成。 */
function physical(root: string, binding: CompactInstallBinding): Physical {
    if (backupIdentity(root) !== binding.projectId) return "conflict";
    for (const suffix of ["-wal", "-shm"]) if (fs.existsSync(safeJoin(root, "rag/vectors.sqlite" + suffix))) return "conflict";
    const old = `${operationRoot(binding.operationId)}/original.sqlite`, current = fileIdentity(root, "rag/vectors.sqlite", binding.maxBytes), preserved = fileIdentity(root, old, binding.maxBytes), candidate = fileIdentity(root, binding.candidate.path, binding.maxBytes);
    const original = (v: CompactFileIdentity | null) => matches(v, binding.before), replacement = (v: CompactFileIdentity | null) => matches(v, binding.candidate.identity);
    if (original(current) && current!.nlink === 1 && !preserved && replacement(candidate) && candidate!.nlink === 1) return "original-and-candidate";
    if (original(current) && original(preserved) && current!.nlink === 2 && preserved!.nlink === 2 && replacement(candidate) && candidate!.nlink === 1) return "old-linked";
    if (!current && original(preserved) && preserved!.nlink === 1 && replacement(candidate) && candidate!.nlink === 1) return "old-preserved";
    if (original(preserved) && preserved!.nlink === 1 && replacement(current) && replacement(candidate) && current!.nlink === 2 && candidate!.nlink === 2) return "new-linked";
    if (original(preserved) && preserved!.nlink === 1 && replacement(current) && current!.nlink === 1 && !candidate) return "new-installed";
    return "conflict";
}

/** 独占日志文件+fsync，先落盘再进入对应文件动作；不覆盖已有修订。 */
function write(root: string, relative: string, value: unknown) {
    assertCacheRoot(root); const body = JSON.stringify(value) + "\n"; if (Buffer.byteLength(body) > 8000000) throw new Error("compact-journal-budget");
    const fd = fs.openSync(safeJoin(root, relative), "wx", 0o600); try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
function load(root: string, id: string, accountRead?: (bytes: number) => void, observer?: StorageMetadataObserver) {
    const directory = `${operationRoot(id)}/install`;
    const listed = listStorageMetadata(root, directory, 7, observer);
    if (listed === null) return null;
    if (listed.some(entry => entry.kind !== "file")) throw new Error("compact-journal-layout");
    const entries = listed.map(entry => entry.name);
    entries.sort();
    if (entries.length > 7 || !entries.includes("binding.json") || entries.some(name => name !== "binding.json" && !/^00000[1-6]\.json$/.test(name))) throw new Error("compact-journal-layout");
    const read = (name: string) => {
        return readStorageMetadata(root, `${directory}/${name}`, 8000000, accountRead, observer).value;
    };
    const binding = bindingValue(read("binding.json")), bindingHash = hash(JSON.stringify(binding));
    if (binding.operationId !== id) throw new Error("compact-journal-identity");
    const journals: Journal[] = [];
    for (const name of entries.filter(name => name !== "binding.json")) {
        const value = read(name) as Journal;
        if (!value || Object.keys(value).sort().join(",") !== "bindingHash,journalHash,previousHash,revision,stage,version" || value.version !== 1 || value.revision !== journals.length + 1 ||
            name !== String(value.revision).padStart(6, "0") + ".json" || value.stage !== stages[journals.length] || value.bindingHash !== bindingHash || value.previousHash !== (journals.at(-1)?.journalHash ?? null)) throw new Error("compact-journal-chain");
        const { journalHash, ...body } = value; if (hash(JSON.stringify(body)) !== journalHash) throw new Error("compact-journal-hash"); journals.push(value);
    }
    return { binding, bindingHash, journals };
}
function append(root: string, loaded: NonNullable<ReturnType<typeof load>>, stage: Stage) {
    const revision = loaded.journals.length + 1; if (stages[revision - 1] !== stage) throw new Error("compact-journal-transition");
    const body = { version: 1 as const, revision, bindingHash: loaded.bindingHash, previousHash: loaded.journals.at(-1)?.journalHash ?? null, stage };
    const journal = { ...body, journalHash: hash(JSON.stringify(body)) };
    write(root, `${operationRoot(loaded.binding.operationId)}/install/${String(revision).padStart(6, "0")}.json`, journal); loaded.journals.push(journal);
}

/** 操作/备份读取器复用完整日志解析；历史verified与当前物理状态分开解释。 */
export function readCompactInstallHistory(root: string, operationId: string, accountRead?: (bytes: number) => void, observer?: StorageMetadataObserver) { return load(root, operationId, accountRead, observer); }

/** 主控在恢复安装前读取已有绑定；只返回通过严格链校验的物理阶段，不自动补日志。 */
export function compactInstallationBinding(root: string, operationId: string): CompactInstallBinding | null { return load(root, operationId)?.binding ?? null; }

export function inspectCompactInstallation(root: string, operationId: string) {
    const loaded = load(root, operationId); if (!loaded) return { status: "not-started" as const, physical: null, bindingHash: null, stage: null };
    let state: Physical; try { state = physical(root, loaded.binding); } catch { state = "conflict"; }
    const stage = loaded.journals.at(-1)?.stage ?? null;
    // 日志尾部丢失也可能没有序号缺口；物理移动超前于已有意图时必须显示冲突，不能猜执行历史。
    const allowed: Record<Stage | "none", Physical[]> = { none: ["original-and-candidate"], prepared: ["original-and-candidate"],
        "preserve-intent": ["original-and-candidate", "old-linked", "old-preserved"], "old-preserved": ["old-preserved"],
        "install-intent": ["old-preserved", "new-linked", "new-installed"], "new-installed": ["new-installed"], verified: ["new-installed"] };
    if (!allowed[stage ?? "none"].includes(state)) state = "conflict";
    return { status: state === "conflict" ? "conflict" as const : stage === "verified" && state === "new-installed" ? "complete" as const : "interrupted" as const, physical: state, bindingHash: loaded.bindingHash, stage };
}

/**
 * 显式start或resume。既有事务默认只读返回；只有resume=true才继续可证明的同一绑定。
 * verifyInstalled由受控SQLite检查器提供，必须验证逻辑内容；不是CLI可传入的函数。
 */
export async function installCompactCandidate(root: string, raw: CompactInstallBinding, verifyInstalled: () => Promise<void>, control: { resume?: boolean; signal?: AbortSignal; point?: (phase: string) => void } = {}) {
    const binding = bindingValue(raw), directory = `${operationRoot(binding.operationId)}/install`; control.signal?.throwIfAborted();
    let loaded = load(root, binding.operationId);
    if (loaded) {
        if (JSON.stringify(loaded.binding) !== JSON.stringify(binding)) throw new Error("compact-install-operation-rebound");
        if (!control.resume || loaded.journals.at(-1)?.stage === "verified") return inspectCompactInstallation(root, binding.operationId);
        if (inspectCompactInstallation(root, binding.operationId).status === "conflict") throw new Error("compact-install-physical-conflict");
    } else {
        if (control.resume) throw new Error("compact-resume-not-started");
        if (physical(root, binding) !== "original-and-candidate") throw new Error("compact-install-precondition-conflict");
        const volume = fs.statSync(safeJoin(root, operationRoot(binding.operationId)), { bigint: true }).dev;
        if (String(volume) !== binding.before.device || String(volume) !== binding.candidate.identity.device) throw new Error("compact-install-cross-volume");
        fs.mkdirSync(safeJoin(root, directory)); write(root, `${directory}/binding.json`, binding); loaded = load(root, binding.operationId)!;
    }
    const point = (phase: string) => { control.point?.(phase); control.signal?.throwIfAborted(); };
    if (!loaded.journals.length) append(root, loaded, "prepared");
    point("prepared");
    const expect = (...states: Physical[]) => { if (!states.includes(physical(root, binding))) throw new Error("compact-install-physical-conflict"); };
    const original = `${operationRoot(binding.operationId)}/original.sqlite`, main = "rag/vectors.sqlite";
    if (loaded.journals.length === 1) { expect("original-and-candidate"); append(root, loaded, "preserve-intent"); }
    if (loaded.journals.length === 2) {
        expect("original-and-candidate", "old-linked", "old-preserved");
        if (physical(root, binding) === "original-and-candidate") { point("before-old-link"); fs.linkSync(safeJoin(root, main), safeJoin(root, original)); point("after-old-link"); }
        if (physical(root, binding) === "old-linked") { point("before-old-unlink"); expect("old-linked"); fs.unlinkSync(safeJoin(root, main)); point("after-old-unlink"); }
        expect("old-preserved"); append(root, loaded, "old-preserved");
    }
    if (loaded.journals.length === 3) { expect("old-preserved"); append(root, loaded, "install-intent"); }
    if (loaded.journals.length === 4) {
        expect("old-preserved", "new-linked", "new-installed");
        if (physical(root, binding) === "old-preserved") { point("before-new-link"); fs.linkSync(safeJoin(root, binding.candidate.path), safeJoin(root, main)); point("after-new-link"); }
        if (physical(root, binding) === "new-linked") { point("before-new-unlink"); expect("new-linked"); fs.unlinkSync(safeJoin(root, binding.candidate.path)); point("after-new-unlink"); }
        expect("new-installed"); append(root, loaded, "new-installed");
    }
    if (loaded.journals.length === 5) {
        point("before-verify"); expect("new-installed"); await verifyInstalled(); expect("new-installed"); point("after-verify"); append(root, loaded, "verified");
    }
    return inspectCompactInstallation(root, binding.operationId);
}
