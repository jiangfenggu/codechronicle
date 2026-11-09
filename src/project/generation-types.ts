/** MEMORY-5b-3：模型请求的持久事实与候选来源，不与提交基线世代混用。 */
import type { CandidateSelection, CandidateEvidence } from "./candidate-types";
import type { EvolutionInput } from "./evolution-types";
import type { HttpAi } from "../ai/client";
export interface GenerationRequest {
    version: 1;
    selection: CandidateSelection;
    query: string;
    providerHash: string;
    budget: { maxRequests: 1; maxInputBytes: number; maxBodyBytes: number; maxTotalBodyBytes: number; maxResponseBytes: number; maxOutputTextBytes: number; maxTokens: number; timeoutMs: number; maxDrafts: number };
}
export interface GenerationInput {
    version: 1;
    kind: "maintenance-generation-input";
    runId: string;
    projectId: string;
    createdAt: string;
    request: GenerationRequest;
    protocolHash: string;
    source: EvolutionInput;
    triggerIntegrityHash: string;
    generationId: string | null;
    targetLedgerHash: string;
    evidence: CandidateEvidence;
    evidenceBytes: number;
    policies: { retrieval: string; review: string; scenario: string };
    model: { type: HttpAi["type"]; model: string; maxTokens: number; timeoutMs: number };
    prompt: string;
    inputHash: string;
}
/** model-draft来源必须由成功运行材料证明；客户端不能只填写origin=model就获得来源身份。 */
export interface GenerationProvenance {
    runId: string;
    inputHash: string;
    attemptHash: string;
    receiptHash: string;
    outputTextHash: string;
    resultHash: string;
}
export interface GenerationHooks {
    /** Web先持久化受理与runId绑定，随后把同一ID传给计划。CLI省略时仍随机生成。 */
    planId?: string;
    /** 内部累计读取预算；失败请求不会因抛错而返还额度。 */
    accountRead?: (bytes: number) => void;
    /** 写计划/执行意图/成功发布/候选前同步核对授权；已发生的HTTP回执仍须保存。 */
    beforeWrite?: () => void;
    /** 实际HTTP发送前最后一道同步许可，不接受浏览器传函数。 */
    beforeRequest?: () => void;
    point?: (phase: "before-plan" | "before-request" | "after-request" | "before-publish" | "before-materialize" | "after-bundle") => void | Promise<void>;
}
