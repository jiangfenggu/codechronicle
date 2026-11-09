/**
 * 固定项目唯一任务协调器：Bearer/Web 共用串行执行、容量与持久化，Web 另加不可重放的受理绑定。
 * Java 对照：一个队列工作线程 + 每任务 CancellationToken；文件收据与任务文件之间没有事务。
 */
import * as fs from "node:fs";
import { ProjectActivity } from "./project-activity";
import { isGenerationJobAction, parseGenerationJobInput } from "./generation-job-input";
import { createGenerationJobBinding } from "./generation-job-binding";
import { readGenerationJobNative } from "./generation-job-native";
import { authorizeGenerationJob, registerGenerationJobFormats, type GenerationJobControl } from "./generation-job-service";
import { candidateDigest } from "./candidate-validation";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { randomUUID } from "node:crypto";
import { hash, safeJoin, withProjectLock } from "./paths";
import { initializeProjectIdentity, projectIdentity } from "./identity";
import { withCancellation } from "../cancellation";
import { parseJobInput, type JobInput } from "./service-actions";
import { JobError, JobStore, JOB_UUID } from "./job-store";
import type { ProjectConfig } from "./types";
import type { ServiceJob, WebSubmission, SubmissionView, JobCoordinatorHooks, WebJobPort } from "./job-types";
/** 固定字段顺序且保留字符串原文；请求对象的键顺序不同不应改变相同意图的摘要。 */
export function jobRequestHash(input: JobInput): string {
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined).sort(([a], [b]) => a < b ? -1 : 1).map(([key, entry]) => [key, canonical(entry)])) : value;
    return hash(JSON.stringify(["web-job-request-v1", canonical(input)]));
}
export class JobCoordinator implements WebJobPort {
    readonly store: JobStore;
    private readonly jobs = new Map<string, ServiceJob>();
    private readonly queue: {
        job: ServiceJob;
        input: JobInput;
        sessionCheck?: () => void;
    }[] = [];
    private active: {
        id: string;
        controller: AbortController;
        done: Promise<void>;
    } | undefined;
    private stopping = false;
    private readonly unsubscribeIdle: () => void;
    private failedWrites = false;
    private boundProject: string | null;
    constructor(readonly cfg: ProjectConfig, private readonly executor: (input: JobInput, control?: GenerationJobControl) => Promise<unknown>, private readonly hooks: JobCoordinatorHooks = {}, private readonly activity = new ProjectActivity()) {
        this.store = new JobStore(cfg);
        this.unsubscribeIdle = activity.onIdle(() => this.kick());
        this.boundProject = fs.existsSync(safeJoin(cfg.output, "knowledge/project-identity.json")) ? projectIdentity(cfg) : null;
    }
    /** 启动读取已有任务并把旧 queued/running 写为 interrupted；永不重建内存执行队列。调用者已持服务锁。 */
    load(): void {
        const names = this.store.names("service-jobs").filter(name => JOB_UUID.test(name.slice(0, -5)) && name.endsWith(".json"));
        if (names.length > this.cfg.server!.maxJobs)
            throw new Error("已保存任务超过maxJobs");
        for (const name of names) {
            let job: ServiceJob;
            try {
                job = this.store.readJob(name.slice(0, -5))!;
            }
            catch (error) {
                throw error instanceof JobError && error.code === "job-json-invalid" ? new Error("任务状态不是有效JSON；为保护内容，不回显原文") : error;
            }
            if (["queued", "running"].includes(job.status)) {
                job.status = "interrupted";
                job.error = job.control ? "user-cancelled" : "Service stopped before task completion; resubmit explicitly.";
                job.finishedAt = new Date().toISOString();
                this.store.saveJob(job);
            }
            delete job.result;
            this.jobs.set(job.id, job);
        }
    }
    isStopping(): boolean { return this.stopping; }
    atCapacity(): boolean { return this.queue.length >= this.cfg.server!.maxQueue || this.jobs.size >= this.cfg.server!.maxJobs; }
    private available(input: JobInput): void {
        if (this.stopping)
            throw new JobError(503, "service-stopping");
        if (!this.cfg.server!.allowedActions.includes(input.action))
            throw new JobError(403, "job-action-disabled");
        if (this.atCapacity())
            throw new JobError(429, "job-capacity");
    }
    read(id: string): ServiceJob | null { return this.jobs.has(id) ? this.store.readJob(id) : null; }
    /** Bearer只读任务详情；生成任务也必须核对原生事实，不能仅返回持久completed。 */
    inspectJob(id: string) {
        const job = this.read(id); if (!job || !job.native) return job;
        try {
            const native = readGenerationJobNative(this.cfg.output, job.native.projectId, job.native.binding, new EvolutionGovernanceBudget(this.readBudget()));
            return { ...job, status: job.status === "complete" && !native.complete ? "outcome-unknown" : job.status, result: native, authority: native.complete || job.status !== "complete" ? "verified" : "unverified" };
        } catch (error) {
            if (error instanceof EvolutionGovernanceBudgetError || error instanceof JobError && error.status === 413) throw new JobError(413, "generation-job-read-budget");
            return { ...job, status: job.status === "complete" ? "outcome-unknown" : job.status, result: null, authority: "unverified" };
        }
    }
    /** 保留 Bearer 无 requestId 的旧提交协议；调用者在发送受理响应后 kick。 */
    submitLegacy(raw: JobInput): ServiceJob {
        const input = parseJobInput(raw);
        this.available(input);
        const job: ServiceJob = { id: randomUUID(), action: input.action, status: "queued", createdAt: new Date().toISOString() };
        if (isGenerationJobAction(input.action)) {
            const generation = parseGenerationJobInput(input); authorizeGenerationJob(this.cfg, generation, false);
            if (!this.boundProject) throw new JobError(409, "generation-job-existing-project-required");
            job.native = { version: 1, projectId: this.boundProject, binding: createGenerationJobBinding(generation) };
            registerGenerationJobFormats(this.cfg, () => this.activity.size > 0);
        }
        this.store.saveJob(job, true);
        this.jobs.set(job.id, job);
        this.queue.push({ job, input });
        return { ...job };
    }
    private async identityForSubmission(): Promise<string> {
        if (!fs.existsSync(safeJoin(this.cfg.output, "knowledge/project-identity.json"))) {
            if(this.boundProject!==null)throw new JobError(409,"submission-project-changed");
            // 首个显式 Web 写任务可初始化稳定身份；只读 GET/serve 初始化不执行此分支。
            await withProjectLock(this.cfg.output, async () => { initializeProjectIdentity(this.cfg); });
        }
        const current = projectIdentity(this.cfg);
        if (this.boundProject !== null && current !== this.boundProject)
            throw new JobError(409, "submission-project-changed");
        this.boundProject = current;
        return current;
    }
    /**
     * 先保存不可变受理记录，再保存任务，再入队。相同 requestId 的重试仅返回原状态。
     * @param requestId 客户端明确生成并保存的稳定 UUID；网络断连不能据此换新 ID 自动重发。
     * @param raw 经原生 parseJobInput 再校验的任务输入，不接收任意配置/命令。
     * @returns 原受理绑定与目前任务状态，outcome-unknown 不代表执行失败或可重试。
     * @throws 资料损坏、身份/输入冲突或容量失败时拒绝；已出现的记录不删除，不自动重新执行。
     */
    // sessionCheck保留原会话的身份，新的登录不能替排队中的旧请求补授权。
    // 函数仅存在本进程内；重启从磁盘读取时永不复建执行队列。
    async submit(requestId: string, raw: JobInput, sessionCheck: () => void = () => {}): Promise<SubmissionView> {
        if (!JOB_UUID.test(requestId))
            throw new JobError(400, "submission-id-invalid");
        const input = parseJobInput(raw), requestHash = jobRequestHash(input);
        sessionCheck();
        if (!this.cfg.web?.allowTasks)
            throw new JobError(403, "web-tasks-disabled");
        const known = this.store.readSubmission(requestId, projectIdentity(this.cfg));
        if (known) {
            if (known.requestHash !== requestHash)
                throw new JobError(409, "submission-request-conflict");
            return this.view(known);
        }
        // 收据被意外移走但任务仍在时，反向绑定阻止同一 ID 重新执行。
        if([...this.jobs.values()].some(job=>job.submission?.requestId===requestId))throw new JobError(409,"submission-receipt-missing");
        this.available(input);
        const generation = isGenerationJobAction(input.action) ? parseGenerationJobInput(input) : null;
        if (generation) { authorizeGenerationJob(this.cfg, generation, true, sessionCheck); if (!this.boundProject) throw new JobError(409, "generation-job-existing-project-required"); }
        const projectId = await this.identityForSubmission(), previous = this.store.readSubmission(requestId, projectId);
        if (previous) {
            if (previous.requestHash !== requestHash)
                throw new JobError(409, "submission-request-conflict");
            return this.view(previous);
        }
        this.available(input);
        const job: ServiceJob = { id: randomUUID(), action: input.action, status: "queued", createdAt: new Date().toISOString(), submission: { version: 1, projectId, requestId, requestHash } };
        const receipt: WebSubmission = { version: 1, kind: "web-job-submission", projectId, requestId, requestHash, jobId: job.id, action: input.action, acceptedAt: job.createdAt };
        if (generation) {
            authorizeGenerationJob(this.cfg, generation, true, sessionCheck);
            const native = createGenerationJobBinding(generation);
            job.native = { version: 1, projectId, binding: native };
            job.submission = { ...job.submission!, version: 2, nativeHash: candidateDigest(native) };
            receipt.version = 2; receipt.native = native;
            registerGenerationJobFormats(this.cfg, () => this.activity.size > 0);
        }
        this.store.createSubmission(receipt);
        this.hooks.atStage?.("submission-saved", requestId);
        this.store.saveJob(job, true);
        this.hooks.atStage?.("job-saved", job.id);
        this.jobs.set(job.id, job);
        this.queue.push({ job, input, sessionCheck });
        // 受理/任务/队列已经保存，结果观察失败也不能让队列永久搁置。
        // 客户端查询失败时仍保留requestId；此处绝不创建第二份任务或重放原生run。
        queueMicrotask(() => this.kick());
        return this.view(receipt);
    }
    /** 纯读取，不创建目录、补任务或推进队列；缺任务返回 outcome-unknown。 */
    inspect(requestId: string): SubmissionView {
        const receipt = this.store.readSubmission(requestId, projectIdentity(this.cfg));
        if (!receipt)
            throw new JobError(404, "submission-not-found");
        return this.view(receipt);
    }
    private view(receipt: WebSubmission): SubmissionView {
        const job = this.store.readJob(receipt.jobId);
        if (job && (job.action !== receipt.action || job.createdAt !== receipt.acceptedAt || job.submission?.projectId !== receipt.projectId || job.submission.requestId !== receipt.requestId || job.submission.requestHash !== receipt.requestHash || job.submission.version !== receipt.version || receipt.version === 2 && (candidateDigest(job.native?.binding) !== candidateDigest(receipt.native) || job.native?.projectId !== receipt.projectId)))
            throw new JobError(409, "submission-job-conflict");
        const owned = job?.status !== "queued" || this.queue.some(item => item.job.id === job.id);
        const view: SubmissionView = { version: 1, requestId: receipt.requestId, requestHash: receipt.requestHash, jobId: receipt.jobId, action: receipt.action, acceptedAt: receipt.acceptedAt, status: job && owned ? job.status : "outcome-unknown", cancelRequested: !!job?.control };
        if (receipt.native) {
            view.binding = receipt.native;
            try {
                const native = readGenerationJobNative(this.cfg.output, receipt.projectId, receipt.native, new EvolutionGovernanceBudget(this.readBudget()));
                view.native = native; view.authority = "verified";
                // 完成标签必须被完整原生事实支持；未知绝不触发队列或回执补写。
                if (view.status === "complete" && !native.complete) { view.status = "outcome-unknown"; view.authority = "unverified"; }
            } catch (error) {
                if (error instanceof EvolutionGovernanceBudgetError || error instanceof JobError && error.status === 413) throw new JobError(413, "generation-job-read-budget");
                view.native = null; view.authority = "unverified"; if (view.status === "complete") view.status = "outcome-unknown";
            }
        }
        return view;
    }
    /** 单任务取消先保存意图；不能取消整个服务，也不能把外部请求副作用解释为撤销。 */
    cancel(id: string) {
        const saved = this.read(id);
        if (!saved)
            throw new JobError(404, "job-not-found");
        // 取消减少后续副作用：已认证操作者可停止撤销执行许可后的维护任务。
        // 普通任务仍保持旧allowTasks/动作白名单契约；这个分支不授予新的运行许可。
        if (!saved.native) {
            if (!this.cfg.web?.allowTasks) throw new JobError(403, "web-tasks-disabled");
            if (!this.cfg.server!.allowedActions.includes(saved.action)) throw new JobError(403, "job-action-disabled");
        }
        if (!["queued", "running"].includes(saved.status) || saved.control)
            return { id, status: saved.status, cancelRequested: !!saved.control };
        const job = this.jobs.get(id)!, next: ServiceJob = { ...saved, control: { version: 1, cancelRequestedAt: new Date().toISOString(), reason: "user-cancelled" } };
        if (saved.status === "queued") {
            next.status = "interrupted";
            next.error = "user-cancelled";
            next.finishedAt = new Date().toISOString();
        }
        this.store.saveJob(next);
        Object.assign(job, next);
        if (saved.status === "queued") {
            const index = this.queue.findIndex(item => item.job.id === id);
            if (index >= 0)
                this.queue.splice(index, 1);
        }
        else
            this.active?.id === id && this.active.controller.abort();
        this.hooks.atStage?.("cancel-saved", id);
        return { id, status: job.status, cancelRequested: true };
    }
    /** 每个任务独立额度，嵌套原生读取共用闭包；不按正文字符长度估算文件字节。 */
    private readBudget() { let used = 0; return (bytes: number) => { if (!Number.isSafeInteger(bytes) || bytes < 0 || (used += bytes) > (this.cfg.web?.maxReadBytes ?? 256000000)) throw new JobError(413, "generation-job-read-budget"); }; }
    /** 单队列 worker；running 记录保存成功才调用执行器，结果保存失败使服务停止受理新任务。 */
    kick(): void {
        if (this.active || this.stopping || !this.queue.length || this.activity.size)
            return;
        const { job, input, sessionCheck } = this.queue.shift()!, controller = new AbortController(), signal = controller.signal;
        const done = Promise.resolve().then(async () => {
            signal.throwIfAborted();
            if (job.control)
                throw new Error("cancelled-before-run");
            if (job.submission && job.submission.projectId !== projectIdentity(this.cfg))
                throw new Error("project-changed-before-run");
            job.status = "running";
            this.store.saveJob(job);
            this.hooks.atStage?.("job-running", job.id);
            let control: GenerationJobControl | undefined;
            if (job.native) {
                const generation = parseGenerationJobInput(input), native = job.native;
                const authorize = () => {
                    if (this.stopping) throw new JobError(503, "service-stopping");
                    signal.throwIfAborted();
                    if (projectIdentity(this.cfg) !== native.projectId) throw new JobError(409, "generation-job-project-changed");
                    authorizeGenerationJob(this.cfg, generation, !!job.submission, sessionCheck);
                };
                authorize(); control = { binding: native.binding, beforeWrite: authorize, beforeRequest: authorize, accountRead: this.readBudget() };
            }
            const result = await withCancellation(signal, () => this.executor(input, control));
            signal.throwIfAborted();
            if (job.control)
                throw new Error("cancelled-before-finish");
            const encoded = JSON.stringify(result ?? null);
            if (Buffer.byteLength(encoded) > this.cfg.server!.maxResultBytes)
                throw new Error("result-budget");
            job.result = result ?? null;
            job.status = "complete";
        }).catch(() => {
            job.status = signal.aborted || job.control ? "interrupted" : "failed";
            delete job.result;
            job.error = job.control ? "user-cancelled" : "Task failed. Check local configuration, project locks, baseline, model and output limits. Provider details are withheld.";
        }).then(() => {
            job.finishedAt = new Date().toISOString();
            try {
                this.store.saveJob(job);
                this.hooks.atStage?.("job-finished", job.id);
            } catch {
                this.stopping = true;
                this.failedWrites = true;
            }
            delete job.result; // 内存只保留元数据，已保存结果由有界 Repository 按需读取。
        }).finally(() => {
            this.active = undefined;
            this.activity.delete(`job:${job.id}`);
            // 空闲通知安排下一个微任务；不在治理释放调用栈内重入新的业务执行。
        });
        this.active = { id: job.id, controller, done };
        this.activity.set(`job:${job.id}`, done);
    }
    /** 停服保留已有结果并中断排队任务；活动任务在宽限期后由服务外层调用 abortActive。 */
    stop(): void {
        this.stopping = true;
        this.unsubscribeIdle();
        for (const { job } of this.queue.splice(0)) {
            job.status = "interrupted";
            job.error = "Service shut down before execution.";
            job.finishedAt = new Date().toISOString();
            try {
                this.store.saveJob(job);
            }
            catch {
                this.failedWrites = true;
            }
        }
    }
    abortActive(): void { this.active?.controller.abort(); }
    async drain(): Promise<void> { await this.active?.done; if (this.failedWrites)
        throw new Error("服务已停止，但部分任务状态未保存；请核对原始记录"); }
}
