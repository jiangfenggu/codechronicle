import type { CandidateWebAction, CandidateWebView } from "./candidate-web-types";
/** Web 治理命令 DTO：人审命令、原生结果绑定与追加收据分开，不允许客户端填写 actor/成功标签。 */
import type { MemoryReviewInput } from "./memory-review-types";
import type {MaintenanceCommandAccepted,MaintenanceCommandResult,MaintenanceCommandOutcome} from "./maintenance-command-types";
import type {CacheWebAction} from "./cache-web-types";
import type {EvolutionWebAction,EvolutionWebView} from "./evolution-web-types";
import type {RelationWebAction,RelationWebView} from "./relation-web-validation";
import type {TermWebAction,TermWebView} from "./term-web-validation";
export interface WebMemoryReview extends MemoryReviewInput {
    requestId: string;
    kind: "knowledge" | "experience";
    recordHash: string;
}
export interface WebMemoryCommandAccepted {
    version: 1;
    kind: "web-command-accepted";
    projectId: string;
    requestId: string;
    commandType: "memory-review";
    commandHash: string;
    createdAt: string;
    target: {
        kind: "knowledge" | "experience";
        id: string;
        revision: number;
        recordHash: string;
    };
}
export interface WebCommandRunning {
    version: 1;
    kind: "web-command-running";
    requestId: string;
    previousHash: string;
    startedAt: string;
}
export interface WebMemoryCommandResult {
    version: 1;
    kind: "web-command-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "completed" | "rejected" | "outcome-unknown";
    /** completed 还必须能匹配原生完整修订；不保存模型响应或任意异常字符串。 */
    output: {
        kind: "knowledge" | "experience";
        id: string;
        revision: number;
        recordHash: string;
        projection: "complete" | "pending";
    } | null;
    code: "review-completed" | "review-projection-pending" | "review-not-committed" | "review-outcome-unknown";
}
export type WebCommandAccepted=WebMemoryCommandAccepted|MaintenanceCommandAccepted;
export type WebCommandResult=WebMemoryCommandResult|MaintenanceCommandResult;
export interface WebCommandView {
    version: 1;
    requestId: string;
    commandHash: string | null;
    commandType: "memory-review" | "maintenance-review" | "maintenance-apply" | null;
    status: "accepted" | "running" | "completed" | "rejected" | "outcome-unknown";
    authority: "committed" | "not-committed" | "unverified";
    output: WebMemoryCommandResult["output"];
    /** v2 原生整理结果；journalStatus 单独解释命令日志，不能把回执观察说成日志已修复。 */
    maintenance?:MaintenanceCommandOutcome|null;
    journalStatus?:"accepted"|"running"|"completed"|"rejected"|"outcome-unknown";
    code: string;
}
export interface WebGovernanceHooks {
    /** 测试故障点不进入 HTTP 或配置；after-commit 表示原生保存已返回。 */
    atStage?: (stage: "accepted" | "running" | "before-commit" | "after-commit" | "before-projection" | "before-result" | "result", id: string) => void;
}
export interface WebGovernancePort {
    candidate(action: CandidateWebAction, raw: unknown, sessionCheck?: () => void): Promise<CandidateWebView>;
    inspectCandidate(requestId: string): CandidateWebView;
    term(action:TermWebAction,raw:unknown):Promise<TermWebView>;
    inspectTerm(requestId:string):TermWebView;
    relation(action:RelationWebAction,raw:unknown):Promise<RelationWebView>;
    inspectRelation(requestId:string):Promise<RelationWebView>;
    evolution(action:EvolutionWebAction,raw:unknown):Promise<EvolutionWebView>;
    inspectEvolution(requestId:string):EvolutionWebView;
    cache(action:CacheWebAction,raw:unknown):Promise<unknown>;
    inspectCache(requestId:string):unknown;
    review(raw: unknown): Promise<WebCommandView>;
    reviewMaintenance(raw:unknown):Promise<WebCommandView>;
    applyMaintenance(raw:unknown):Promise<WebCommandView>;
    inspect(requestId: string): WebCommandView;
    stop(): void;
    drain(): Promise<void>;
}
