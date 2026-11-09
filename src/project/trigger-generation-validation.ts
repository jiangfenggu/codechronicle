/** 只校验世代数据；不把“接受新基线”误解为接受知识或完成旧pending。 */
import { hash } from "./paths";
import { evolutionExact } from "./evolution-validation";
import type { TriggerGeneration, TriggerGenerationPreview } from "./trigger-generation-types";
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const commit = (v: unknown): v is string => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
export const GENERATION_ROOT = "evolution/commit-triggers/generations";
export function generationPreviewHash(value: Omit<TriggerGenerationPreview, "expectedHash">): string { return hash(JSON.stringify(value)); }
export function generationIdentity(preview: TriggerGenerationPreview, operationId: string, reason: string): string { return hash(JSON.stringify(["trigger-generation-v1", preview.expectedHash, operationId, reason])); }
export function parseGenerationPreview(raw: unknown): TriggerGenerationPreview {
    const p = evolutionExact(raw, "version,kind,projectId,repository,targetRef,previousGenerationHash,previousStateHash,previousCommit,pending,baseline,gap,expectedHash");
    const baseline = evolutionExact(p.baseline, "projectId,repository,targetRef,repositoryHash,commitSHA,indexHash,policyHash"), gap = evolutionExact(p.gap, "state,commits,truncated");
    if (p.version !== 1 || p.kind !== "trigger-generation-preview" || typeof p.projectId !== "string" || typeof p.repository !== "string" || typeof p.targetRef !== "string" || !p.targetRef.startsWith("refs/heads/") || p.previousGenerationHash !== null && !sha(p.previousGenerationHash) || !sha(p.previousStateHash) || !commit(p.previousCommit) || !sha(p.expectedHash) || baseline.projectId !== p.projectId || baseline.repository !== p.repository || baseline.targetRef !== p.targetRef || !commit(baseline.commitSHA) || ![baseline.repositoryHash, baseline.indexHash, baseline.policyHash].every(sha)) throw new Error("trigger-generation-preview-invalid");
    if (p.pending !== null) { const pending = evolutionExact(p.pending, "triggerId,status"); if (!sha(pending.triggerId) || !["accepted", "interrupted", "failed"].includes(String(pending.status))) throw new Error("trigger-generation-pending-invalid"); }
    if (!["none", "unanalysed", "unproven"].includes(String(gap.state)) || !Array.isArray(gap.commits) || gap.commits.length > 10000 || gap.commits.some(c => !commit(c)) || new Set(gap.commits).size !== gap.commits.length || typeof gap.truncated !== "boolean" || gap.state === "none" && (p.previousCommit !== baseline.commitSHA || gap.commits.length !== 0 || gap.truncated) || gap.state === "unproven" && gap.commits.length !== 0) throw new Error("trigger-generation-gap-invalid");
    const { expectedHash, ...body } = p;
    if (expectedHash !== generationPreviewHash(body as unknown as Omit<TriggerGenerationPreview, "expectedHash">)) throw new Error("trigger-generation-preview-hash");
    return raw as TriggerGenerationPreview;
}
export function parseTriggerGeneration(raw: unknown): TriggerGeneration {
    const g = evolutionExact(raw, "version,kind,generationId,operationId,preview,reason,createdAt"), preview = parseGenerationPreview(g.preview);
    if (g.version !== 1 || g.kind !== "trigger-generation" || typeof g.operationId !== "string" || !/^[a-f0-9]{32}$/.test(g.operationId) || typeof g.reason !== "string" || !g.reason.trim() || g.reason.length > 4000 || typeof g.createdAt !== "string" || !Number.isFinite(Date.parse(g.createdAt)) || g.generationId !== generationIdentity(preview, g.operationId, g.reason)) throw new Error("trigger-generation-invalid");
    return raw as TriggerGeneration;
}
