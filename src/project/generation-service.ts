/** 受控生成应用服务：明确plan/run，独占运行，前后原生复核，失败与未完成材料原样保留。 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { HttpAi } from "../ai/client";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { createModel } from "../ai/client";
import { modelAttempt } from "../ai/model-execution";
import { taskSignal } from "../cancellation";
import { atomicWrite, safeJoin, withProjectLock } from "./paths";
import { captureGeneration, verifyGenerationCurrent } from "./generation-input";
import { parseGenerationRequest, generationModel } from "./generation-validation";
import { generationCapacity, generationDirectory, generationJson, generationWrite, readGeneration, writeGenerationStage } from "./generation-store";
import { candidateDigest, candidateSha, candidateId } from "./candidate-validation";
import { COMPATIBILITY_FILE, parseStorageCompatibilityMarker } from "./storage-compatibility";
import { projectIdentity } from "./identity";
import type { GenerationHooks } from "./generation-types";
import type { ProjectConfig } from "./types";
/** 写新格式前登记兼容需求；旧程序拒绝未知format，不会误写model-draft。 */
function registerGenerationFormats(cfg: ProjectConfig, hooks: GenerationHooks, budget: EvolutionGovernanceBudget) {
    const previous = generationJson(cfg.output, COMPATIBILITY_FILE, budget, 16000), marker = previous ? parseStorageCompatibilityMarker(previous.value) : null;
    const next = parseStorageCompatibilityMarker({ version: 1, kind: "project-storage-compatibility", projectId: projectIdentity(cfg), schemaEpoch: Math.max(3, marker?.schemaEpoch ?? 1), minReaderEpoch: Math.max(3, marker?.minReaderEpoch ?? 1), minWriterEpoch: Math.max(3, marker?.minWriterEpoch ?? 1), formats: { ...(marker?.formats ?? {}), "maintenance-generation": 1, "candidate-bundle": 2 } });
    if (candidateDigest(marker) !== candidateDigest(next)) { hooks.beforeWrite?.(); atomicWrite(safeJoin(cfg.output, COMPATIBILITY_FILE), JSON.stringify(next, null, 2) + "\n"); }
}
export async function planGeneration(cfg: ProjectConfig, raw: unknown, hooks: GenerationHooks = {}) {
    const request = parseGenerationRequest(raw); generationModel(cfg);
    if (hooks.planId !== undefined && !candidateId(hooks.planId)) throw new Error("generation-plan-id-invalid");
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    return withProjectLock(cfg.output, async () => {
        const id = hooks.planId ?? randomUUID().replaceAll("-", ""), createdAt = new Date().toISOString();
        // 稳定ID已经存在时仅核对原始计划，不补start/执行网络/覆盖旧材料。
        // 缺阶段仍由原生reader报未知或损坏，不能把“没有Web结果”当成新计划许可。
        if (fs.existsSync(safeJoin(cfg.output, generationDirectory(id)))) {
            const saved = readGeneration(cfg.output, id, budget);
            if (saved.input.projectId !== projectIdentity(cfg) || candidateDigest(saved.input.request) !== candidateDigest(request)) throw new Error("generation-plan-id-conflict");
            return { status: saved.status, runId: id, inputHash: saved.input.inputHash, promptBytes: Buffer.byteLength(saved.input.prompt), bodyBytes: modelAttempt({ ...saved.input.model, baseUrl: "http://127.0.0.1", maxRetries: 0 } as HttpAi, saved.input.prompt).bodyBytes, execution: "existing-plan-read-only-no-network" };
        }
        generationCapacity(cfg.output, budget);
        // 先核对可执行输入，避免坏请求仅凭plan就登记格式。登记之后重新封存，绑定自己的标记。
        const initial = await captureGeneration(cfg, request, id, createdAt, hooks.accountRead); await initial.captured.verify();
        registerGenerationFormats(cfg, hooks, budget);
        const capture = await captureGeneration(cfg, request, id, createdAt, hooks.accountRead); await hooks.point?.("before-plan"); await capture.captured.verify(); taskSignal()?.throwIfAborted();
        hooks.beforeWrite?.();
        const dir = generationDirectory(id), inputFileHash = generationWrite(cfg.output, `${dir}/input.json`, capture.input);
        hooks.beforeWrite?.();
        writeGenerationStage(cfg.output, capture.input, "start", inputFileHash, { executor: "maintenance-generation-v1" });
        return { status: "planned", runId: id, inputHash: capture.input.inputHash, promptBytes: Buffer.byteLength(capture.input.prompt), bodyBytes: modelAttempt(capture.model, capture.input.prompt).bodyBytes, execution: "no-network-no-credential-read" };
    });
}
/** 同run不重放；收到HTTP成功但后续来源失效仍失败，已保存输出不能绕过materialize资格。 */
export async function runGeneration(cfg: ProjectConfig, id: string, expectedHash: string, hooks: GenerationHooks = {}) {
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    generationModel(cfg); if (!candidateSha(expectedHash)) throw new Error("generation-expected-hash-required");
    return withProjectLock(cfg.output, async () => {
        const saved = readGeneration(cfg.output, id, budget), input = saved.input;
        if (input.projectId !== projectIdentity(cfg) || input.inputHash !== expectedHash) throw new Error("generation-run-binding");
        if (saved.status !== "planned" || saved.hashes.run || saved.hashes.failure) throw new Error("generation-run-already-started-no-replay");
        const current = await verifyGenerationCurrent(cfg, input, hooks.accountRead); taskSignal()?.throwIfAborted();
        hooks.beforeWrite?.();
        let previous = writeGenerationStage(cfg.output, input, "run", saved.hashes.start!, { executor: "maintenance-generation-v1" }), attempts = 0;
        try {
            const output = await createModel(current.model, undefined, {
                maxResponseBytes: input.request.budget.maxResponseBytes, maxOutputTextBytes: input.request.budget.maxOutputTextBytes,
                beforeRequest: async actual => {
                    await hooks.point?.("before-request"); await verifyGenerationCurrent(cfg, input, hooks.accountRead); taskSignal()?.throwIfAborted();
                    const expected = modelAttempt(current.model, input.prompt), b = input.request.budget;
                    if (candidateDigest(actual) !== candidateDigest(expected) || attempts >= b.maxRequests || actual.inputBytes > b.maxInputBytes || actual.bodyBytes > b.maxBodyBytes || actual.bodyBytes > b.maxTotalBodyBytes) throw new Error("generation-request-budget-or-content-changed");
                    // 发送授权紧邻attempt：前面的await已完成，不能仅信任排队时的许可。
                    hooks.beforeRequest?.(); hooks.beforeWrite?.(); taskSignal()?.throwIfAborted();
                    const { body, ...receipt } = actual; void body;
                    previous = writeGenerationStage(cfg.output, input, "request-attempt", previous, receipt); attempts++;
                },
                // 回执记录已发生的事实；会话退出后也不能抹去发送/用量证据。
                onReceipt: receipt => { previous = writeGenerationStage(cfg.output, input, "request-receipt", previous, receipt); },
            })(input.prompt);
            previous = writeGenerationStage(cfg.output, input, "output-text", previous, { text: output });
            await hooks.point?.("after-request"); await verifyGenerationCurrent(cfg, input, hooks.accountRead); await hooks.point?.("before-publish"); await verifyGenerationCurrent(cfg, input, hooks.accountRead); taskSignal()?.throwIfAborted();
            hooks.beforeWrite?.();
            writeGenerationStage(cfg.output, input, "result", previous, { status: "complete", execution: "model-text-only-not-candidate" });
        } catch (error) {
            writeGenerationStage(cfg.output, input, "failure", previous, { status: taskSignal()?.aborted ? "interrupted" : "failed", reason: "generation-not-published" });
            throw error;
        }
        const result = readGeneration(cfg.output, id, budget);
        return { status: result.status, runId: id, inputHash: input.inputHash, requestCount: result.requestCount, receipt: result.receipt, costs: result.costs, execution: "model-text-only-explicit-materialize-required" };
    });
}
/** 保存资料检查不读取凭证、不联网、不补日志；当前性和历史完成分别报告。 */
export async function inspectGeneration(cfg: ProjectConfig, id: string) {
    const run = readGeneration(cfg.output, id); if (run.input.projectId !== projectIdentity(cfg)) throw new Error("generation-project-mismatch");
    let freshness = "stale"; try { await verifyGenerationCurrent(cfg, run.input); freshness = "current"; } catch { /* 旧材料仍保留。 */ }
    const materializations = (await import("./generation-materialize")).inspectMaterializations(cfg.output, id);
    return { ...run, freshness, materializations, execution: "read-only-no-replay" };
}
