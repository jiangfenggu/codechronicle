/**
 * 无锁只读快照：文件摘要/目录集合 → 原生实时基线 → 查询 → 再核对。
 * 不创建项目身份或缓存；没有跨文件读事务，所以发现任何变化都返回冲突，而不拼接混合版本。
 */
import * as fs from "node:fs";
import { hash, relativePath, safeJoin, validateOutput } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertIndexedBaseline } from "./baseline";
import { inspectStorageCompatibility } from "./storage-compatibility";
import { WEB_DEFAULTS } from "./web-config";
import { parseQueryIndex } from "./query-index";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { QueryFileBinding, QueryDirectoryBinding } from "./web-types";
/** HTTP 错误只公开稳定代码，不回显磁盘路径、配置、工具 stderr 或未授权正文。 */
export class QueryError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}
export class QuerySnapshot {
    readonly files = new Map<string, QueryFileBinding>();
    readonly directories = new Map<string, QueryDirectoryBinding>();
    readonly configHash: string;
    readonly started = performance.now();
    index: ProjectIndex | null = null;
    projectId: string | null = null;
    freshness: "current" | "stale" | "not-built" = "not-built";
    private readBytes = 0;
    private readonly validators = new Map<string, {
        expected: string;
        read: () => string | Promise<string>;
    }>();
    constructor(readonly cfg: ProjectConfig, private readonly accountParentRead?: (bytes: number) => void) {
        validateOutput(cfg.root, cfg.output);
        assertCacheRoot(cfg.output);
        this.configHash = hash(JSON.stringify(cfg));
    }
    /** 累计所有本层实际字节，预留复读也要扣预算；服务有独立并发上限。 */
    private charge(bytes: number): void {
        // 嵌套只读分析同时消耗自身和外层请求预算，避免内部复读绕过 Web 限额。
        this.accountParentRead?.(bytes);
        if (performance.now() - this.started > 30000)
            throw new QueryError(503, "query-time-budget");
        if ((this.readBytes += bytes) > (this.cfg.web?.maxReadBytes ?? WEB_DEFAULTS.maxReadBytes))
            throw new QueryError(413, "query-read-budget");
    }
    /** 原生只读预览会复读账本/依据；在调用前为这些已知读取预留预算，避免嵌套读取免计量。 */
    accountNativeReads(bytes: number): void {
        if (!Number.isSafeInteger(bytes) || bytes < 0)
            throw new QueryError(413, "query-read-budget");
        this.charge(bytes);
    }
    /** 基线继续使用原生算法，但字节读取通过有界 reader，防止查询时源码突然变大造成无界分配。 */
    private async baseline(index: ProjectIndex): Promise<void> {
        this.charge(4096); // 原生身份读取自有 4KB 上限，保守预留；不声称是实际读取统计。
        let readError: unknown;
        try {
            await assertIndexedBaseline(index, this.cfg, { readFile: (root, relative, max) => {
                    try {
                        if (root === this.cfg.output) {
                            const bytes = this.read(relative, max);
                            if (!bytes)
                                throw new QueryError(409, "snapshot-changed");
                            return bytes;
                        }
                        const stat = fs.lstatSync(safeJoin(root, relative));
                        if (!stat.isFile() || stat.nlink !== 1 || stat.size > max)
                            throw new QueryError(409, "query-source-invalid");
                        this.charge(stat.size);
                        const bytes=readCacheFile(root, relative, Math.min(max,stat.size)).bytes;
                        if(bytes.length!==stat.size)throw new QueryError(409,"snapshot-changed");
                        return bytes;
                    }
                    catch (error) {
                        readError = error;
                        throw error;
                    }
                } });
        }
        catch (error) {
            throw readError instanceof QueryError ? readError : error;
        }
    }
    /** 纳入工具/缓存解释器等非 output 文件的当前性；回调仅由内部代码构造。 */
    bind(name: string, expected: string, read: () => string | Promise<string>): void {
        const old = this.validators.get(name);
        if (old && old.expected !== expected)
            throw new QueryError(409, "snapshot-changed");
        this.validators.set(name, { expected, read });
    }
    /** 只接受应用构造的相对路径；缺失记录为 null，之后出现文件同样视为快照变化。 */
    read(relative: string, max = 32000000): Buffer | null {
        const existing = this.files.get(relative);
        try {
            const file = safeJoin(this.cfg.output, relative), stat = fs.lstatSync(file);
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > max)
                throw new QueryError(409, "query-file-invalid");
            this.charge(stat.size);
            const body = readCacheFile(this.cfg.output, relative, Math.min(max,stat.size));
            if(body.bytes.length!==stat.size)throw new QueryError(409,"snapshot-changed");
            if (existing && (existing.sha256 !== body.hash || existing.bytes !== body.bytes.length))
                throw new QueryError(409, "snapshot-changed");
            this.files.set(relative, { relative, sha256: body.hash, bytes: body.bytes.length });
            return body.bytes;
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error instanceof QueryError ? error : new QueryError(409, "query-file-invalid");
            if (existing?.sha256)
                throw new QueryError(409, "snapshot-changed");
            this.files.set(relative, { relative, sha256: null, bytes: 0 });
            return null;
        }
    }
    json(relative: string, max = 32000000): unknown | null {
        const bytes = this.read(relative, max);
        if (bytes === null)
            return null;
        try {
            return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
        }
        catch {
            throw new QueryError(409, "query-json-invalid");
        }
    }
    /** 固定目录的有界枚举，不跟随链接。过滤发生在枚举之后，未知项不能规避计数。 */
    list(relative: string, max = 1000,kind:"file"|"directory"="file"): string[] {
        this.charge(0);
        const names: string[] = [];
        try {
            const handle = fs.opendirSync(safeJoin(this.cfg.output, relative));
            try {
                for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
                    if (names.length >= max || entry.isSymbolicLink() || (kind==="file"?!entry.isFile():!entry.isDirectory()))
                        throw new QueryError(409, "query-directory-invalid-or-over-budget");
                    relativePath(entry.name);
                    names.push(entry.name);
                }
            }
            finally {
                handle.closeSync();
            }
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
        }
        names.sort();
        const previous = this.directories.get(relative);
        if (previous && JSON.stringify(previous.entries) !== JSON.stringify(names))
            throw new QueryError(409, "snapshot-changed");
        this.directories.set(relative, { relative, entries: names,kind });
        return names;
    }
    /** 读取已有原生索引，严格确认文本/身份，不调用 buildProjectIndex。 */
    async initialize(): Promise<void> {
        const identity = this.json("knowledge/project-identity.json", 4096) as Record<string, unknown> | null;
        if (identity === null && this.files.get("knowledge/project-identity.json")?.sha256 !== null)
            throw new QueryError(409, "project-identity-invalid");
        if (identity) {
            if (Object.keys(identity).sort().join(",") !== "createdAt,id,migrated,version" || identity.version !== 1 || typeof identity.id !== "string" || typeof identity.createdAt !== "string" || !Number.isFinite(Date.parse(identity.createdAt)) || typeof identity.migrated !== "boolean" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(identity.id) || this.cfg.projectId !== undefined && identity.id !== this.cfg.projectId)
                throw new QueryError(409, "project-identity-invalid");
            this.projectId = identity.id;
        }
        this.read("storage-compatibility.json", 16000);
        this.read(".restore-in-progress.json", 4096);
        if (!inspectStorageCompatibility(this.cfg.output, this.projectId ?? undefined).readable)
            throw new QueryError(409, "unsupported-storage-version");
        const raw = this.json("index.json", Math.min(this.cfg.maxIndexBytes, 64000000));
        if (raw === null && this.files.get("index.json")?.sha256 === null)
            return;
        let value: ProjectIndex;
        try {
            value = parseQueryIndex(raw, this.cfg, this.projectId);
        }
        catch {
            throw new QueryError(409, "index-invalid");
        }
        this.index = value;
        try {
            await this.baseline(value);
            this.freshness = "current";
        }
        catch (error) {
            if (error instanceof QueryError)
                throw error;
            this.freshness = "stale";
        }
    }
    requireIndex(): ProjectIndex {
        if (!this.index)
            throw new QueryError(409, "index-not-built");
        if (this.freshness !== "current")
            throw new QueryError(409, "source-stale");
        return this.index;
    }
    /** 当前响应的文件/目录选择都进入摘要，分页不能跨不同 ledger 或产物继续。 */
    id(): string {
        return hash(JSON.stringify([this.configHash, this.projectId, this.freshness,
            [...this.files.values()].sort((a, b) => a.relative < b.relative ? -1 : 1), [...this.directories.values()].sort((a, b) => a.relative < b.relative ? -1 : 1),
            [...this.validators].map(([name, value]) => [name, value.expected]).sort()]));
    }
    async verify(): Promise<void> {
        if (hash(JSON.stringify(this.cfg)) !== this.configHash)
            throw new QueryError(409, "configuration-changed");
        this.charge(0);
        if (this.index && this.freshness === "current") {
            try {
                await this.baseline(this.index);
            }
            catch (error) {
                throw error instanceof QueryError ? error : new QueryError(409, "snapshot-changed");
            }
        }
        for (const file of [...this.files.values()])
            this.read(file.relative, Math.max(1, file.bytes));
        for (const directory of [...this.directories.values()])
            this.list(directory.relative, Math.max(1000, directory.entries.length),directory.kind??"file");
        for (const validator of this.validators.values()) {
            this.charge(0);
            if (await validator.read() !== validator.expected)
                throw new QueryError(409, "query-dependency-changed");
        }
    }
}
