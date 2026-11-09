/** 独立草稿/审核Repository：固定路径、独占阶段、原字节摘要。只读检查不补写。 */
import { readGeneration, generationProvenance, generationCandidateRequest } from "./generation-store";
import { candidateDigest } from "./candidate-validation";
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { writeEvolution } from "./evolution-store";
import { listEvolutionGovernanceDirectory, EvolutionGovernanceBudget } from "./evolution-governance-store";
import { candidateId, parseCandidateBundle, parseCandidateReview } from "./candidate-validation";
export const CANDIDATE_BUNDLES = "evolution/candidate-bundles";
export const CANDIDATE_IMPORTS = "evolution/candidate-imports";
export function candidateDirectory(id: string) { if (!candidateId(id)) throw new Error("candidate-bundle-id-invalid"); return `${CANDIDATE_BUNDLES}/${id}`; }
export function candidateOperationDirectory(id: string) { if (!candidateId(id)) throw new Error("candidate-operation-id-invalid"); return `${CANDIDATE_IMPORTS}/${id}`; }
export function candidateJson(root: string, relative: string, budget = new EvolutionGovernanceBudget(), max = 32000000) {
    let stat;
    try { stat = fs.lstatSync(safeJoin(root, relative)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error("candidate-file-invalid");
    budget.charge(stat.size); const file = readCacheFile(root, relative, max);
    return { ...file, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as unknown };
}
export function candidateWrite(root: string, relative: string, value: unknown, max = 32000000) {
    const parent = relative.slice(0, relative.lastIndexOf("/")); fs.mkdirSync(safeJoin(root, parent), { recursive: true });
    return writeEvolution(root, relative, value, max).sha256;
}
export function readCandidateBundle(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = candidateDirectory(id), names = listEvolutionGovernanceDirectory(root, dir, budget, "file", 2);
    if (!names.includes("bundle.json") || names.some(n => !["bundle.json", "review.json"].includes(n))) throw new Error("candidate-bundle-layout-invalid");
    const file = candidateJson(root, `${dir}/bundle.json`, budget)!;
    const bundle = parseCandidateBundle(file.value);
    if (bundle.bundleId !== id) throw new Error("candidate-bundle-path-mismatch");
    if (bundle.generation) {
        const run = readGeneration(root, bundle.generation.runId, budget);
        if (candidateDigest(generationProvenance(run)) !== candidateDigest(bundle.generation) || candidateDigest(generationCandidateRequest(run.input, run.output!)) !== candidateDigest(bundle.request) || run.input.projectId !== bundle.projectId || candidateDigest(run.input.evidence) !== candidateDigest(bundle.evidence) || run.input.source.basisHash !== bundle.source.basisHash) throw new Error("candidate-model-source-unproven");
    }
    const reviewFile = candidateJson(root, `${dir}/review.json`, budget, 16000), review = reviewFile ? parseCandidateReview(reviewFile.value) : null;
    if (review && (review.projectId !== bundle.projectId || review.bundleId !== id || review.bundleHash !== bundle.bundleHash)) throw new Error("candidate-review-bundle-mismatch");
    return { bundle, bundleFileHash: file.hash, review, reviewFileHash: reviewFile?.hash ?? null };
}
export function candidateCapacity(root: string, relative: string, budget = new EvolutionGovernanceBudget()) {
    if (listEvolutionGovernanceDirectory(root, relative, budget, "directory", 1000).length >= 1000) throw new Error("candidate-history-capacity");
}
