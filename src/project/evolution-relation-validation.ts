/** 新关系格式严格解析，不放宽 MEMORY-2a v1 的三类建议动作白名单。 */
import { evolutionExact } from "./evolution-validation";
import { evolutionDirectory } from "./evolution-store";
import { evolutionGovernanceHash as digest, governanceId } from "./evolution-governance-validation";
import { parseMaintenanceProposal, maintenancePlanHash } from "./maintenance-store";
import type { EvolutionRelationSelection, EvolutionRelationPreview, EvolutionRelationIntent, EvolutionRelationReviewInput, EvolutionRelationReview, EvolutionRelationConvertInput, EvolutionRelationPrepared, EvolutionRelationResult } from "./evolution-relation-types";
export const relationHash = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const project = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v);
const timestamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
const ref = (v: unknown) => typeof v === "string" && /^K:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(v);
function hashed(o: Record<string, unknown>, key: string) { const { [key]: actual, ...body } = o; if (!relationHash(actual) || digest(body) !== actual)
    throw new Error("关系意图内容摘要不符"); }
export function parseRelationSelection(raw: unknown): EvolutionRelationSelection {
    const o = evolutionExact(raw, "analysisId,suggestionId,expectedHash,ownerRef,targetRef,action,relation");
    if (typeof o.analysisId !== "string" || !governanceId(o.suggestionId) || !relationHash(o.expectedHash) || !ref(o.ownerRef) || !ref(o.targetRef) || String(o.ownerRef).split(":")[1] === String(o.targetRef).split(":")[1] || !["supersede", "conflict", "remove-relation"].includes(String(o.action)) || !["supersedes", "conflicts"].includes(String(o.relation)) || o.action === "supersede" && o.relation !== "supersedes" || o.action === "conflict" && o.relation !== "conflicts")
        throw new Error("关系意图必须明确不同K来源、动作和字段");
    evolutionDirectory(o.analysisId);
    return raw as EvolutionRelationSelection;
}
export function parseRelationPreview(raw: unknown): EvolutionRelationPreview {
    const o = evolutionExact(raw, "version,kind,projectId,selection,manifestHash,basisHash,plan,planHash,previewHash"), s = parseRelationSelection(o.selection);
    if (o.version !== 1 || o.kind !== "evolution-relation-preview" || !project(o.projectId) || !relationHash(o.manifestHash) || !relationHash(o.basisHash) || !relationHash(o.planHash))
        throw new Error("关系预览身份无效");
    // 用已发布原生提案 parser 校验完整计划，临时外壳不持久化、不授予批准。
    const proposal = parseMaintenanceProposal({ version: 1, id: "0".repeat(32), projectId: o.projectId, revisions: [{ revision: 1, createdAt: "2000-01-01T00:00:00.000Z", plan: o.plan, planHash: o.planHash }], reviews: [] }, String(o.projectId)), p = proposal.revisions[0]!.plan;
    if (p.kind !== "knowledge" || p.action !== s.action || p.sources[0]?.reference !== s.ownerRef || p.sources[1]?.reference !== s.targetRef || p.relationChange?.relation !== s.relation || maintenancePlanHash(p) !== o.planHash)
        throw new Error("关系预览与原生计划方向不符");
    hashed(o, "previewHash");
    return raw as EvolutionRelationPreview;
}
export function parseRelationIntent(raw: unknown): EvolutionRelationIntent {
    const o = evolutionExact(raw, "version,kind,intentId,createdAt,preview,intentHash"), preview = parseRelationPreview(o.preview);
    if (o.version !== 1 || o.kind !== "evolution-relation-intent" || o.intentId !== preview.previewHash.slice(0, 32) || !timestamp(o.createdAt))
        throw new Error("关系意图身份无效");
    hashed(o, "intentHash");
    return raw as EvolutionRelationIntent;
}
export function parseRelationReviewInput(raw: unknown): EvolutionRelationReviewInput { const o = evolutionExact(raw, "intentId,expectedHash,decision,note,operationId"); if (!governanceId(o.intentId) || !relationHash(o.expectedHash) || !governanceId(o.operationId) || !["accept", "reject"].includes(String(o.decision)) || typeof o.note !== "string" || !o.note.trim() || o.note.length > 4000 || /[\x00\x7f]/.test(o.note))
    throw new Error("关系意图审核参数无效"); return raw as EvolutionRelationReviewInput; }
