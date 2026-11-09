/** 显式本地materialize：完整成功文本→严格model-draft。绝不联网或把模型结果标成human。 */
import { safeJoin, withProjectLock } from "./paths";
import * as fs from "node:fs";
import { candidateDigest, candidateId, candidateSha, parseCandidateBundle } from "./candidate-validation";
import { captureCandidate } from "./candidate-input";
import { verifyGenerationCurrent } from "./generation-input";
import { generationDirectory, generationJson, generationWrite, readGeneration, generationCandidateRequest, generationProvenance } from "./generation-store";
import { candidateDirectory, candidateWrite, readCandidateBundle, candidateCapacity, CANDIDATE_BUNDLES } from "./candidate-store";
import { projectIdentity } from "./identity";
import { taskSignal } from "../cancellation";
import { evolutionExact } from "./evolution-validation";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory } from "./evolution-governance-store";
import type { GenerationHooks } from "./generation-types";
import type { ProjectConfig } from "./types";
export async function materializeGeneration(cfg: ProjectConfig, id: string, inputHash: string, operationId: string, hooks: GenerationHooks = {}) {
    if (!candidateId(operationId) || !candidateSha(inputHash) || !cfg.memoryEvolution?.enabled) throw new Error("generation-materialize-command-invalid");
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    return withProjectLock(cfg.output, async () => {
        const run = readGeneration(cfg.output, id, budget), provenance = generationProvenance(run);
        if (run.input.projectId !== projectIdentity(cfg) || run.input.inputHash !== inputHash) throw new Error("generation-materialize-binding");
        const root = `${generationDirectory(id)}/materializations`, dir = `${root}/${operationId}`, command = { version: 1, runId: id, inputHash, operationId };
        const existing = generationJson(cfg.output, `${dir}/command.json`, budget, 16000);
        if (existing && candidateDigest(existing.value) !== candidateDigest(command)) throw new Error("generation-materialize-operation-conflict");
        const prior = listEvolutionGovernanceDirectory(cfg.output, root, budget, "directory", 20);
        if (!prior.includes(operationId) && prior.length >= 20) throw new Error("generation-materialize-capacity");
        const bundleFile = safeJoin(cfg.output, `${candidateDirectory(operationId)}/bundle.json`);
        if (fs.existsSync(bundleFile)) {
            const bundle = readCandidateBundle(cfg.output, operationId, budget).bundle, prepared = generationJson(cfg.output, `${dir}/prepared.json`, budget);
            if (!prepared || candidateDigest(prepared.value) !== candidateDigest(bundle)) throw new Error("generation-materialize-prepared-missing-or-changed");
            if (!existing || candidateDigest(bundle.generation) !== candidateDigest(provenance)) throw new Error("generation-materialize-existing-bundle-conflict");
            return finish(bundle.bundleHash);
        }
        if (!existing) { hooks.beforeWrite?.(); generationWrite(cfg.output, `${dir}/command.json`, command, 16000); }
        try {
            await verifyGenerationCurrent(cfg, run.input, hooks.accountRead);
            const request = generationCandidateRequest(run.input, run.output!), captured = await captureCandidate(cfg, request, operationId, run.input.createdAt, provenance, hooks.accountRead);
            if (captured.bundle.source.basisHash !== run.input.source.basisHash || candidateDigest(captured.bundle.evidence) !== candidateDigest(run.input.evidence)) throw new Error("generation-materialize-evidence-changed");
            candidateCapacity(cfg.output, CANDIDATE_BUNDLES, budget); await hooks.point?.("before-materialize"); await captured.verify(); await verifyGenerationCurrent(cfg, run.input, hooks.accountRead); taskSignal()?.throwIfAborted();
            const prepared = generationJson(cfg.output, `${dir}/prepared.json`, budget);
            if (prepared && candidateDigest(prepared.value) !== candidateDigest(captured.bundle)) throw new Error("generation-materialize-prepared-conflict");
            if (!prepared) { hooks.beforeWrite?.(); generationWrite(cfg.output, `${dir}/prepared.json`, captured.bundle); }
            hooks.beforeWrite?.();
            candidateWrite(cfg.output, `${candidateDirectory(operationId)}/bundle.json`, captured.bundle);
            await hooks.point?.("after-bundle"); return finish(captured.bundle.bundleHash);
        } catch (error) {
            if (!generationJson(cfg.output, `${dir}/failure.json`, budget, 16000)) generationWrite(cfg.output, `${dir}/failure.json`, { version: 1, runId: id, inputHash, operationId, reason: "local-materialize-incomplete-no-request-replay" }, 16000);
            throw error;
        }
        function finish(planHash: string) {
            const data = { version: 1, runId: id, inputHash, operationId, bundleId: operationId, planHash, origin: "model-draft" }, old = generationJson(cfg.output, `${dir}/result.json`, budget, 16000);
            if (old && candidateDigest(old.value) !== candidateDigest(data)) throw new Error("generation-materialize-result-conflict");
            if (!old) { hooks.beforeWrite?.(); generationWrite(cfg.output, `${dir}/result.json`, data, 16000); }
            return { status: "materialized", bundleId: operationId, planHash, origin: "model-draft", execution: "local-only-independent-review-required" };
        }
    });
}
/** 只读检查本地转换子链；允许中断、失败和成功后的历史failure并存，结果以真实bundle为准。 */
export function inspectMaterializations(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = `${generationDirectory(id)}/materializations`, run = readGeneration(root, id, budget);
    return listEvolutionGovernanceDirectory(root, dir, budget, "directory", 20).map(operationId => {
        if (!candidateId(operationId)) throw new Error("generation-materialize-id-invalid");
        const relative = `${dir}/${operationId}`, names = listEvolutionGovernanceDirectory(root, relative, budget, "file", 4);
        if (names.some(n => !["command.json", "prepared.json", "result.json", "failure.json"].includes(n))) throw new Error("generation-materialize-layout");
        const command = generationJson(root, `${relative}/command.json`, budget, 16000); if (!command || candidateDigest(command.value) !== candidateDigest({ version: 1, runId: id, inputHash: run.input.inputHash, operationId })) throw new Error("generation-materialize-command");
        const prepared = generationJson(root, `${relative}/prepared.json`, budget), result = generationJson(root, `${relative}/result.json`, budget, 16000), failed = generationJson(root, `${relative}/failure.json`, budget, 16000);
        if (prepared) {
            const bundle = parseCandidateBundle(prepared.value);
            if (bundle.bundleId !== operationId || bundle.projectId !== run.input.projectId || candidateDigest(bundle.generation) !== candidateDigest(generationProvenance(run)) || candidateDigest(bundle.request) !== candidateDigest(generationCandidateRequest(run.input, run.output!)) || bundle.source.basisHash !== run.input.source.basisHash || candidateDigest(bundle.evidence) !== candidateDigest(run.input.evidence)) throw new Error("generation-materialize-prepared-proof-invalid");
        }
        if (failed) { const f = evolutionExact(failed.value, "version,runId,inputHash,operationId,reason"); if (f.version !== 1 || f.runId !== id || f.inputHash !== run.input.inputHash || f.operationId !== operationId || f.reason !== "local-materialize-incomplete-no-request-replay") throw new Error("generation-materialize-failure-invalid"); }
        if (result) { const bundle = readCandidateBundle(root, operationId, budget).bundle; if (!prepared || candidateDigest(bundle) !== candidateDigest(prepared.value) || candidateDigest(result.value) !== candidateDigest({ version: 1, runId: id, inputHash: run.input.inputHash, operationId, bundleId: operationId, planHash: bundle.bundleHash, origin: "model-draft" })) throw new Error("generation-materialize-result-invalid"); }
        return { operationId, status: result ? "materialized" : failed ? "failed" : "incomplete" };
    });
}
