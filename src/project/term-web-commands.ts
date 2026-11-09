/** 本机术语治理共享槽；只调用已验证的原生原子账本服务，页面刷新/同请求重试不重复写入。 */
import { TermWebStore } from "./term-web-store";
import { readTermWebNative } from "./term-web-native";
import { parseTermWebInput, termWebHash } from "./term-web-validation";
import { proposeTerm, reviewTerm } from "./terms";
import { projectIdentity } from "./identity";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { WEB_DEFAULTS } from "./web-config";
import { QueryError,QuerySnapshot } from "./query-snapshot";
import { JobError } from "./job-store";
import type { ProjectConfig } from "./types";
import type { WebGovernanceHooks } from "./web-command-types";
import type { TermWebAction, TermWebAccepted, TermWebResult, TermWebView } from "./term-web-validation";
export class WebTermCommands {
    private store: TermWebStore;
    constructor(readonly cfg: ProjectConfig, private active: Map<string, Promise<void>>, private stopped: () => boolean, private hooks: WebGovernanceHooks = {}) { this.store = new TermWebStore(cfg.output, projectIdentity(cfg)); }
    private authorize() { if (this.stopped())
        throw new JobError(503, "web-service-stopping"); if (!this.cfg.web?.allowReview || !this.cfg.memoryEvolution?.enabled)
        throw new JobError(403, "term-action-disabled"); }
    private account() { let bytes = 0; return (n: number) => { if ((bytes += n) > (this.cfg.web?.maxReadBytes ?? WEB_DEFAULTS.maxReadBytes))
        throw new QueryError(413, "term-web-read-budget"); }; }
    /** 同一权威账本内的回执才证明提交；日志缺终态时仍可核对原生结果，不补写日志。 */
    inspect(id: string): TermWebView {
        const account = this.account(), chain = this.store.read(id, account);
        if (!chain)
            throw new JobError(404, "term-command-not-found");
        const a = chain.accepted, journalStatus = chain.result?.status ?? (this.active.has(`term:${id}`) ? chain.running ? "running" : "accepted" : "outcome-unknown"), base = { version: 1 as const, requestId: id, action: a?.action ?? null, commandHash: a?.commandHash ?? null, journalStatus };
        if (!a)
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null };
        try {
            const budget = new EvolutionGovernanceBudget(account), outcome = readTermWebNative(this.cfg.output, a, budget);
            if (digest(readTermWebNative(this.cfg.output, a, budget)) !== digest(outcome) || digest(this.store.read(id, account)) !== digest(chain) || chain.result?.status === "completed" && !outcome || chain.result?.outcome && digest(chain.result.outcome) !== digest(outcome))
                throw new Error("术语命令或回执变化");
            return { ...base, status: outcome ? "completed" : journalStatus, authority: outcome ? "committed" : journalStatus === "rejected" ? "not-committed" : "unverified", outcome };
        }
        catch (error) {
            if (error instanceof QueryError || error instanceof EvolutionGovernanceBudgetError)
                throw error;
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null };
        }
    }
    /** 受理记录先于原生调用，权限在原生提交钩子再次核对，stop/drain与旧治理共享活动槽。 */
    async run(action: TermWebAction, raw: unknown) {
        const input = parseTermWebInput(action, raw), account = this.account(), commandHash = termWebHash(action, input), old = this.store.read(input.requestId, account);
        if (old) {
            if (old.accepted?.commandHash !== commandHash)
                throw new JobError(409, "term-command-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize();
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        // 不为首次治理自动建库或创建身份；撤销允许源码过期，但身份和保存账本仍须有效。
        const snapshot=new QuerySnapshot(this.cfg,account);await snapshot.initialize();
        if(!snapshot.projectId)throw new JobError(409,"term-project-not-built");
        if(!("decision"in input)||input.decision!=="revoke")snapshot.requireIndex();
        await snapshot.verify();this.authorize();
        const concurrent=this.store.read(input.requestId,account);if(concurrent){if(concurrent.accepted?.commandHash!==commandHash)throw new JobError(409,"term-command-conflict");return this.inspect(input.requestId);}
        if(this.active.size)throw new JobError(429,"command-capacity-active");
        const a: TermWebAccepted = { version: 1, kind: "term-web-accepted", projectId: projectIdentity(this.cfg), requestId: input.requestId, action, input, commandHash, createdAt: new Date().toISOString() };
        if (!this.store.reserve(a))
            throw new JobError(409, "term-command-conflict");
        this.hooks.atStage?.("accepted", input.requestId);
        const key = `term:${input.requestId}`, run = Promise.resolve().then(() => this.execute(a, account));
        this.active.set(key, run);
        try {
            await run;
        }
        finally {
            this.active.delete(key);
        }
        return this.inspect(input.requestId);
    }
    private async execute(a: TermWebAccepted, account: (n: number) => void) {
        const id = a.requestId, first = this.store.read(id, account)!;
        this.store.append(id, "running.json", { version: 1, kind: "term-web-running", requestId: id, previousHash: first.acceptedHash!, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", id);
        const running = this.store.read(id, account)!;
        let attempted = false, status: TermWebResult["status"] = "outcome-unknown";
        const beforeCommit = () => { this.hooks.atStage?.("before-commit", id); this.authorize(); if (projectIdentity(this.cfg) !== a.projectId)
            throw new Error("术语项目变化"); this.store.read(id, account); attempted = true; }, afterCommit = () => this.hooks.atStage?.("after-commit", id);
        try {
            this.authorize();
            const { requestId, ...native } = a.input;
            if ("decision" in native)
                await reviewTerm(this.cfg, native, { accountRead: account, beforeCommit, afterCommit });
            else
                await proposeTerm(this.cfg, native, a.action === "term-revise", { accountRead: account, beforeCommit, afterCommit });
            status = "completed";
        }
        catch {
            status = attempted ? "outcome-unknown" : "rejected";
        }
        let outcome = null;
        try {
            outcome = readTermWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account));
            if (outcome)
                status = "completed";
        }
        catch {
            status = "outcome-unknown";
        }
        this.hooks.atStage?.("before-result", id);
        this.store.append(id, "result.json", { version: 1, kind: "term-web-result", requestId: id, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status, outcome });
        this.hooks.atStage?.("result", id);
    }
}
