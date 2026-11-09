/**
 * 整理命令编排，沿用 v1 日志目录/独占规则并新增 v2 类型；与 K/X 共用活动槽位。
 * 批准只写原生提案。D 应用/展示恢复必须是独立命令，GET 和同 requestId 重试均不写。
 */
import { projectIdentity } from "./identity";
import { QuerySnapshot } from "./query-snapshot";
import { parseEventLedger } from "./events";
import { parseMaintenanceProposal } from "./maintenance-store";
import { reviewMemoryMaintenance } from "./memory-maintenance";
import { applyMemoryMaintenance, inspectMaintenanceCommit } from "./memory-apply";
import { WebCommandStore } from "./web-command-store";
import { JobError } from "./job-store";
import { maintenanceCommandHash, parseWebMaintenanceApply, parseWebMaintenanceReview } from "./maintenance-command-validation";
import { maintenanceReviewOutcome, readMaintenanceCommandNative } from "./maintenance-command-native";
import type { ProjectConfig } from "./types";
import type { WebCommandView, WebGovernanceHooks } from "./web-command-types";
import type { MaintenanceCommandAccepted, MaintenanceCommandResult, MaintenanceCommandOutcome, WebMaintenanceApply, WebMaintenanceReview } from "./maintenance-command-types";
export class WebMaintenanceCommands {
    constructor(readonly cfg: ProjectConfig, private readonly store: WebCommandStore, private readonly active: Map<string, Promise<void>>, private readonly authorize: (apply: boolean) => void, private readonly hooks: WebGovernanceHooks) { }
    /** 查询可用 D 权威回执补充提交事实，但不会补写命令终态或触发投影恢复。 */
    inspect(id: string): WebCommandView {
        const chain = this.store.read(id, projectIdentity(this.cfg));
        if (!chain?.accepted || chain.accepted.version !== 2)
            throw new JobError(409, "maintenance-command-kind-invalid");
        const a = chain.accepted, result = chain.result?.version === 2 ? chain.result : null, base = { version: 1 as const, requestId: id, commandHash: a.commandHash, commandType: a.commandType, output: null };
        const journalStatus = result?.status ?? (this.active.has(id) ? chain.running ? "running" : "accepted" : "outcome-unknown");
        try {
            const outcome = readMaintenanceCommandNative(this.cfg.output, a.projectId, a, result?.outcome);
            if (outcome)
                return { ...base, status: "completed", authority: "committed", maintenance: outcome, journalStatus, code: result?.status === "completed" ? "maintenance-completed" : "maintenance-native-committed-journal-incomplete" };
        }
        catch {
            return { ...base, status: "outcome-unknown", authority: "unverified", maintenance: null, journalStatus, code: "maintenance-native-unverified" };
        }
        return { ...base, status: journalStatus, authority: result?.status === "rejected" ? "not-committed" : "unverified", maintenance: null, journalStatus, code: result?.code ?? "maintenance-interrupted-no-replay" };
    }
    /**
     * 受理后执行一次原生整理动作；重复命令只查状态，显式恢复使用新 requestId 和旧 operationId。
     * @param type 固定审核或应用动作，不从 HTTP 任意映射函数。
     * @param raw 未信任 DTO，原生授权字段与 Web 请求 ID 严格分离。
     * @returns 命令日志与原生事实分别报告；失败或中断保留全部材料。
     */
    async run(type: MaintenanceCommandAccepted["commandType"], raw: unknown): Promise<WebCommandView> {
        const apply = type === "maintenance-apply", input = apply ? parseWebMaintenanceApply(raw) : parseWebMaintenanceReview(raw), commandHash = maintenanceCommandHash(type, input);
        const old = this.store.read(input.requestId, projectIdentity(this.cfg));
        if (old) {
            if (old.accepted?.commandHash !== commandHash)
                throw new JobError(409, "command-request-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize(apply);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const s = new QuerySnapshot(this.cfg);
        await s.initialize();
        if (!s.index || !s.projectId)
            throw new JobError(409, "maintenance-index-required");
        let kind: "knowledge" | "experience";
        if (apply) {
            kind = (input as WebMaintenanceApply).kind;
        }
        else {
            const proposal = parseMaintenanceProposal(s.json(`knowledge/maintenance/proposals/${input.id}.json`, 1000000), s.projectId);
            kind = proposal.revisions.at(-1)!.plan.kind;
        }
        s.read(kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", 8000000);
        // 已有原生回执允许来源过期时显式恢复展示；首次提交必须使用当前完整来源。
        const { requestId: _requestId, ...nativeInput } = input;
        const native = apply ? inspectMaintenanceCommit(this.cfg, nativeInput as WebMaintenanceApply) : null;
        if (!native)
            s.requireIndex();
        if (!native) {
            s.read(`knowledge/maintenance/proposals/${input.id}.json`, 1000000);
            s.read("knowledge/domain.json", 8000000);
            s.read("knowledge/experiences.json", 8000000);
            const events = parseEventLedger(s.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, s.projectId);
            for (const path of new Set(events.filter(row => row.artifact).map(row => row.artifact!.path)))
                s.read(path, 16000000);
        }
        await s.verify();
        const concurrent = this.store.read(input.requestId, s.projectId);
        if (concurrent) {
            if (concurrent.accepted?.commandHash !== commandHash)
                throw new JobError(409, "command-request-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize(apply);
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const target = apply ? { kind, id: input.id, revision: input.revision, planHash: input.planHash, approvalHash: (input as WebMaintenanceApply).approvalHash, operationId: (input as WebMaintenanceApply).operationId } :
            { kind, id: input.id, revision: input.revision, planHash: input.planHash, decision: (input as WebMaintenanceReview).decision };
        const accepted: MaintenanceCommandAccepted = { version: 2, kind: "web-command-accepted", projectId: s.projectId, requestId: input.requestId, commandType: type, commandHash, createdAt: new Date().toISOString(), target };
        if (!this.store.reserve(accepted))
            throw new JobError(409, "command-request-conflict");
        this.hooks.atStage?.("accepted", input.requestId);
        const pending = Promise.resolve().then(() => this.execute(accepted, input, s));
        this.active.set(input.requestId, pending);
        try {
            await pending;
        }
        finally {
            this.active.delete(input.requestId);
        }
        return this.inspect(input.requestId);
    }
    /** 单次执行生命周期；先写 running，再由原生服务持项目锁，最终日志不能替代其提交点。 */
    private async execute(a: MaintenanceCommandAccepted, input: WebMaintenanceApply | WebMaintenanceReview, s: QuerySnapshot): Promise<void> {
        const id = a.requestId, apply = a.commandType === "maintenance-apply", chain = this.store.read(id, a.projectId)!;
        this.store.append(id, "running.json", { version: 1, kind: "web-command-running", requestId: id, previousHash: chain.acceptedHash, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", id);
        const running = this.store.read(id, a.projectId)!;
        let attempted = false, outcome: MaintenanceCommandOutcome | null = null, status: MaintenanceCommandResult["status"] = "outcome-unknown";
        const check = () => { this.authorize(apply); if (projectIdentity(this.cfg) !== a.projectId)
            throw new Error("project-changed"); this.store.read(id, a.projectId); };
        const beforeCommit = async () => { check(); this.hooks.atStage?.("before-commit", id); await s.verify(); check(); attempted = true; };
        try {
            check();
            const { requestId: _requestId, ...native } = input;
            if (apply) {
                const result = await applyMemoryMaintenance(s.index!, this.cfg, native as WebMaintenanceApply, point => {
                    if (point === "before-replace")
                        check();
                    if (point === "after-replace")
                        this.hooks.atStage?.("after-commit", id);
                    if (point === "projection")
                        this.hooks.atStage?.("before-projection", id);
                }, { beforeCommit, beforeProjection: () => check() });
                outcome = readMaintenanceCommandNative(this.cfg.output, a.projectId, a);
                if (!outcome || outcome.type !== "maintenance-apply")
                    throw new Error("receipt-missing");
                outcome.projection = result.projection;
            }
            else {
                const view = await reviewMemoryMaintenance(s.requireIndex(), this.cfg, native as WebMaintenanceReview, { beforeCommit, committed: view => { outcome = maintenanceReviewOutcome(a, view.proposal); this.hooks.atStage?.("after-commit", id); } });
                outcome = maintenanceReviewOutcome(a, view.proposal);
            }
            status = "completed";
        }
        catch {
            // D 回执优先于命令终态；缺回执时只在从未开始原生提交的情况下声称 rejected。
            try {
                outcome = readMaintenanceCommandNative(this.cfg.output, a.projectId, a, outcome);
                if (outcome?.type === "maintenance-apply")
                    outcome.projection = "unknown";
            }
            catch {
                outcome = null;
            }
            status = outcome ? "completed" : attempted ? "outcome-unknown" : "rejected";
        }
        const result: MaintenanceCommandResult = { version: 2, kind: "web-command-result", requestId: id, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status, outcome,
            code: status === "completed" ? "maintenance-completed" : status === "rejected" ? "maintenance-not-committed" : "maintenance-outcome-unknown" };
        this.hooks.atStage?.("before-result", id);
        this.store.append(id, "result.json", result);
        this.hooks.atStage?.("result", id);
    }
}
