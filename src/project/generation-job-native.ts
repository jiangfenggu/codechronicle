/**
 * 生成任务的原生事实查询。Web任务完成标签不能替代input/start/attempt/receipt/bundle证明。
 * 只读且有界：无索引重建、无回执补写、无HTTP或模型调用。读取失败交给外层标unknown。
 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { candidateDigest } from "./candidate-validation";
import { readCandidateBundle, candidateDirectory } from "./candidate-store";
import { readGeneration, generationDirectory, generationJson } from "./generation-store";
import { inspectMaterializations } from "./generation-materialize";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { parseGenerationJobBinding, type GenerationJobBinding } from "./generation-job-binding";

export interface GenerationJobNativeView {
    kind: GenerationJobBinding["kind"];
    id: string;
    /** performed是原生动作已发生；complete是该动作完整成功，两者不能混为一谈。 */
    performed: boolean;
    complete: boolean;
    nativeState: string;
    inputHash: string | null;
    bundleHash: string | null;
    requestCount: number;
    missingReceipt: boolean;
    materializationResultRecorded: boolean;
}

export function readGenerationJobNative(root: string, projectId: string, raw: unknown, budget = new EvolutionGovernanceBudget()): GenerationJobNativeView {
    const b = parseGenerationJobBinding(raw), id = b.kind === "candidate-plan" ? b.bundleId : b.runId;
    const empty: GenerationJobNativeView = { kind: b.kind, id, performed: false, complete: false, nativeState: "not-started", inputHash: null, bundleHash: null, requestCount: 0, missingReceipt: false, materializationResultRecorded: false };
    if (b.kind === "candidate-plan") {
        if (!fs.existsSync(safeJoin(root, candidateDirectory(b.bundleId)))) return empty;
        const { bundle } = readCandidateBundle(root, b.bundleId, budget);
        if (bundle.projectId !== projectId || bundle.origin !== "human-draft" || candidateDigest(bundle.request) !== b.requestHash) throw new Error("generation-job-native-candidate-conflict");
        return { ...empty, performed: true, complete: true, nativeState: "planned", bundleHash: bundle.bundleHash };
    }
    if (!fs.existsSync(safeJoin(root, generationDirectory(b.runId)))) {
        if (b.kind !== "generation-plan") throw new Error("generation-job-native-run-missing");
        return empty;
    }
    const run = readGeneration(root, b.runId, budget);
    if (run.input.projectId !== projectId || (b.kind === "generation-plan" ? candidateDigest(run.input.request) !== b.requestHash : run.input.inputHash !== b.inputHash)) throw new Error("generation-job-native-run-conflict");
    const base = { ...empty, inputHash: run.input.inputHash, requestCount: run.requestCount, missingReceipt: run.missingReceipt };
    if (b.kind === "generation-plan") return { ...base, performed: true, complete: true, nativeState: "planned" };
    if (b.kind === "generation-run") return { ...base, performed: !!run.hashes.run, complete: run.status === "complete", nativeState: run.status };

    // materialize独立于网络run：完整生成文本不表示已经写了候选；不能用“run完成”冒充转换完成。
    const operation = inspectMaterializations(root, b.runId, budget).find(row => row.operationId === b.operationId);
    const bundlePath = candidateDirectory(b.operationId);
    if (!fs.existsSync(safeJoin(root, bundlePath))) return { ...base, performed: !!operation, nativeState: operation?.status ?? "not-started" };
    if (!operation) throw new Error("generation-job-materialize-command-missing");
    const prepared = generationJson(root, `${generationDirectory(b.runId)}/materializations/${b.operationId}/prepared.json`, budget);
    const { bundle } = readCandidateBundle(root, b.operationId, budget);
    if (!prepared || bundle.projectId !== projectId || bundle.origin !== "model-draft" || candidateDigest(prepared.value) !== candidateDigest(bundle)) throw new Error("generation-job-materialize-bundle-conflict");
    return { ...base, performed: true, complete: true, bundleHash: bundle.bundleHash, materializationResultRecorded: operation.status === "materialized",
        nativeState: operation.status === "materialized" ? "materialized" : "bundle-saved-result-missing" };
}
