/**
 * 候选Web命令：受理/运行先持久化，复用原生锁与提交器，同requestId仅查询。
 * Java对照：控制层拥有会话/权限，服务拥有共享活动槽，原生Repository仍是唯一权威写入。
 */
import { projectIdentity } from "./identity";
import { JobError } from "./job-store";
import { WEB_DEFAULTS } from "./web-config";
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { CandidateWebStore } from "./candidate-web-store";
import { readCandidateWebNative, inspectCandidateWeb } from "./candidate-web-native";
import { parseCandidateWebInput, candidateWebHash } from "./candidate-web-validation";
import { queryCandidateAction } from "./candidate-web-query";
import { reviewCandidates, importCandidates } from "./candidate-service";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import type { CandidateWebAccepted, CandidateWebAction, CandidateWebInput, CandidateWebResult } from "./candidate-web-types";
import type { ProjectConfig } from "./types";
import type { WebGovernanceHooks } from "./web-command-types";
export class WebCandidateCommands {
    readonly store: CandidateWebStore;
    constructor(readonly cfg: ProjectConfig, readonly active: Map<string, Promise<void>>, readonly stopped: () => boolean, readonly hooks: WebGovernanceHooks = {}) { this.store = new CandidateWebStore(cfg.output, projectIdentity(cfg)); }
    /**
     * 返回一个捕获 used 的闭包，相当于 Java 的有状态预算对象。
     * 所有嵌套读取共用同一个累计值；失败读取不返还额度，避免反复失败绕过限制。
     */
    private account() { let used = 0; return (n: number) => { if (!Number.isSafeInteger(n) || n < 0 || (used += n) > (this.cfg.web?.maxReadBytes ?? WEB_DEFAULTS.maxReadBytes)) throw new QueryError(413, "candidate-web-read-budget"); }; }
    private authorize(action: CandidateWebAction) {
        if (this.stopped()) throw new JobError(503, "web-service-stopping");
        if (!this.cfg.memoryEvolution?.enabled || (action === "candidate-review" ? !this.cfg.web?.allowReview : !this.cfg.web?.allowCandidateImport)) throw new JobError(403, "candidate-action-disabled");
    }
    inspect(id: string) { return inspectCandidateWeb(this.cfg.output, projectIdentity(this.cfg), id, this.active.has(`candidate:${id}`), new EvolutionGovernanceBudget(this.account()), this.store); }
    async run(action: CandidateWebAction, raw: unknown, sessionCheck: () => void = () => {}) {
        const input = parseCandidateWebInput(action, raw), commandHash = candidateWebHash(action, input), account = this.account();
        const previous = this.store.read(input.requestId, account);
        if (previous) { if (previous.accepted?.commandHash !== commandHash) throw new JobError(409, "candidate-command-conflict"); sessionCheck(); return this.inspect(input.requestId); }
        const check = () => {
            this.authorize(action); sessionCheck();
            account(4096); // projectIdentity 的内部文件硬限；每次授权复核均保守预留。
            if (projectIdentity(this.cfg) !== input.projectId) throw new JobError(409, "candidate-command-project-mismatch");
        };
        check(); if (this.active.size) throw new JobError(429, "command-capacity-active");
        const snapshot = new QuerySnapshot(this.cfg, account); await snapshot.initialize();
        const preview = (await queryCandidateAction(snapshot, input.bundleId)).data; await snapshot.verify();
        if ("decision" in input) {
            if (action !== "candidate-review" || input.expectedHash !== preview.planHash || !preview.reviewable) throw new JobError(409, "candidate-review-not-current");
        } else {
            if (action !== "candidate-import" || input.kind !== preview.kind || input.planHash !== preview.planHash || input.reviewHash !== preview.review?.reviewHash || !preview.importable || preview.operation && input.operationId !== preview.operation.operationId) throw new JobError(409, "candidate-import-preview-changed");
        }
        check(); if (this.active.size) throw new JobError(429, "command-capacity-active");
        const accepted: CandidateWebAccepted = { version: 1, kind: "candidate-web-accepted", projectId: input.projectId, requestId: input.requestId, action, commandHash, createdAt: new Date().toISOString(), input };
        if (!this.store.reserve(accepted)) { if (this.store.read(input.requestId, account)?.accepted?.commandHash !== commandHash) throw new JobError(409, "candidate-command-conflict"); return this.inspect(input.requestId); }
        this.hooks.atStage?.("accepted", input.requestId);
        const key = `candidate:${input.requestId}`, promise = Promise.resolve().then(() => this.execute(accepted, input, check, account)); this.active.set(key, promise);
        try { await promise; } finally { this.active.delete(key); }
        return this.inspect(input.requestId);
    }
    private async execute(a: CandidateWebAccepted, input: CandidateWebInput, check: () => void, account: (bytes: number) => void) {
        const id = a.requestId, first = this.store.read(id, account)!;
        this.store.append(id, "running.json", { version: 1, kind: "candidate-web-running", requestId: id, previousHash: first.acceptedHash!, startedAt: new Date().toISOString() }); this.hooks.atStage?.("running", id);
        const running = this.store.read(id, account)!; let attempted = false, status: CandidateWebResult["status"] = "outcome-unknown";
        try {
            check();
            const beforeWrite = () => { check(); this.store.read(id, account); attempted = true; };
            // 故障注入在原生最终来源复核之前；真正写前回调保持同步，只校验会话/权限。
            const point = (phase: string) => { if (["before-review", "before-replace"].includes(phase)) this.hooks.atStage?.("before-commit", id); if (phase === "after-replace") this.hooks.atStage?.("after-commit", id); if (phase === "before-projection") this.hooks.atStage?.("before-projection", id); };
            if ("decision" in input) {
                const { version, requestId, projectId, ...native } = input; void version; void requestId; void projectId;
                await reviewCandidates(this.cfg, native, { accountRead: account, beforeWrite, point }); this.hooks.atStage?.("after-commit", id);
            } else { const { requestId, ...native } = input; void requestId; await importCandidates(this.cfg, native, { accountRead: account, beforeWrite, point }); }
            status = "completed";
        } catch { status = attempted ? "outcome-unknown" : "rejected"; }
        let outcome = null;
        try {
            outcome = readCandidateWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account));
            if (outcome && ["reviewed", "committed"].includes(outcome.nativeState)) status = "completed";
            else if (outcome && outcome.nativeState !== "not-started") status = "outcome-unknown";
            else if (status === "rejected") outcome = null;
        } catch { status = "outcome-unknown"; }
        this.hooks.atStage?.("before-result", id);
        this.store.append(id, "result.json", { version: 1, kind: "candidate-web-result", requestId: id, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status, outcome }); this.hooks.atStage?.("result", id);
    }
}
