/** Web 演进命令应用编排：共享治理活动槽、显式权限、独立日志；同 requestId 只读，恢复需新请求。 */
import { projectIdentity } from "./identity";
import { JobError } from "./job-store";
import { EvolutionWebStore } from "./evolution-web-store";
import { readEvolutionWebNative } from "./evolution-web-native";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { parseEvolutionWebInput, evolutionWebHash, evolutionReviewIntent } from "./evolution-web-validation";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import { reviewEvolution, convertEvolution, inspectEvolutionSuggestion } from "./evolution-governance";
import { maintenancePlanHash } from "./maintenance-store";
import { WEB_DEFAULTS } from "./web-config";
import { QueryError } from "./query-snapshot";
import type { ProjectConfig } from "./types";
import type { WebGovernanceHooks } from "./web-command-types";
import type { EvolutionWebAction, EvolutionWebInput, EvolutionWebAccepted, EvolutionWebResult, EvolutionWebView } from "./evolution-web-types";
export class WebEvolutionCommands {
    private store: EvolutionWebStore;
    constructor(readonly cfg: ProjectConfig, private active: Map<string, Promise<void>>, private stopped: () => boolean, private hooks: WebGovernanceHooks = {}) { this.store = new EvolutionWebStore(cfg.output, projectIdentity(cfg)); }
    private account() { let used = 0; return (n: number) => { if ((used += n) > (this.cfg.web?.maxReadBytes ?? WEB_DEFAULTS.maxReadBytes))
        throw new QueryError(413, "evolution-web-read-budget"); }; }
    private authorize(action: EvolutionWebAction) { if (this.stopped())
        throw new JobError(503, "web-service-stopping"); if (!this.cfg.web?.allowReview || !this.cfg.memoryEvolution?.enabled || action === "evolution-convert" && !this.cfg.memoryGovernance?.maintenance?.enabled)
        throw new JobError(403, "evolution-action-disabled"); }
    /**
     * 只读命令日志并两次核对原生结果。journalStatus 是日志状态，authority 是此刻核对到的事实。
     * @returns 即使日志缺终态，只要精确匹配原生审核/转换，也可报告 committed；不会补写日志。
     */
    inspect(id: string): EvolutionWebView {
        const account = this.account(), chain = this.store.read(id, account);
        if (!chain)
            throw new JobError(404, "evolution-command-not-found");
        const a = chain.accepted;
        const journalStatus = chain.result?.status ?? (this.active.has(`evolution:${id}`) ? chain.running ? "running" : "accepted" : "outcome-unknown"), base = { version: 1 as const, requestId: id, action: a?.action ?? null, commandHash: a?.commandHash ?? null, journalStatus };
        if (!a)
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null, code: "evolution-command-incomplete" };
        try {
            const budget = new EvolutionGovernanceBudget(account), native = readEvolutionWebNative(this.cfg.output, a, budget);
            if (evolutionGovernanceHash(readEvolutionWebNative(this.cfg.output, a, budget)) !== evolutionGovernanceHash(native) || evolutionGovernanceHash(this.store.read(id, account)) !== evolutionGovernanceHash(chain))
                throw new Error("changed");
            if (chain.result?.outcome && native && evolutionGovernanceHash({ ...native, nativeState: chain.result.outcome.nativeState }) !== evolutionGovernanceHash(chain.result.outcome))
                throw new Error("result mismatch");
            if (chain.result?.status === "completed" && !native)
                throw new Error("missing native result");
            const committed = !!native && ["reviewed", "converted"].includes(native.nativeState);
            return { ...base, status: committed ? "completed" : native ? "outcome-unknown" : journalStatus, authority: committed ? "committed" : chain.result?.status === "rejected" && !native ? "not-committed" : "unverified", outcome: native, code: committed ? "evolution-native-confirmed" : native ? "evolution-recovery-required" : "evolution-no-confirmed-result" };
        }
        catch (error) {
            if (error instanceof QueryError || error instanceof EvolutionGovernanceBudgetError)
                throw error;
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null, code: "evolution-native-unverified" };
        }
    }
    /**
     * 受理一条显式 Web 命令。完整预览后再次检查共享槽位，防止 await 期间另一命令抢先执行。
     * @param raw 未信任 HTTP JSON，包含 Web requestId 和独立原生 operationId。
     * @returns 日志与原生观测；网络应答失败时由客户端保存 requestId，再只读查询。
     * Java 对照：这是应用编排器，不替代领域审核服务，也不使用任务执行器执行任意命令。
     */
    async run(action: EvolutionWebAction, raw: unknown): Promise<EvolutionWebView> {
        const input = parseEvolutionWebInput(action, raw), commandHash = evolutionWebHash(action, input), existing = this.store.read(input.requestId);
        if (existing) {
            if (existing.accepted?.commandHash !== commandHash)
                throw new JobError(409, "evolution-command-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize(action);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const account = this.account(), preview = await inspectEvolutionSuggestion(this.cfg, input.analysisId, input.suggestionId, { includePreview: true, accountRead: account });
        if (preview.suggestion.suggestionHash !== input.expectedHash)
            throw new JobError(409, "evolution-suggestion-changed");
        if (action === "evolution-review" && (!preview.reviewable || preview.review))
            throw new JobError(409, "evolution-review-not-current");
        if (action === "evolution-convert" && (!("planHash" in input) || !preview.preview || input.planHash !== preview.preview.planHash || !preview.review || preview.review.decision !== "accept" || preview.review.reviewHash !== input.reviewHash || !preview.conversion && (preview.status !== "current" || !preview.reviewable)))
            throw new JobError(409, "evolution-plan-changed");
        if (action === "evolution-convert" && preview.conversion && preview.conversion.operationId !== input.operationId)
            throw new JobError(409, "evolution-use-original-operation");
        this.authorize(action);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const a: EvolutionWebAccepted = { version: 1, kind: "evolution-web-accepted", projectId: projectIdentity(this.cfg), requestId: input.requestId, action, commandHash, createdAt: new Date().toISOString(), target: { analysisId: input.analysisId, suggestionId: input.suggestionId, suggestionHash: input.expectedHash, operationId: input.operationId, decision: "decision" in input ? input.decision : null, reviewIntentHash: "decision" in input ? evolutionReviewIntent({ analysisId: input.analysisId, suggestionId: input.suggestionId, expectedHash: input.expectedHash, decision: input.decision, note: input.note, operationId: input.operationId }) : null, reviewHash: "reviewHash" in input ? input.reviewHash : null, planHash: "planHash" in input ? input.planHash : null } };
        if (!this.store.reserve(a)) {
            const current = this.store.read(input.requestId, account);
            if (current?.accepted?.commandHash !== commandHash)
                throw new JobError(409, "evolution-command-conflict");
            return this.inspect(input.requestId);
        }
        this.hooks.atStage?.("accepted", input.requestId);
        const key = `evolution:${input.requestId}`, promise = Promise.resolve().then(() => this.execute(a, input, account));
        this.active.set(key, promise);
        try {
            await promise;
        }
        finally {
            this.active.delete(key);
        }
        return this.inspect(input.requestId);
    }
    private async execute(a: EvolutionWebAccepted, input: EvolutionWebInput, account: (bytes: number) => void) {
        const id = a.requestId, first = this.store.read(id, account)!;
        this.store.append(id, "running.json", { version: 1, kind: "evolution-web-running", requestId: id, previousHash: first.acceptedHash!, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", id);
        const running = this.store.read(id, account)!;
        let attempted = false, status: EvolutionWebResult["status"] = "outcome-unknown";
        const check = () => { this.authorize(a.action); if (projectIdentity(this.cfg) !== a.projectId)
            throw new Error("identity"); this.store.read(id, account); };
        try {
            check();
            const { requestId: _id, ...rest } = input;
            if (a.action === "evolution-review" && "decision" in rest) {
                await reviewEvolution(this.cfg, rest, { accountRead: account, beforeReview: () => { this.hooks.atStage?.("before-commit", id); check(); attempted = true; } });
            }
            else if ("planHash" in rest) {
                const { planHash, ...native } = rest;
                await convertEvolution(this.cfg, native, { accountRead: account, beforeConversion: plan => { this.hooks.atStage?.("before-commit", id); check(); if (maintenancePlanHash(plan) !== planHash)
                        throw new Error("preview changed"); attempted = true; }, fault: point => { check(); if (point === "after-proposal")
                        this.hooks.atStage?.("after-commit", id); } });
            }
            status = "completed";
        }
        catch {
            status = attempted ? "outcome-unknown" : "rejected";
        }
        let outcome = null;
        try {
            outcome = readEvolutionWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account));
            if (outcome && ["reviewed", "converted"].includes(outcome.nativeState))
                status = "completed";
            else if (outcome)
                status = "outcome-unknown";
        }
        catch {
            status = "outcome-unknown";
        }
        this.hooks.atStage?.("before-result", id);
        this.store.append(id, "result.json", { version: 1, kind: "evolution-web-result", requestId: id, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status, outcome });
        this.hooks.atStage?.("result", id);
    }
}
