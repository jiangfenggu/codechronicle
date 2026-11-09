/**
 * 治理命令的独占目录和追加文件。每阶段 wx+fsync，阶段之间用原字节摘要连接；不存在跨文件事务。
 * 目录存在但没有完整 accepted 文件属于中断痕迹，不删除、不补造、不重新执行。
 */
import * as fs from "node:fs";
import { safeJoin, hash } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { JobError, JOB_UUID } from "./job-store";
import { parseCommandAccepted, parseCommandRunning, parseCommandResult } from "./web-command-validation";
import type { ProjectConfig } from "./types";
import type { WebCommandAccepted, WebCommandRunning, WebCommandResult } from "./web-command-types";
export class WebCommandStore {
    private readonly observed = new Map<string, string>();
    constructor(readonly cfg: Pick<ProjectConfig, "output" | "projectId">) { }
    private directory(id: string): string { if (!JOB_UUID.test(id))
        throw new JobError(400, "command-id-invalid"); return safeJoin(this.cfg.output, `service-commands/${id}`); }
    /** 仅枚举最多三阶段，异常目录不能通过海量未知文件造成无界 readdir 分配。 */
    private names(directory:string):string[]{
        const names:string[]=[],handle=fs.opendirSync(directory);
        try{for(let item=handle.readSync();item;item=handle.readSync()){
            if(names.length>=3||!item.isFile()||!["accepted.json","running.json","result.json"].includes(item.name))throw new JobError(409,"command-files-invalid");
            names.push(item.name);
        }}finally{handle.closeSync();}
        return names.sort();
    }
    /** 只允许固定 1000 份历史，所有残留目录也计数；新批次会扩展治理策略，当前不自动清除。 */
    reserve(accepted: WebCommandAccepted): boolean {
        assertWritableStorage(this.cfg.output, accepted.projectId);
        assertCacheRoot(this.cfg.output);
        const root = safeJoin(this.cfg.output, "service-commands"), directory = this.directory(accepted.requestId);
        if (fs.existsSync(directory))
            return false;
        if (fs.existsSync(root)) {
            const handle = fs.opendirSync(root);
            let count = 0;
            try {
                for (let item = handle.readSync(); item; item = handle.readSync()) {
                    if (++count >= 1000)
                        throw new JobError(429, "command-capacity");
                    if (!item.isDirectory() || !JOB_UUID.test(item.name))
                        throw new JobError(409, "command-directory-invalid");
                }
            }
            finally {
                handle.closeSync();
            }
        }
        fs.mkdirSync(root, { recursive: true });
        try {
            fs.mkdirSync(directory);
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST")
                return false;
            throw error;
        }
        this.append(accepted.requestId, "accepted.json", accepted);
        return true;
    }
    /** 写新阶段，不覆盖已存在内容；失败文件保留供检查。 */
    append(id: string, name: "accepted.json" | "running.json" | "result.json", value: unknown): void {
        assertWritableStorage(this.cfg.output, this.cfg.projectId);
        assertCacheRoot(this.cfg.output);
        const text = JSON.stringify(value), file = safeJoin(this.directory(id), name);
        if (Buffer.byteLength(text) > 16000)
            throw new JobError(413, "command-record-budget");
        const fd = fs.openSync(file, "wx", 0o600);
        try {
            fs.writeFileSync(fd, text);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        this.observed.set(`${id}/${name}`, hash(text));
    }
    /** 只读三阶段；返回缺阶段与完整摘要，调用者决定显示未知，绝不在这里恢复写入。 */
    read(id: string, projectId: string): {
        accepted: WebCommandAccepted | null;
        running: WebCommandRunning | null;
        result: WebCommandResult | null;
        acceptedHash: string | null;
        runningHash: string | null;
    } | null {
        assertCacheRoot(this.cfg.output);
        const directory = this.directory(id);
        if (!fs.existsSync(directory)) {
            if ([...this.observed.keys()].some(key => key.startsWith(id + "/")))
                throw new JobError(409, "command-changed");
            return null;
        }
        const stat = fs.lstatSync(directory);
        if (!stat.isDirectory() || stat.isSymbolicLink())
            throw new JobError(409, "command-directory-invalid");
        const names = this.names(directory);
        const read = (name: string) => { const key = `${id}/${name}`, previous = this.observed.get(key); if (!names.includes(name)) {
            if (previous)
                throw new JobError(409, "command-changed");
            return null;
        } const stat = fs.lstatSync(safeJoin(directory, name)); if (!stat.isFile() || stat.nlink !== 1)
            throw new JobError(409, "command-file-invalid"); const file = readCacheFile(directory, name, 16000); if (previous && previous !== file.hash)
            throw new JobError(409, "command-changed"); this.observed.set(key, file.hash); return { bytes: file.bytes, sha: file.hash, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as unknown }; };
        try {
            const a = read("accepted.json"), r = read("running.json"), done = read("result.json");
            if (!a) {
                if (r || done)
                    throw new JobError(409, "command-sequence-invalid");
                return { accepted: null, running: null, result: null, acceptedHash: null, runningHash: null };
            }
            const accepted = parseCommandAccepted(a.value, projectId, id), running = r ? parseCommandRunning(r.value, id, a.sha) : null;
            if (done && !r)
                throw new JobError(409, "command-sequence-invalid");
            const result = done ? parseCommandResult(done.value, accepted, r!.sha) : null;
            // 三份小记录复读，防止从不同版本拼接阶段；相同内容并不授予写许可。
            for (const [name, file] of [["accepted.json", a], ["running.json", r], ["result.json", done]] as const)
                if (file && hash(readCacheFile(directory, name, 16000).bytes) !== file.sha)
                    throw new JobError(409, "command-changed");
            if (JSON.stringify(this.names(directory)) !== JSON.stringify(names))
                throw new JobError(409, "command-changed");
            return { accepted, running, result, acceptedHash: a.sha, runningHash: r?.sha ?? null };
        }
        catch (error) {
            throw error instanceof JobError ? error : new JobError(409, "command-record-invalid");
        }
    }
}
