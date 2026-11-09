/** 关系意图独立三阶段 Web 命令日志；独占目录、固定文件、严格链和观察摘要，读取不会补写或重放。 */
import * as fs from "node:fs";
import { safeJoin, hash } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { writeEvolution } from "./evolution-store";
import { JOB_UUID, JobError } from "./job-store";
import { parseRelationWebAccepted, parseRelationWebRunning, parseRelationWebResult } from "./relation-web-validation";
import type { RelationWebAccepted, RelationWebRunning, RelationWebResult } from "./relation-web-validation";
export class RelationWebStore {
    private observed = new Map<string, string>();
    constructor(readonly root: string, readonly projectId: string) { }
    private relative(id: string) {
        if (!JOB_UUID.test(id))
            throw new JobError(400, "relation-command-id-invalid");
        return `service-relation-commands/${id}`;
    }
    private names(id: string) {
        const dir = safeJoin(this.root, this.relative(id));
        let handle: fs.Dir;
        try {
            handle = fs.opendirSync(dir);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
                return null;
            throw error;
        }
        const names: string[] = [];
        try {
            for (let e = handle.readSync(); e; e = handle.readSync()) {
                if (names.length >= 3 || !e.isFile() || e.isSymbolicLink() || !["accepted.json", "running.json", "result.json"].includes(e.name))
                    throw new Error("关系Web命令文件集合无效");
                names.push(e.name);
            }
        }
        finally {
            handle.closeSync();
        }
        return names.sort();
    }
    /**
     * 读取固定阶段并复核前后字节。Map 记住本实例观察过的摘要，任何换写/消失均不静默接受。
     * @param account 外层实际读取预算回调；复读也扣减，不以字段数量估算 UTF-8 字节。
     */
    read(id: string, account?: (bytes: number) => void) {
        assertCacheRoot(this.root);
        const relative = this.relative(id), names = this.names(id);
        if (names === null) {
            if ([...this.observed.keys()].some(key => key.startsWith(relative + "/")))
                throw new Error("关系Web命令消失");
            return null;
        }
        const read = (name: string) => {
            const key = `${relative}/${name}`, old = this.observed.get(key);
            if (!names.includes(name)) {
                if (old)
                    throw new Error("关系Web阶段消失");
                return null;
            }
            const stat = fs.lstatSync(safeJoin(this.root, key));
            if (stat.nlink !== 1 || stat.size > 16000)
                throw new Error("关系Web文件类型或预算无效");
            account?.(stat.size);
            const file = readCacheFile(this.root, key, stat.size);
            if (file.bytes.length !== stat.size || old && file.hash !== old)
                throw new Error("关系Web日志变化");
            this.observed.set(key, file.hash);
            return { ...file, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as unknown };
        };
        const a = read("accepted.json"), r = read("running.json"), d = read("result.json");
        if (!a) {
            if (r || d)
                throw new Error("关系Web缺受理");
            return { accepted: null, running: null, result: null, acceptedHash: null, runningHash: null };
        }
        const accepted = parseRelationWebAccepted(a.value, this.projectId, id), running = r ? parseRelationWebRunning(r.value, id, a.hash) : null;
        if (d && !r)
            throw new Error("关系Web阶段越序");
        const result = d ? parseRelationWebResult(d.value, accepted, r!.hash) : null;
        if (running && running.startedAt < accepted.createdAt || result && result.finishedAt < running!.startedAt)
            throw new Error("关系Web阶段时间倒序");
        for (const name of names)
            read(name);
        if (JSON.stringify(this.names(id)) !== JSON.stringify(names))
            throw new Error("关系Web目录变化");
        return { accepted, running, result, acceptedHash: a.hash, runningHash: r?.hash ?? null };
    }
    /** 独占创建新请求目录；存在时返回 false，由上层核对相同命令，绝不覆盖旧历史。 */
    reserve(value: RelationWebAccepted): boolean {
        assertWritableStorage(this.root, this.projectId);
        assertCacheRoot(this.root);
        parseRelationWebAccepted(value, this.projectId, value.requestId);
        const dir = safeJoin(this.root, this.relative(value.requestId));
        if (fs.existsSync(dir))
            return false;
        const root = safeJoin(this.root, "service-relation-commands");
        if (fs.existsSync(root)) {
            const handle = fs.opendirSync(root);
            let count = 0;
            try {
                for (let e = handle.readSync(); e; e = handle.readSync()) {
                    if (++count >= 1000 || !e.isDirectory() || e.isSymbolicLink() || !JOB_UUID.test(e.name))
                        throw new Error("关系Web命令历史容量或目录无效");
                }
            }
            finally {
                handle.closeSync();
            }
        }
        fs.mkdirSync(root, { recursive: true });
        try {
            fs.mkdirSync(dir);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
                return false;
            throw error;
        }
        this.append(value.requestId, "accepted.json", value);
        return true;
    }
    append(id: string, name: "accepted.json" | "running.json" | "result.json", value: RelationWebAccepted | RelationWebRunning | RelationWebResult) {
        assertWritableStorage(this.root, this.projectId);
        const relative = `${this.relative(id)}/${name}`;
        writeEvolution(this.root, relative, value, 16000);
        this.observed.set(relative, hash(Buffer.from(JSON.stringify(value, null, 2) + "\n")));
    }
}
