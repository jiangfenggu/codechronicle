/**
 * 固定维护元数据读取器：只读JSON与目录项，不读取SQLite正文、不修改记录。
 * observer只观察已经实际读取的字节，不能替换数据或提供“已验证”布尔值。
 * Web用它把原生日志校验纳入查询快照；CLI不传observer时沿用真实磁盘读取。
 */
import * as fs from "node:fs";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { parseContractJson } from "./contract-json-source";

export interface StorageMetadataEntry { name: string; kind: "file" | "directory" }
export interface StorageMetadataObserver {
    beforeRead(relative: string, bytes: number): void;
    afterRead(relative: string, bytes: Buffer): void;
    directory(relative: string, limit: number, entries: StorageMetadataEntry[] | null): void;
}

/** 目录缺失与存在但为空分开记录，查询期间新建一个空目录也能检测。 */
export function listStorageMetadata(root: string, relative: string, limit: number, observer?: StorageMetadataObserver): StorageMetadataEntry[] | null {
    const file = safeJoin(root, relative);
    let handle: fs.Dir;
    try { assertCacheRoot(root); handle = fs.opendirSync(file); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        observer?.directory(relative, limit, null); return null;
    }
    const entries: StorageMetadataEntry[] = [];
    try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
            if (entries.length >= limit || entry.isSymbolicLink() || !entry.isFile() && !entry.isDirectory()) throw new Error("storage-metadata-directory-invalid");
            entries.push({ name: entry.name, kind: entry.isFile() ? "file" : "directory" });
        }
    } finally { handle.closeSync(); }
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    observer?.directory(relative, limit, entries); return entries;
}

/** unknown表示尚未经过具体协议解析；严格JSON语法并不等于计划/回执合法。 */
export function readStorageMetadata(root: string, relative: string, limit: number, accountRead?: (bytes: number) => void, observer?: StorageMetadataObserver) {
    const stat = fs.lstatSync(safeJoin(root, relative));
    // 链接拒绝保留可识别的hardlink原因，既有CLI/恢复诊断仍能区分归属问题与读取预算。
    if (stat.nlink !== 1) throw new Error("storage-metadata-hardlink");
    if (!stat.isFile() || stat.size > limit) throw new Error("storage-metadata-file-invalid");
    accountRead?.(stat.size + 1); observer?.beforeRead(relative, stat.size + 1);
    const bytes = readCacheFile(root, relative, stat.size).bytes;
    observer?.afterRead(relative, bytes);
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    parseContractJson(text, 500000, 64);
    return { value: JSON.parse(text) as unknown, hash: hash(bytes) };
}
