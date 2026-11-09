/**
 * 服务任务的有界文件 Repository。Web 受理记录使用 wx 独占创建，写入失败保留痕迹，绝不凭缺结果重放。
 * Java 对照：文件日志不具备跨文件事务；记录当前性和任务绑定需要在应用层独立检查。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { safeJoin, hash } from "./paths";
import { JOB_ACTIONS } from "./server-config";
import { isGenerationJobAction } from "./generation-job-input";
import { parseGenerationJobBinding } from "./generation-job-binding";
import { candidateDigest } from "./candidate-validation";
import type { ProjectConfig } from "./types";
import type { ServiceJob, WebSubmission } from "./job-types";
export const JOB_UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const digest = /^[a-f0-9]{64}$/;
const date = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value));
/** 稳定错误只返回代码；文件路径、原始 JSON、模型错误与令牌不进入 HTTP 失败正文。 */
export class JobError extends Error {
    constructor(readonly status: number, readonly code: string) { super(code); }
}
/** 旧任务无需新增 version；只有新增 control/submission 各自校验版本，不接受伪造完成标签。 */
export function parseServiceJob(raw: unknown, id: string): ServiceJob {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new JobError(409, "job-state-invalid");
    const job = raw as ServiceJob;
    if (!JOB_UUID.test(id) || job.id !== id || !JOB_ACTIONS.includes(job.action) || !["queued", "running", "complete", "failed", "interrupted"].includes(job.status) || !date(job.createdAt) ||
        job.finishedAt !== undefined && !date(job.finishedAt) || job.error !== undefined && typeof job.error !== "string")
        throw new JobError(409, "job-state-invalid");
    if (job.control !== undefined && (!job.control || Object.keys(job.control).sort().join(",") !== "cancelRequestedAt,reason,version" || job.control.version !== 1 || job.control.reason !== "user-cancelled" || !date(job.control.cancelRequestedAt)))
        throw new JobError(409, "job-control-invalid");
    const submission = job.submission;
    if (submission !== undefined && (!submission || Object.keys(submission).sort().join(",") !== (submission.version === 2 ? "nativeHash,projectId,requestHash,requestId,version" : "projectId,requestHash,requestId,version") || ![1, 2].includes(submission.version) || !JOB_UUID.test(submission.requestId) || !digest.test(submission.requestHash) || typeof submission.projectId !== "string"))
        throw new JobError(409, "job-submission-invalid");
    if (isGenerationJobAction(job.action)) {
        const native = job.native;
        if (!native || Object.keys(native).sort().join(",") !== "binding,projectId,version" || native.version !== 1 || typeof native.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(native.projectId)) throw new JobError(409, "job-native-binding-invalid");
        const binding = parseGenerationJobBinding(native.binding);
        if (binding.kind !== job.action || submission && (submission.version !== 2 || submission.projectId !== native.projectId || submission.nativeHash !== candidateDigest(binding))) throw new JobError(409, "job-native-binding-conflict");
    } else if (job.native !== undefined || submission?.version === 2) throw new JobError(409, "job-native-unexpected");
    return job;
}
/** 固定受理字段，不含可执行输入；requestHash 对应规范化任务，不能拿同 ID 更换意图。 */
export function parseWebSubmission(raw: unknown, projectId: string, requestId: string): WebSubmission {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new JobError(409, "submission-state-invalid");
    const value = raw as WebSubmission;
    if (Object.keys(value).sort().join(",") !== (value.version === 2 ? "acceptedAt,action,jobId,kind,native,projectId,requestHash,requestId,version" : "acceptedAt,action,jobId,kind,projectId,requestHash,requestId,version") || ![1, 2].includes(value.version) || value.kind !== "web-job-submission" ||
        value.projectId !== projectId || value.requestId !== requestId || !JOB_UUID.test(value.requestId) || !JOB_UUID.test(value.jobId) || !digest.test(value.requestHash) || !JOB_ACTIONS.includes(value.action) || !date(value.acceptedAt))
        throw new JobError(409, "submission-state-invalid");
    if (value.version === 2) {
        if (!isGenerationJobAction(value.action) || parseGenerationJobBinding(value.native).kind !== value.action) throw new JobError(409, "submission-native-invalid");
    } else if (isGenerationJobAction(value.action)) throw new JobError(409, "submission-native-required");
    return value;
}
export class JobStore {
    private readonly observed = new Map<string, string>();
    constructor(readonly cfg: ProjectConfig) { assertCacheRoot(cfg.output); }
    /** 只枚举普通文件且计入隐藏临时材料；部分写入仍占容量，不静默清除或恢复。 */
    names(folder: "service-jobs" | "service-submissions"): string[] {
        const result: string[] = [];
        try {
            const directory = safeJoin(this.cfg.output, folder), handle = fs.opendirSync(directory);
            try {
                for (let item = handle.readSync(); item; item = handle.readSync()) {
                    if (!item.isFile() || result.length > this.cfg.server!.maxJobs + 4)
                        throw new JobError(409, "job-directory-invalid-or-full");
                    result.push(item.name);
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
        return result.sort();
    }
    private read(relative: string, max: number): unknown | null {
        try {
            const stat = fs.lstatSync(safeJoin(this.cfg.output, relative));
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > max)
                throw new JobError(409, "job-file-invalid");
            const file = readCacheFile(this.cfg.output, relative, max), previous = this.observed.get(relative);
            if (previous !== undefined && previous !== file.hash)
                throw new JobError(409, "job-file-changed");
            this.observed.set(relative, file.hash);
            return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
        }
        catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                if (this.observed.has(relative))
                    throw new JobError(409, "job-file-changed");
                return null;
            }
            throw error instanceof JobError ? error : new JobError(409, "job-json-invalid");
        }
    }
    readJob(id: string): ServiceJob | null {
        if (!JOB_UUID.test(id))
            throw new JobError(400, "job-id-invalid");
        const raw = this.read(`service-jobs/${id}.json`, this.cfg.server!.maxResultBytes + 16000);
        // JSON null 不是合法缺失记录，单独检查路径存在与否。
        if (raw === null && !fs.existsSync(safeJoin(this.cfg.output, `service-jobs/${id}.json`)))
            return null;
        return parseServiceJob(raw, id);
    }
    readSubmission(id: string, projectId: string): WebSubmission | null {
        if (!JOB_UUID.test(id))
            throw new JobError(400, "submission-id-invalid");
        const relative = `service-submissions/${id}.json`, raw = this.read(relative, 16000);
        if (raw === null && !fs.existsSync(safeJoin(this.cfg.output, relative)))
            return null;
        return parseWebSubmission(raw, projectId, id);
    }
    /** 同目录临时文件 + fsync + rename；不是跨文件事务，不覆盖链接或被外部改动的原记录。 */
    saveJob(job: ServiceJob, create = false): void {
        parseServiceJob(job, job.id);
        const relative = `service-jobs/${job.id}.json`, old = this.readJob(job.id), body = JSON.stringify(job);
        if (create && old !== null)
            throw new JobError(409, "job-already-exists");
        if (Buffer.byteLength(body) > this.cfg.server!.maxResultBytes + 16000)
            throw new JobError(413, "job-result-budget");
        this.write(relative, body, !old);
    }
    createSubmission(value: WebSubmission): void {
        parseWebSubmission(value, value.projectId, value.requestId);
        const names = this.names("service-submissions");
        if (names.length >= this.cfg.server!.maxJobs)
            throw new JobError(429, "submission-capacity");
        this.write(`service-submissions/${value.requestId}.json`, JSON.stringify(value), true);
    }
    private write(relative: string, body: string, exclusive: boolean): void {
        assertWritableStorage(this.cfg.output, this.cfg.projectId);
        assertCacheRoot(this.cfg.output);
        const target = safeJoin(this.cfg.output, relative);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        safeJoin(this.cfg.output, relative);
        const staging = exclusive ? target : safeJoin(this.cfg.output, `service-jobs/.${randomUUID()}.tmp`), fd = fs.openSync(staging, "wx", 0o600);
        try {
            fs.writeFileSync(fd, body);
            fs.fsyncSync(fd);
        }
        finally {
            fs.closeSync(fd);
        }
        if (!exclusive) {
            const current = fs.lstatSync(target);
            if (!current.isFile() || current.nlink !== 1)
                throw new JobError(409, "job-file-invalid");
            // 临时文件写入后再核对旧摘要；外部修改不能在正常状态保存时被静默覆盖。
            const previous=readCacheFile(this.cfg.output,relative,this.cfg.server!.maxResultBytes+16000);
            if(previous.hash!==this.observed.get(relative))throw new JobError(409,"job-file-changed");
            fs.renameSync(staging, safeJoin(this.cfg.output, relative));
        }
        this.observed.set(relative, hash(body));
    }
}
