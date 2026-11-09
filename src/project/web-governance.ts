import { WebCandidateCommands } from "./candidate-web-commands";
import { ProjectActivity } from "./project-activity";
import type { CandidateWebAction } from "./candidate-web-types";
/**
 * 精确人审应用编排：受理/运行先落盘，原生领域函数持锁核验，结果查询从不重新审核。
 * 不进入任务队列，不调用模型，不借本地会话宣称团队审核人；commandHash 绑定明确的人审意图。
 */
import { hash } from "./paths";
import { projectIdentity } from "./identity";
import { QuerySnapshot } from "./query-snapshot";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { reviewKnowledgeExact } from "./domain";
import { reviewExperienceExact } from "./experience";
import { JobError } from "./job-store";
import { WebCommandStore } from "./web-command-store";
import { parseWebMemoryReview, webCommandHash } from "./web-command-validation";
import type { ProjectConfig } from "./types";
import type { WebMemoryReview, WebCommandAccepted, WebCommandResult, WebCommandView, WebGovernanceHooks, WebGovernancePort } from "./web-command-types";
import { readCacheFile } from "./cache-storage";
import { parseEventLedger } from "./events";
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import {WebMaintenanceCommands} from "./web-maintenance-commands";
import {WebCacheCommands} from "./web-cache-commands";
import {WebEvolutionCommands} from "./evolution-web-commands";
import {WebRelationCommands} from "./relation-web-commands";
import {WebTermCommands} from "./term-web-commands";
import type {TermWebAction} from "./term-web-validation";
import type {RelationWebAction} from "./relation-web-validation";
import type {EvolutionWebAction} from "./evolution-web-types";
import type {CacheWebAction} from "./cache-web-types";
import type {WebMemoryCommandAccepted,WebMemoryCommandResult} from "./web-command-types";
export class WebGovernance implements WebGovernancePort {
    private readonly store: WebCommandStore;
    private readonly active: ProjectActivity;
    private stopping = false;
    private readonly maintenance:WebMaintenanceCommands;
    private readonly caches:WebCacheCommands;
    private readonly evolutions:WebEvolutionCommands;
    private readonly relations:WebRelationCommands;
    private readonly terms:WebTermCommands;
    private readonly candidates: WebCandidateCommands;
    constructor(readonly cfg: ProjectConfig, private readonly hooks: WebGovernanceHooks = {}, activity = new ProjectActivity()) { this.active = activity; this.store = new WebCommandStore(cfg);this.caches=new WebCacheCommands(cfg,this.active,()=>this.stopping);
      this.candidates=new WebCandidateCommands(cfg,this.active,()=>this.stopping,hooks);
      this.evolutions=new WebEvolutionCommands(cfg,this.active,()=>this.stopping,hooks);
      this.relations=new WebRelationCommands(cfg,this.active,()=>this.stopping,hooks);
      this.terms=new WebTermCommands(cfg,this.active,()=>this.stopping,hooks);
      this.maintenance=new WebMaintenanceCommands(cfg,this.store,this.active,apply=>{
        if(this.stopping)throw new JobError(503,"web-service-stopping");if(apply?!cfg.web?.allowApply:!cfg.web?.allowReview)throw new JobError(403,apply?"web-apply-disabled":"web-review-disabled");
      },hooks);
    }
    candidate(action: CandidateWebAction, raw: unknown, sessionCheck?: () => void) { return this.candidates.run(action, raw, sessionCheck); }
    inspectCandidate(id: string) { return this.candidates.inspect(id); }
    reviewMaintenance(raw:unknown):Promise<WebCommandView>{return this.maintenance.run("maintenance-review",raw);}
    evolution(action:EvolutionWebAction,raw:unknown){return this.evolutions.run(action,raw);}
    inspectEvolution(requestId:string){return this.evolutions.inspect(requestId);}
    relation(action:RelationWebAction,raw:unknown){return this.relations.run(action,raw);}
    inspectRelation(requestId:string){return this.relations.inspect(requestId);}
    term(action:TermWebAction,raw:unknown){return this.terms.run(action,raw);}
    inspectTerm(requestId:string){return this.terms.inspect(requestId);}
    cache(action:CacheWebAction,raw:unknown){return this.caches.run(action,raw);}
    inspectCache(requestId:string){return this.caches.inspect(requestId);}
    applyMaintenance(raw:unknown):Promise<WebCommandView>{return this.maintenance.run("maintenance-apply",raw);}
    private authorize(): void { if (this.stopping)
        throw new JobError(503, "web-service-stopping"); if (!this.cfg.web?.allowReview)
        throw new JobError(403, "web-review-disabled"); }
    /** 当前原生修订集合只读校验，completed 需要精确匹配它；读取失败保持未知，不从日志猜成功。 */
    private nativeRecord(target: WebMemoryCommandAccepted["target"], revision: number): unknown | null {
        const relative = target.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
        if (fs.lstatSync(safeJoin(this.cfg.output, relative)).nlink !== 1)
            throw new Error("command-ledger-alias");
        const raw = JSON.parse(readCacheFile(this.cfg.output, relative, 8000000).bytes.toString("utf8"));
        const ledger = target.kind === "knowledge" ? parseKnowledgeLedger(raw, projectIdentity(this.cfg)) : parseExperienceLedger(raw, projectIdentity(this.cfg));
        return ledger.revisions.find(row => row.id === target.id && row.revision === revision) ?? null;
    }
    /**
     * 读取命令链并核对原生输出，既不持写锁也不恢复投影。
     * @param id 已验证格式的固定命令目录 UUID。
     * @returns 当前命令观测；缺终态、结果变化或无法读取时不能宣称已提交。
     */
    inspect(id: string): WebCommandView {
        const stored = this.store.read(id, projectIdentity(this.cfg));
        if (!stored)
            throw new JobError(404, "command-not-found");
        if(stored.accepted?.version===2)return this.maintenance.inspect(id);
        const accepted = stored.accepted, finished = stored.result;
        if(finished&&finished.version!==1)throw new JobError(409,"command-result-version");
        const base = { version: 1 as const, requestId: id, commandHash: accepted?.commandHash ?? null, commandType: accepted?.commandType ?? null };
        if (!accepted)
            return { ...base, status: "outcome-unknown", authority: "unverified", output: null, code: "command-incomplete" };
        if (!finished)
            return { ...base, status: this.active.has(id) ? stored.running ? "running" : "accepted" : "outcome-unknown", authority: "unverified", output: null, code: this.active.has(id) ? "command-in-progress" : "command-interrupted-no-replay" };
        if (finished.status === "completed") {
            try {
                const record = this.nativeRecord(accepted.target, finished.output!.revision);
                if (!record || hash(JSON.stringify(record)) !== finished.output!.recordHash)
                    throw new Error();
            }
            catch {
                return { ...base, status: "outcome-unknown", authority: "unverified", output: null, code: "command-native-result-unverified" };
            }
            return { ...base, status: "completed", authority: "committed", output: finished.output, code: finished.code };
        }
        return { ...base, status: finished.status, authority: finished.status === "rejected" ? "not-committed" : "unverified", output: null, code: finished.code };
    }
    /**
     * 同 ID 返回历史观测；新 ID 独占目录。同步/异步故障都不删除受理记录或自动再次执行。
     * @param raw 操作者明确的完整审核 DTO，不包含执行函数、actor 或资格标签。
     * @returns 命令状态与权威提交核验；HTTP 成功并不保证审核被接受。
     * @throws 开关、容量、来源或日志异常时保留材料供查询，不自动重放。
     */
    async review(raw: unknown): Promise<WebCommandView> {
        const input = parseWebMemoryReview(raw), commandHash = webCommandHash(input), existing = this.store.read(input.requestId, projectIdentity(this.cfg));
        if (existing) {
            if (existing.accepted && existing.accepted.commandHash !== commandHash)
                throw new JobError(409, "command-request-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize();
        if (this.active.size >= 1)
            throw new JobError(429, "command-capacity-active");
        // 受理前只读复核已有身份/索引，不会为了审核创建身份、索引或自动迁移账本。
        const snapshot = new QuerySnapshot(this.cfg);
        await snapshot.initialize();
        snapshot.requireIndex();
        // 账本/事件/产物进入同一有界只读绑定，防止审核入口跟随链接或提交前依据已被替换。
        snapshot.read(input.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", 8000000);
        if (input.kind === "experience") {
            const events = parseEventLedger(snapshot.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, snapshot.projectId!);
            for (const relative of new Set(events.filter(event => event.artifact).map(event => event.artifact!.path)))
                snapshot.read(relative, 16000000);
        }
        await snapshot.verify();
        const concurrent = this.store.read(input.requestId, projectIdentity(this.cfg));
        if (concurrent) {
            if (concurrent.accepted && concurrent.accepted.commandHash !== commandHash)
                throw new JobError(409, "command-request-conflict");
            return this.inspect(input.requestId);
        }
        this.authorize();
        if (this.active.size >= 1)
            throw new JobError(429, "command-capacity-active");
        const accepted: WebCommandAccepted = { version: 1, kind: "web-command-accepted", projectId: snapshot.projectId!, requestId: input.requestId, commandType: "memory-review", commandHash, createdAt: new Date().toISOString(), target: { kind: input.kind, id: input.id, revision: input.revision, recordHash: input.recordHash } };
        if (!this.store.reserve(accepted)) {
            const stored = this.store.read(input.requestId, accepted.projectId);
            if (stored?.accepted?.commandHash !== commandHash)
                throw new JobError(409, "command-request-conflict");
            return this.inspect(input.requestId);
        }
        this.hooks.atStage?.("accepted", input.requestId);
        const run = Promise.resolve().then(() => this.execute(input, accepted, snapshot));
        this.active.set(input.requestId, run);
        try {
            await run;
        }
        finally {
            this.active.delete(input.requestId);
        }
        return this.inspect(input.requestId);
    }
    private async execute(input: WebMemoryReview, accepted: WebMemoryCommandAccepted, snapshot: QuerySnapshot): Promise<void> {
        const saved = this.store.read(input.requestId, accepted.projectId)!;
        this.store.append(input.requestId, "running.json", { version: 1, kind: "web-command-running", requestId: input.requestId, previousHash: saved.acceptedHash, startedAt: new Date().toISOString() });
        this.hooks.atStage?.("running", input.requestId);
        const running = this.store.read(input.requestId, accepted.projectId)!;
        let attempted = false, committed: unknown, projection: "complete" | "pending" = "pending", status: WebMemoryCommandResult["status"] = "outcome-unknown";
        try {
            this.authorize();
            if (projectIdentity(this.cfg) !== accepted.projectId)
                throw new Error("identity-changed");
            const control = { recordHash: input.recordHash, beforeCommit: async () => {
                    this.authorize();
                    if (projectIdentity(this.cfg) !== accepted.projectId)
                        throw new Error("identity-changed");
                    this.hooks.atStage?.("before-commit", input.requestId);
                    await snapshot.verify();
                    this.authorize();
                    this.store.read(input.requestId, accepted.projectId);
                    attempted = true;
                },
                committed: (row: unknown) => { committed = row; this.hooks.atStage?.("after-commit", input.requestId); }, beforeProjection: () => this.hooks.atStage?.("before-projection", input.requestId) };
            const review = { id: input.id, revision: input.revision, decision: input.decision, note: input.note, ...(input.draft === undefined ? {} : { draft: input.draft }) };
            if (input.kind === "knowledge")
                await reviewKnowledgeExact(snapshot.requireIndex(), this.cfg, review, control);
            else
                await reviewExperienceExact(snapshot.requireIndex(), this.cfg, review, control);
            projection = "complete";
            status = "completed";
        }
        catch {
            if (committed) {
                try {
                    const actual = this.nativeRecord(accepted.target, input.revision + 1);
                    status = actual && hash(JSON.stringify(actual)) === hash(JSON.stringify(committed)) ? "completed" : "outcome-unknown";
                }
                catch {
                    status = "outcome-unknown";
                }
            }
            else
                status = attempted ? "outcome-unknown" : "rejected";
        }
        const result: WebCommandResult = { version: 1, kind: "web-command-result", requestId: input.requestId, previousHash: running.runningHash!, finishedAt: new Date().toISOString(), status,
            output: status === "completed" ? { kind: input.kind, id: input.id, revision: input.revision + 1, recordHash: hash(JSON.stringify(committed)), projection } : null,
            code: status === "completed" ? projection === "complete" ? "review-completed" : "review-projection-pending" : status === "rejected" ? "review-not-committed" : "review-outcome-unknown" };
        this.hooks.atStage?.("before-result", input.requestId);
        this.store.append(input.requestId, "result.json", result);
        this.hooks.atStage?.("result", input.requestId);
    }
    stop(): void { this.stopping = true; }
    /** 服务关闭要等治理完成或留下可核对未知；不能中途释放服务锁让第二实例并发写入。 */
    async drain(): Promise<void> { await Promise.allSettled([...this.active.values()]); }
}
