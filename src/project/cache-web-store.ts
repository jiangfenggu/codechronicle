/**
 * 原生缓存管理请求日志。严格无路径/自由正文 schema 才可作为行政元数据从 E2 比较域排除。
 * 完整目录每次扫描均校验并前后复核，损坏日志不是“没有引用”，会阻断维护。写入只追加，不恢复执行。
 */
import * as fs from "node:fs";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { JOB_UUID, JobError } from "./job-store";
import { parseCacheWebAccepted, parseCacheWebRunning, parseCacheWebResult } from "./cache-web-validation";
import type { CacheWebAccepted, CacheWebChain } from "./cache-web-types";
export const CACHE_WEB_ROOT = "maintenance/cache-web";
/** 只枚举固定结构；普通文件、额外目录、链接以及超限条目都拒绝，不跟随。 */
function entries(root: string, relative: string, kind: "file" | "directory", max: number): string[] {
    const result: string[] = [];
    let handle: fs.Dir;
    try {
        handle = fs.opendirSync(safeJoin(root, relative));
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return [];
        throw error;
    }
    try {
        for (let row = handle.readSync(); row; row = handle.readSync()) {
            if (result.length >= max || row.isSymbolicLink() || (kind === "file" ? !row.isFile() : !row.isDirectory()))
                throw new JobError(409, "cache-command-directory-invalid");
            result.push(row.name);
        }
    }
    finally {
        handle.closeSync();
    }
    return result.sort();
}
export function cacheWebIds(root: string, max = 1000): string[] { assertCacheRoot(root); const names = entries(root, CACHE_WEB_ROOT, "directory", max); if (names.some(name => !JOB_UUID.test(name)))
    throw new JobError(409, "cache-command-id-invalid"); return names; }
/**
 * 读取并复核固定三阶段链；空独占目录作为中断返回，不补写。
 * @param onRead 内部预算计量，在每次读取前扣字节；调用方不得把回调交给 HTTP。
 * @returns null 为目录不存在，非 null 可含缺阶段；完整解析不授予 native 成功结论。
 * @throws 链接、未知文件、摘要/项目不符或预算不足时拒绝。
 */
export function readCacheWebChain(root: string, projectId: string, id: string, onRead?: (bytes: number) => void): CacheWebChain | null {
    if (!JOB_UUID.test(id))
        throw new JobError(400, "cache-command-id-invalid");
    assertCacheRoot(root);
    const relative = `${CACHE_WEB_ROOT}/${id}`, directory = safeJoin(root, relative);
    if (!fs.existsSync(directory))
        return null;
    const names = entries(root, relative, "file", 3);
    if (names.some(name => !["accepted.json", "running.json", "result.json"].includes(name)))
        throw new JobError(409, "cache-command-files-invalid");
    const read = (name: string) => { if (!names.includes(name))
        return null; const stat = fs.lstatSync(safeJoin(root, `${relative}/${name}`)); if (stat.nlink !== 1)
        throw new JobError(409, "cache-command-file-invalid"); onRead?.(stat.size); const body = readCacheFile(root, `${relative}/${name}`, 16000); return { hash: body.hash, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown }; };
    const a = read("accepted.json"), r = read("running.json"), d = read("result.json");
    if (!a) {
        if (r || d)
            throw new JobError(409, "cache-command-sequence");
        return { accepted: null, running: null, result: null, acceptedHash: null, runningHash: null };
    }
    const accepted = parseCacheWebAccepted(a.value, projectId, id), running = r ? parseCacheWebRunning(r.value, id, a.hash) : null;
    if (d && !r)
        throw new JobError(409, "cache-command-sequence");
    const result = d ? parseCacheWebResult(d.value, accepted, r!.hash) : null;
    for (const [name, file] of [["accepted.json", a], ["running.json", r], ["result.json", d]] as const)
        if (file && read(name)!.hash !== file.hash)
            throw new JobError(409, "cache-command-changed");
    if (JSON.stringify(entries(root, relative, "file", 3)) !== JSON.stringify(names))
        throw new JobError(409, "cache-command-changed");
    return { accepted, running, result, acceptedHash: a.hash, runningHash: r?.hash ?? null };
}
/** 原生维护扫描两次调用；字节/条目实际扣扫描预算，但管理元数据不改变可重建文件的审批基线。 */
export function inspectCacheWebMetadata(root: string, projectId: string, maxFiles: number, maxBytes: number) {
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 0 || !Number.isSafeInteger(maxBytes) || maxBytes < 0)
        throw new Error("缓存Web日志预算不足");
    const ids = cacheWebIds(root, Math.min(1000, maxFiles)), records: unknown[] = [];
    let bytes = 0, count = ids.length;
    for (const id of ids) {
        const chain = readCacheWebChain(root, projectId, id, size => { bytes += size; if (bytes > maxBytes)
            throw new Error("缓存Web日志读取预算耗尽"); });
        if (!chain)
            throw new Error("cache-command-disappeared");
        count += [chain.accepted, chain.running, chain.result].filter(Boolean).length;
        if (count > maxFiles)
            throw new Error("缓存Web日志枚举预算耗尽");
        records.push([id, chain]);
    }
    return { hash: hash(JSON.stringify(records)), bytes, count };
}
export class CacheWebStore {
    constructor(readonly root: string, readonly projectId: string) { }
    read(id: string): CacheWebChain | null { return readCacheWebChain(this.root, this.projectId, id); }
    reserve(a: CacheWebAccepted): boolean { assertWritableStorage(this.root, this.projectId); assertCacheRoot(this.root); const relative = `${CACHE_WEB_ROOT}/${a.requestId}`; if (this.read(a.requestId))
        return false; if (cacheWebIds(this.root).length >= 1000)
        throw new JobError(429, "cache-command-capacity"); fs.mkdirSync(safeJoin(this.root, CACHE_WEB_ROOT), { recursive: true }); try {
        fs.mkdirSync(safeJoin(this.root, relative));
    }
    catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST")
            return false;
        throw e;
    } this.append(a.requestId, "accepted.json", a); return true; }
    append(id: string, name: "accepted.json" | "running.json" | "result.json", raw: unknown): void {
        assertWritableStorage(this.root, this.projectId);
        if (!JOB_UUID.test(id))
            throw new JobError(400, "cache-command-id-invalid");
        const data = JSON.stringify(raw);
        if (Buffer.byteLength(data) > 16000)
            throw new JobError(413, "cache-command-budget");
        const before = this.read(id);
        if (!before)
            throw new JobError(409, "cache-command-reservation-required");
        if (name === "accepted.json")
            parseCacheWebAccepted(raw, this.projectId, id);
        else if (name === "running.json")
            parseCacheWebRunning(raw, id, before.acceptedHash!);
        else
            parseCacheWebResult(raw, before.accepted!, before.runningHash!);
        const fd = fs.openSync(safeJoin(this.root, `${CACHE_WEB_ROOT}/${id}/${name}`), "wx", 0o600);
        try {
            fs.writeFileSync(fd, data);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
    }
}
