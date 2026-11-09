/**
 * 维护生成任务的纯输入边界。这里仅把unknown解码成固定命令，绝不读取配置或执行任务。
 * Java对照：判别联合相当于sealed Command子类型；action缩小类型后才能访问对应request/ID。
 * 新动作必须由服务显式白名单和独立网络许可授权，解析成功本身没有权限含义。
 */
import { JobError } from "./job-store";
import { parseCandidateRequest, candidateId, candidateSha } from "./candidate-validation";
import { parseGenerationRequest } from "./generation-validation";
import type { CandidateRequest } from "./candidate-types";
import type { GenerationRequest } from "./generation-types";

export const GENERATION_JOB_ACTIONS = ["candidate-plan", "generation-plan", "generation-run", "generation-materialize"] as const;
export type GenerationJobAction = typeof GENERATION_JOB_ACTIONS[number];
export type GenerationJobInput =
    | { action: "candidate-plan"; request: CandidateRequest }
    | { action: "generation-plan"; request: GenerationRequest }
    | { action: "generation-run"; runId: string; expectedHash: string }
    | { action: "generation-materialize"; runId: string; inputHash: string; operationId: string };

export function isGenerationJobAction(action: unknown): action is GenerationJobAction {
    return typeof action === "string" && (GENERATION_JOB_ACTIONS as readonly string[]).includes(action);
}

/** 输入按真实UTF-8字节限制；客户端只能传正文或固定原生ID，不能传路径、端点或控制回调。 */
export function parseGenerationJobInput(raw: unknown): GenerationJobInput {
    try {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("object");
        const value = raw as Record<string, unknown>;
        if (!isGenerationJobAction(value.action)) throw new Error("action");
        const allowed = value.action === "candidate-plan" || value.action === "generation-plan" ? ["action", "request"] :
            value.action === "generation-run" ? ["action", "runId", "expectedHash"] : ["action", "runId", "inputHash", "operationId"];
        if (Object.keys(value).length !== allowed.length || allowed.some(key => !Object.hasOwn(value, key))) throw new Error("fields");
        if (Buffer.byteLength(JSON.stringify(value)) > 1000000) throw new JobError(413, "generation-job-input-budget");
        if (value.action === "candidate-plan") return { action: value.action, request: structuredClone(parseCandidateRequest(value.request)) };
        if (value.action === "generation-plan") return { action: value.action, request: structuredClone(parseGenerationRequest(value.request)) };
        if (!candidateId(value.runId)) throw new Error("runId");
        if (value.action === "generation-run") {
            if (!candidateSha(value.expectedHash)) throw new Error("expectedHash");
            return { action: value.action, runId: value.runId, expectedHash: value.expectedHash };
        }
        if (!candidateSha(value.inputHash) || !candidateId(value.operationId)) throw new Error("materialize");
        return { action: value.action, runId: value.runId, inputHash: value.inputHash, operationId: value.operationId };
    } catch (error) {
        // 错误回显固定代码，避免把草稿正文、私有路径或伪造的凭证夹带回HTTP响应。
        throw error instanceof JobError ? error : new JobError(400, "generation-job-input-invalid");
    }
}