export function parseRelationReview(raw: unknown, intent: EvolutionRelationIntent): EvolutionRelationReview {
    const o = evolutionExact(raw, "version,kind,projectId,intentId,intentHash,planHash,decision,note,operationId,createdAt,reviewHash");
    parseRelationReviewInput({ intentId: o.intentId, expectedHash: o.intentHash, decision: o.decision, note: o.note, operationId: o.operationId });
    if (o.version !== 1 || o.kind !== "evolution-relation-review" || o.projectId !== intent.preview.projectId || o.intentId !== intent.intentId || o.intentHash !== intent.intentHash || o.planHash !== intent.preview.planHash || !timestamp(o.createdAt))
        throw new Error("关系意图审核绑定无效");
    hashed(o, "reviewHash");
    return raw as EvolutionRelationReview;
}
export function parseRelationConvertInput(raw: unknown): EvolutionRelationConvertInput { const o = evolutionExact(raw, "intentId,expectedHash,reviewHash,operationId"); if (!governanceId(o.intentId) || !relationHash(o.expectedHash) || !relationHash(o.reviewHash) || !governanceId(o.operationId))
    throw new Error("关系转换输入无效"); return raw as EvolutionRelationConvertInput; }
export const relationProposalId = (intent: EvolutionRelationIntent) => digest(["evolution-relation-conversion-v1", intent.preview.projectId, intent.intentId, intent.intentHash]).slice(0, 32);
export function parseRelationPrepared(raw: unknown, intent: EvolutionRelationIntent, review: EvolutionRelationReview): EvolutionRelationPrepared {
    const o = evolutionExact(raw, "version,kind,projectId,operationId,intentId,intentHash,reviewHash,createdAt,proposal,preparedHash");
    parseRelationConvertInput({ intentId: o.intentId, expectedHash: o.intentHash, reviewHash: o.reviewHash, operationId: o.operationId });
    if (o.version !== 1 || o.kind !== "evolution-relation-prepared" || o.projectId !== intent.preview.projectId || o.intentId !== intent.intentId || o.intentHash !== intent.intentHash || o.reviewHash !== review.reviewHash || review.decision !== "accept" || !timestamp(o.createdAt))
        throw new Error("关系转换准备绑定无效");
    const proposal = parseMaintenanceProposal(o.proposal, intent.preview.projectId);
    if (proposal.id !== relationProposalId(intent) || proposal.revisions.length !== 1 || proposal.reviews.length || proposal.revisions[0]!.createdAt !== o.createdAt || proposal.revisions[0]!.planHash !== intent.preview.planHash || digest(proposal.revisions[0]!.plan) !== digest(intent.preview.plan))
        throw new Error("关系转换目标计划无效");
    hashed(o, "preparedHash");
    return raw as EvolutionRelationPrepared;
}
export function parseRelationResult(raw: unknown, p: EvolutionRelationPrepared): EvolutionRelationResult {
    const o = evolutionExact(raw, "version,kind,operationId,preparedHash,proposalId,planHash,status");
    if (o.version !== 1 || o.kind !== "evolution-relation-result" || o.operationId !== p.operationId || o.preparedHash !== p.preparedHash || o.proposalId !== p.proposal.id || o.planHash !== p.proposal.revisions[0]!.planHash || o.status !== "converted")
        throw new Error("关系转换结果无效");
    return raw as EvolutionRelationResult;
}
