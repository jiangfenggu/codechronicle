/**
 * 已受理维护任务到原生服务的窄适配层。没有buildProjectIndex、任意命令或模型回退。
 * 每条任务只做一个明确动作；计划、网络run、materialize和candidate人审不会自动串成写链。
 * Java对照：switch分发sealed Command，控制回调由HTTP应用层注入，原生服务仍负责领域资格。
 */
import { planCandidates } from "./candidate-service";
import { planGeneration, runGeneration } from "./generation-service";
import { materializeGeneration } from "./generation-materialize";
import { assertGenerationJobBinding } from "./generation-job-binding";
import { parseGenerationJobInput, type GenerationJobInput } from "./generation-job-input";
import type { GenerationHooks } from "./generation-types";
import type { ProjectConfig } from "./types";

export async function executeGenerationJob(cfg: ProjectConfig, raw: GenerationJobInput, binding: unknown, control: Pick<GenerationHooks, "accountRead" | "beforeWrite" | "beforeRequest">) {
    const input = parseGenerationJobInput(raw), native = assertGenerationJobBinding(input, binding);
    // 此处没有await，先检查当前许可；原生取证结束后和真正发送前仍会再次调用相同检查。
    control.beforeWrite?.();
    if (input.action === "candidate-plan" && native.kind === input.action) {
        return planCandidates(cfg, input.request, { planId: native.bundleId, accountRead: control.accountRead, beforeWrite: control.beforeWrite });
    }
    if (input.action === "generation-plan" && native.kind === input.action) {
        return planGeneration(cfg, input.request, { ...control, planId: native.runId });
    }
    if (input.action === "generation-run" && native.kind === input.action) {
        return runGeneration(cfg, native.runId, native.inputHash, control);
    }
    if (input.action === "generation-materialize" && native.kind === input.action) {
        return materializeGeneration(cfg, native.runId, native.inputHash, native.operationId, control);
    }
    // assertGenerationJobBinding已拒绝不匹配组合；显式兜底使未来扩展动作时不能静默返回undefined。
    throw new Error("generation-job-action-binding-invalid");
}
