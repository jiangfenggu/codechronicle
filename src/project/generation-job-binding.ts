/**
 * 受理时就固定原生身份，避免“计划成功但Web结果丢失”后生成第二份计划。
 * 这里只定义/校验持久关联，不执行原生计划。回执保存摘要而不保存prompt、草稿或凭证。
 * Java对照：sealed NativeBinding；每个kind都有完整且有限的字段，不能用一个自由Map代替。
 */
import { randomUUID } from "node:crypto";
import { candidateDigest, candidateId, candidateSha } from "./candidate-validation";
import { JobError } from "./job-store";
import type { GenerationJobInput } from "./generation-job-input";

export type GenerationJobBinding =
    | { version: 1; kind: "candidate-plan"; bundleId: string; requestHash: string }
    | { version: 1; kind: "generation-plan"; runId: string; requestHash: string }
    | { version: 1; kind: "generation-run"; runId: string; inputHash: string }
    | { version: 1; kind: "generation-materialize"; runId: string; inputHash: string; operationId: string };

/** 只能在新受理时调用一次；查询/同requestId重发要读取已有binding，不能重新生成随机ID。 */
export function createGenerationJobBinding(input: GenerationJobInput): GenerationJobBinding {
    if (input.action === "candidate-plan") return { version: 1, kind: input.action, bundleId: randomUUID().replaceAll("-", ""), requestHash: candidateDigest(input.request) };
    if (input.action === "generation-plan") return { version: 1, kind: input.action, runId: randomUUID().replaceAll("-", ""), requestHash: candidateDigest(input.request) };
    if (input.action === "generation-run") return { version: 1, kind: input.action, runId: input.runId, inputHash: input.expectedHash };
    return { version: 1, kind: input.action, runId: input.runId, inputHash: input.inputHash, operationId: input.operationId };
}

/** 严格解码磁盘关联。类型断言没有验证能力；校验完成后才返回联合类型。 */
export function parseGenerationJobBinding(raw: unknown): GenerationJobBinding {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new JobError(409, "generation-job-binding-invalid");
    const v = raw as Record<string, unknown>;
    const fields = v.kind === "candidate-plan" ? ["version", "kind", "bundleId", "requestHash"] :
        v.kind === "generation-plan" ? ["version", "kind", "runId", "requestHash"] :
        v.kind === "generation-run" ? ["version", "kind", "runId", "inputHash"] :
        v.kind === "generation-materialize" ? ["version", "kind", "runId", "inputHash", "operationId"] : [];
    if (!fields.length || v.version !== 1 || Object.keys(v).length !== fields.length || fields.some(f => !Object.hasOwn(v, f)) ||
        !candidateId(v.kind === "candidate-plan" ? v.bundleId : v.runId) ||
        !candidateSha(v.kind === "candidate-plan" || v.kind === "generation-plan" ? v.requestHash : v.inputHash) ||
        v.kind === "generation-materialize" && !candidateId(v.operationId)) throw new JobError(409, "generation-job-binding-invalid");
    return structuredClone(v) as GenerationJobBinding;
}

/** 持久关联必须对应排队的原意图，不能因Web requestId相同就信任被替换的runId。 */
export function assertGenerationJobBinding(input: GenerationJobInput, raw: unknown): GenerationJobBinding {
    const b = parseGenerationJobBinding(raw);
    if (input.action === "candidate-plan" && b.kind === input.action && b.requestHash === candidateDigest(input.request)) return b;
    if (input.action === "generation-plan" && b.kind === input.action && b.requestHash === candidateDigest(input.request)) return b;
    if (input.action === "generation-run" && b.kind === input.action && b.runId === input.runId && b.inputHash === input.expectedHash) return b;
    if (input.action === "generation-materialize" && b.kind === input.action && b.runId === input.runId && b.inputHash === input.inputHash && b.operationId === input.operationId) return b;
    throw new JobError(409, "generation-job-binding-conflict");
}
