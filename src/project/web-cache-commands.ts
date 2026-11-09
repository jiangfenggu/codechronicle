/**
 * 缓存 Web 管理入口：规划、批准、隔离、恢复独立授权，调用原生 E2/E3，不复制移动算法。
 * 管理记录严格无路径/自由正文，只读查询核验原生历史与实际状态；重复请求不执行动作。
 */
import { CacheWebStore } from "./cache-web-store";
import { parseCacheWebInput, cacheWebHash } from "./cache-web-validation";
import { JobError } from "./job-store";
import { projectIdentity } from "./identity";
import { QuerySnapshot } from "./query-snapshot";
import { cacheSettings } from "./cache-config";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance, restoreCacheMaintenance } from "./cache-quarantine-operations";
import { readCacheFile } from "./cache-storage";
import { parseCachePlanRecord, fileOf } from "./cache-plan-record";
import { parseCachePrepared, parseCacheJournal, MAX_PREPARED_BYTES } from "./cache-quarantine-store";
import { cacheActualView } from "./cache-web-query";
import type { ProjectConfig } from "./types";
import type { CacheWebAccepted, CacheWebAction, CacheWebInput, CacheWebResult, CacheWebHooks } from "./cache-web-types";
import * as fs from "node:fs";
import { safeJoin, hash } from "./paths";
export class WebCacheCommands {
    constructor(readonly cfg: ProjectConfig, private readonly active: Map<string, Promise<void>>, private readonly stopped: () => boolean, private readonly hooks: CacheWebHooks = {}) { }
    private authorize(action: CacheWebAction): void {
        if (this.stopped())
            throw new JobError(503, "web-service-stopping");
        const settings = cacheSettings(this.cfg);
        if (!settings.enabled)
            throw new JobError(403, "cache-maintenance-disabled");
        if (action === "cache-plan" ? !(this.cfg.web?.allowTasks && this.cfg.server?.allowedActions.includes("cache-plan")) : action === "cache-review" ? !this.cfg.web?.allowReview : !(this.cfg.web?.allowApply && settings.allowQuarantine))
            throw new JobError(403, "cache-action-disabled");
    }
    /** 固定已登记目标读取，不能接任意 path；日志状态与真实源/目标分别展示。 */
    inspect(id: string) {
        const store = new CacheWebStore(this.cfg.output, projectIdentity(this.cfg)), chain = store.read(id);
        if (!chain)
            throw new JobError(404, "cache-command-not-found");
        const a = chain.accepted;
        const base = { version: 1, requestId: id, action: a?.action ?? null, requestHash: a?.requestHash ?? null, status: chain.result?.status ?? (this.active.has(`cache:${id}`) ? chain.running ? "running" : "accepted" : "outcome-unknown"), native: null as unknown };
        if (!a)
            return base;
        const targetId = chain.result?.result?.id ?? a.target.id;
        if (!targetId)
            return base;
        try {
            const bindings = new Map<string, {
                hash: string;
                max: number;
            }>();
            const read = (relative: string, max: number) => { const stat = fs.lstatSync(safeJoin(this.cfg.output, relative)); if (stat.nlink !== 1)
                throw new Error("native-alias"); const value = readCacheFile(this.cfg.output, relative, max); bindings.set(relative, { hash: value.hash, max }); return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(value.bytes)) as unknown; };
            const verify = () => { for (const [relative, value] of bindings)
                if (readCacheFile(this.cfg.output, relative, value.max).hash !== value.hash)
                    throw new Error("native-changed"); if (hash(JSON.stringify(store.read(id))) !== hash(JSON.stringify(chain)))
                throw new Error("command-changed"); };
            if (a.action === "cache-plan" || a.action === "cache-review") {
                // 缺终态不能根据随机生成的新计划或批准猜测本请求成功；已保存结果逐条核对原生历史。
                if (!chain.result?.result)
                    return base;
                const result = chain.result.result, record = parseCachePlanRecord(read(fileOf(targetId), 1000000));
                if (record.plan.projectId !== a.projectId || record.planHash !== result.planHash || result.approvalHash && !record.reviews.some(row => row.approvalHash === result.approvalHash && row.decision === (a.target.decision === "accept" ? "approved" : "rejected")))
                    throw new Error("native-binding");
                verify();
                return { ...base, native: { id: targetId, planHash: record.planHash, approvalHash: result.approvalHash, state: result.approvalHash ? record.reviews.find(row => row.approvalHash === result.approvalHash)!.decision : "pending-review", current: "not-evaluated" } };
            }
            const prefix = `maintenance/quarantine/${targetId}`, prepared = parseCachePrepared(read(`${prefix}/prepared.json`, MAX_PREPARED_BYTES));
            if (prepared.projectId !== a.projectId || prepared.operationId !== targetId || a.target.planHash !== null && a.target.planHash !== prepared.record.planHash || a.target.approvalHash !== null && a.target.approvalHash !== prepared.approvalHash || a.target.bindingHash !== null && a.target.bindingHash !== prepared.bindingHash)
                throw new Error("native-binding");
            let journal = null;
            try {
                journal = parseCacheJournal(read(`${prefix}/journal.json`, 1000000), prepared);
            }
            catch (e) {
                if ((e as NodeJS.ErrnoException).code !== "ENOENT")
                    throw e;
            }
            const actual = cacheActualView(this.cfg, prepared);
            if (hash(JSON.stringify(actual)) !== hash(JSON.stringify(cacheActualView(this.cfg, prepared))))
                throw new Error("cache-physical-changed");
            verify();
            if (!journal && fs.existsSync(safeJoin(this.cfg.output, `${prefix}/journal.json`)))
                throw new Error("journal-appeared");
            return { ...base, native: { id: targetId, planHash: prepared.record.planHash, approvalHash: prepared.approvalHash, bindingHash: prepared.bindingHash, phase: journal?.phase ?? null, status: journal?.status ?? "journal-missing", actual } };
        }
        catch {
            return { ...base, native: null, observation: "native-unverified" };
        }
    }
    /**
     * 先受理再调用原生 E2/E3，共用治理活动槽位，避免同服务多个维护同时执行。
     * @param action 固定管理动作，不是任务队列中的任意命令。
     * @param raw 客户端 DTO，ID/审批摘要/理由均由严格 parser 校验。
     * @returns 原请求观测与原生实际状态；不同意图复用同 ID 冲突，失败从不自动重试。
     */
    async run(action: CacheWebAction, raw: unknown) {
        const input = parseCacheWebInput(action, raw), projectId = projectIdentity(this.cfg), store = new CacheWebStore(this.cfg.output, projectId), requestHash = cacheWebHash(action, input), existing = store.read(input.requestId);
        if (existing) {
            if (existing.accepted && existing.accepted.requestHash !== requestHash)
                throw new JobError(409, "cache-command-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize(action);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const snapshot = new QuerySnapshot(this.cfg);
        await snapshot.initialize();
        if (!snapshot.projectId || snapshot.projectId !== projectId)
            throw new JobError(409, "project-identity-required");
        if (input.id)
            snapshot.read(fileOf(input.id), 1000000);
        if (action === "cache-restore")
            snapshot.read(`maintenance/quarantine/${input.operationId}/prepared.json`, MAX_PREPARED_BYTES);
        await snapshot.verify();
        const concurrent = store.read(input.requestId);
        if (concurrent) {
            if (concurrent.accepted?.requestHash !== requestHash)
                throw new JobError(409, "cache-command-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize(action);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const accepted: CacheWebAccepted = { version: 1, kind: "cache-web-accepted", projectId, requestId: input.requestId, action, requestHash, createdAt: new Date().toISOString(), target: { id: input.id ?? input.operationId ?? null, planHash: input.planHash ?? null, approvalHash: input.approvalHash ?? null, bindingHash: input.bindingHash ?? null, decision: input.decision ?? null } };
        if (!store.reserve(accepted))
            throw new JobError(409, "cache-command-conflict");
        this.hooks.atStage?.("accepted", input.requestId);
        const pending = Promise.resolve().then(() => this.execute(accepted, input, store));
        this.active.set(`cache:${input.requestId}`, pending);
        try {
            await pending;
        }
        finally {
            this.active.delete(`cache:${input.requestId}`);
        }
        return this.inspect(input.requestId);
    }
    private async execute(a: CacheWebAccepted, input: CacheWebInput, store: CacheWebStore) {
        const id = a.requestId, prior = store.read(id)!;
        store.append(id, "running.json", { version: 1, kind: "cache-web-running", requestId: id, previousHash: prior.acceptedHash, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", id);
        const running = store.read(id)!;
        let result: CacheWebResult["result"] = null;
        const check = () => { this.authorize(a.action); if (projectIdentity(this.cfg) !== a.projectId)
            throw new JobError(409, "cache-project-changed"); const live = store.read(id); if (live?.accepted?.requestHash !== a.requestHash)
            throw new JobError(409, "cache-command-changed"); };
        try {
            check();
            if (a.action === "cache-plan" || a.action === "cache-review") {
                const record = a.action === "cache-plan" ? await planCacheMaintenance(this.cfg, { beforeWrite: check }) : await reviewCacheMaintenance(this.cfg, { id: input.id!, expectedHash: input.planHash!, decision: input.decision!, note: input.note! }, { beforeWrite: check });
                result = { id: record.plan.id, planHash: record.planHash, approvalHash: record.reviews.at(-1)?.approvalHash ?? null, bindingHash: null, phase: null, status: null };
            }
            else {
                const point: NonNullable<CacheWebHooks["nativePoint"]> = (point, index) => { check(); this.hooks.nativePoint?.(point, index); check(); };
                const native = a.action === "cache-apply" ? await applyCacheMaintenance(this.cfg, { id: input.id!, expectedHash: input.planHash!, approvalHash: input.approvalHash!, operationId: input.operationId! }, { point }) : await restoreCacheMaintenance(this.cfg, { operationId: input.operationId!, expectedHash: input.bindingHash! }, { point });
                result = { id: native.prepared.operationId, planHash: native.prepared.record.planHash, approvalHash: native.prepared.approvalHash, bindingHash: native.prepared.bindingHash, phase: native.journal.phase, status: native.journal.status };
            }
        }
        catch { /* 不猜测外部异常是否在原生提交前；状态和冲突只能从原生记录/实际字节观察。 */ }
        this.hooks.atStage?.("native-returned", id);
        store.append(id, "result.json", { version: 1, kind: "cache-web-result", requestId: id, previousHash: running.runningHash, finishedAt: new Date().toISOString(), status: result ? "recorded" : "outcome-unknown", result });
        this.hooks.atStage?.("result", id);
    }
}
