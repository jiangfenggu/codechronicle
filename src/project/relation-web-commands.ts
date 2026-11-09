/** 关系 Web 命令共享治理槽，独立日志/格式；同 requestId 只查原生结果，新请求才显式恢复。 */
import { projectIdentity } from "./identity";
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { JobError } from "./job-store";
import { WEB_DEFAULTS } from "./web-config";
import { readRelationWebNative } from "./relation-web-native";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { previewEvolutionRelation, saveEvolutionRelation, reviewEvolutionRelation, convertEvolutionRelation, inspectEvolutionRelation, statusEvolutionRelation } from "./evolution-relation";
import { RelationWebStore } from "./relation-web-store";
import { parseRelationWebInput, relationWebHash } from "./relation-web-validation";
import type { RelationWebAction, RelationWebAccepted, RelationWebResult, RelationWebOutcome, RelationWebView } from "./relation-web-validation";
import type { ProjectConfig } from "./types";
import type { WebGovernanceHooks } from "./web-command-types";
import { relationIntentDirectory, relationConversionDirectory } from "./evolution-relation-store";
import { evolutionDirectory } from "./evolution-store";
export class WebRelationCommands {
    private store: RelationWebStore;
    constructor(readonly cfg: ProjectConfig, private active: Map<string, Promise<void>>, private stopped: () => boolean, private hooks: WebGovernanceHooks = {}) { this.store = new RelationWebStore(cfg.output, projectIdentity(cfg)); }
    private account() { let used = 0; return (n: number) => { if ((used += n) > (this.cfg.web?.maxReadBytes ?? WEB_DEFAULTS.maxReadBytes))
        throw new QueryError(413, "relation-web-read-budget"); }; }
    private authorize() { if (this.stopped())
        throw new JobError(503, "web-service-stopping"); if (!this.cfg.web?.allowReview || !this.cfg.memoryEvolution?.enabled || !this.cfg.memoryGovernance?.maintenance?.enabled)
        throw new JobError(403, "relation-action-disabled"); }
    /** 只读查询：原生事实与日志终态分别显示，受理后中断不会自动再次执行。 */
    async inspect(id: string): Promise<RelationWebView> {
        const account = this.account(), chain = this.store.read(id, account);
        if (!chain)
            throw new JobError(404, "relation-command-not-found");
        const a = chain.accepted, journalStatus = chain.result?.status ?? (this.active.has(`relation:${id}`) ? chain.running ? "running" : "accepted" : "outcome-unknown"), base = { version: 1 as const, requestId: id, action: a?.action ?? null, commandHash: a?.commandHash ?? null, journalStatus };
        if (!a)
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null };
        try {
            const native = readRelationWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account));
            if (digest(readRelationWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account))) !== digest(native) || digest(this.store.read(id, account)) !== digest(chain))
                throw new Error("关系查询变化");
            if (chain.result?.status === "completed" && !native)
                throw new Error("原生结果缺失");
            if (chain.result?.outcome && native && digest({ ...native, nativeState: chain.result.outcome.nativeState }) !== digest(chain.result.outcome))
                throw new Error("原生结果错绑");
            const committed = !!native && ["saved", "reviewed", "converted"].includes(native.nativeState);
            return { ...base, status: committed ? "completed" : native ? "outcome-unknown" : journalStatus, authority: committed ? "committed" : chain.result?.status === "rejected" && !native ? "not-committed" : "unverified", outcome: native };
        }
        catch (error) {
            if (error instanceof QueryError || error instanceof EvolutionGovernanceBudgetError)
                throw error;
            return { ...base, status: "outcome-unknown", authority: "unverified", outcome: null };
        }
    }
    async run(action: RelationWebAction, raw: unknown): Promise<RelationWebView> {
        const input = parseRelationWebInput(action, raw), commandHash = relationWebHash(action, input), account = this.account(), old = this.store.read(input.requestId, account);
        if (old) {
            if (old.accepted?.commandHash !== commandHash)
                throw new JobError(409, "relation-command-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize();
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        if ("selection" in input) {
            if ((await previewEvolutionRelation(this.cfg, input.selection, { accountRead: account })).previewHash !== input.expectedPreviewHash)
                throw new JobError(409, "relation-preview-changed");
        }
        else {
            const value = await inspectEvolutionRelation(this.cfg, input.intentId, { accountRead: account });
            if (!value.intent || value.intent.intentHash !== input.expectedHash)
                throw new JobError(409, "relation-intent-changed");
            if (action === "relation-review" && (value.status !== "current" || value.review))
                throw new JobError(409, "relation-intent-not-current");
            if ("reviewHash" in input && (!value.review || value.review.decision !== "accept" || value.review.reviewHash !== input.reviewHash))
                throw new JobError(409, "relation-review-required");
            if ("reviewHash" in input && value.conversion && value.conversion.operationId !== input.operationId)
                throw new JobError(409, "relation-original-operation-required");
        }
        this.authorize();
        if (this.active.size)
            throw new JobError(429, "command-capacity-active");
        const a: RelationWebAccepted = { version: 1, kind: "relation-web-accepted", projectId: projectIdentity(this.cfg), requestId: input.requestId, action, input, commandHash, createdAt: new Date().toISOString() };
        if (!this.store.reserve(a)) {
            if (this.store.read(input.requestId, account)?.accepted?.commandHash !== commandHash)
                throw new JobError(409, "relation-command-conflict");
            return this.inspect(input.requestId);
        }
        this.hooks.atStage?.("accepted", input.requestId);
        const key = `relation:${input.requestId}`, pending = Promise.resolve().then(() => this.execute(a, account));
        this.active.set(key, pending);
        try {
            await pending;
        }
        finally {
            this.active.delete(key);
        }
        return this.inspect(input.requestId);
    }
    private async execute(a: RelationWebAccepted, account: (n: number) => void) {
        const id = a.requestId, first = this.store.read(id, account)!;
        this.store.append(id, "running.json", { version: 1, kind: "relation-web-running", requestId: id, previousHash: first.acceptedHash!, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", id);
        const running = this.store.read(id, account)!;
        let attempted = false, status: RelationWebResult["status"] = "outcome-unknown";
        const beforeWrite = () => { this.hooks.atStage?.("before-commit", id); this.authorize(); if (projectIdentity(this.cfg) !== a.projectId)
            throw new Error("身份变化"); this.store.read(id, account); attempted = true; };
        try {
            this.authorize();
            const { requestId: _requestId, ...input } = a.input;
            if ("selection" in input)
                await saveEvolutionRelation(this.cfg, input.selection, input.expectedPreviewHash, { accountRead: account, beforeWrite });
            else if ("decision" in input)
                await reviewEvolutionRelation(this.cfg, input, { accountRead: account, beforeWrite });
            else
                await convertEvolutionRelation(this.cfg, input, { accountRead: account, beforeWrite, fault: point => { this.authorize(); if (point === "after-proposal")
                        this.hooks.atStage?.("after-commit", id); } });
            status = "completed";
        }
        catch {
            status = attempted ? "outcome-unknown" : "rejected";
        }
        let outcome: RelationWebOutcome | null = null;
        try {
            outcome = readRelationWebNative(this.cfg.output, a, new EvolutionGovernanceBudget(account));
            if (outcome && ["saved", "reviewed", "converted"].includes(outcome.nativeState))
                status = "completed";
            else if (outcome)
                status = "outcome-unknown";
        }
        catch {
            status = "outcome-unknown";
        }
        this.hooks.atStage?.("before-result", id);
        this.store.append(id, "result.json", { version: 1, kind: "relation-web-result", requestId: id, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status, outcome });
        this.hooks.atStage?.("result", id);
    }
}
/** 固定查询，全部重读计入外层预算；异步 verifier 在发送响应之前再次确认结果。 */
export async function queryRelationWeb(snapshot: QuerySnapshot, route: string, params: Record<string, string>) {
    const accountRead = (n: number) => snapshot.accountNativeReads(n);
    const read = async () => {
        if (route === "relation-preview") {
            const selection = { analysisId: params.analysisId!, suggestionId: params.suggestionId!, expectedHash: params.expectedHash!, ownerRef: params.ownerRef!, targetRef: params.targetRef!, action: params.action as "supersede" | "conflict" | "remove-relation", relation: params.relation as "supersedes" | "conflicts" };
            return { status: "current", preview: await previewEvolutionRelation(snapshot.cfg, selection, { accountRead }) };
        }
        if (route === "relation-intent")
            return inspectEvolutionRelation(snapshot.cfg, params.intentId!, { accountRead });
        return statusEvolutionRelation(snapshot.cfg, params.operationId!, { accountRead });
    };
    const result = await read();
    // 解析后对象摘要无法感知只改变空白的原文件；响应还须绑定所读文件的原始字节和目录集合。
    const bindIntent = (id: string) => { const dir = relationIntentDirectory(id); for (const name of snapshot.list(dir, 2))
        snapshot.read(`${dir}/${name}`, 1100000); snapshot.read(`${dir}/intent.json`, 1100000); snapshot.read(`${dir}/review.json`, 1000000); };
    if (route === "relation-intent")
        bindIntent(params.intentId!);
    if (route === "relation-operation") {
        const dir = relationConversionDirectory(params.operationId!);
        for (const name of snapshot.list(dir, 2))
            snapshot.read(`${dir}/${name}`, 1100000);
        snapshot.read(`${dir}/prepared.json`, 1100000);
        snapshot.read(`${dir}/result.json`, 16000);
        if ("prepared" in result && result.prepared) {
            bindIntent(result.prepared.intentId);
            snapshot.read(`knowledge/maintenance/proposals/${result.prepared.proposal.id}.json`, 1000000);
        }
    }
    if (route === "relation-intent")
        for (const id of snapshot.list("evolution/relation-conversions", 1000, "directory")) {
            const dir = relationConversionDirectory(id);
            for (const name of snapshot.list(dir, 2))
                snapshot.read(`${dir}/${name}`, 1100000);
        }
    const preview = "preview" in result ? result.preview : "intent" in result ? result.intent?.preview : undefined;
    if (preview) {
        const dir = evolutionDirectory(preview.selection.analysisId);
        for (const name of snapshot.list(dir, 7))
            snapshot.read(`${dir}/${name}`, 32000000);
    }
    for (const relative of ["knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json"])
        snapshot.read(relative, relative.endsWith("engineering-events.json") ? 32000000 : 8000000);
    snapshot.bind("relation-query-result", digest(result), async () => digest(await read()));
    return { data: { ...result } };
}
