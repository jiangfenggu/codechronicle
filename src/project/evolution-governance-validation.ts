/** 演进治理严格解析：unknown 先校验，再成为 DTO；摘要绑定内容，不能充当操作者身份签名。 */
import { hash } from "./paths";
import { evolutionExact } from "./evolution-validation";
import { evolutionDirectory } from "./evolution-store";
import { parseMaintenanceProposal } from "./maintenance-store";
import type { EvolutionReviewInput, EvolutionConvertInput, EvolutionReview, EvolutionConversionPrepared, EvolutionConversionResult } from "./evolution-governance-types";
export const governanceId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const project = (value: unknown) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value);
const timestamp = (value: unknown) => typeof value === "string" && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
/** 固定键序而保留数组和文本；Java 对照：固定序列化策略，不随调用方对象属性插入顺序变化。 */
export function evolutionGovernanceHash(value: unknown): string {
    return hash(JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, (item as Record<string, unknown>)[key]])) : item));
}
export function evolutionProposalId(projectId: string, analysisId: string, suggestionId: string): string { return evolutionGovernanceHash(["evolution-conversion-v1", projectId, analysisId, suggestionId]).slice(0, 32); }
function selection(o: Record<string, unknown>): void { if (typeof o.analysisId !== "string" || !governanceId(o.suggestionId) || !sha(o.expectedHash) || !governanceId(o.operationId))
    throw new Error("演进治理请求身份或摘要无效"); evolutionDirectory(o.analysisId); }
export function parseEvolutionReviewInput(raw: unknown): EvolutionReviewInput {
    const o = evolutionExact(raw, "analysisId,suggestionId,expectedHash,decision,note,operationId");
    selection(o);
    if (!["accept", "reject"].includes(String(o.decision)) || typeof o.note !== "string" || !o.note.trim() || o.note.length > 4000 || /[\x00\x7f]/.test(o.note))
        throw new Error("演进审核决定或理由无效");
    return raw as EvolutionReviewInput;
}
export function parseEvolutionConvertInput(raw: unknown): EvolutionConvertInput { const o = evolutionExact(raw, "analysisId,suggestionId,expectedHash,reviewHash,operationId"); selection(o); if (!sha(o.reviewHash))
    throw new Error("演进审核摘要无效"); return raw as EvolutionConvertInput; }
export function parseEvolutionReview(raw: unknown): EvolutionReview {
    const o = evolutionExact(raw, "version,kind,projectId,analysisId,manifestHash,basisHash,suggestionId,suggestionHash,sources,decision,note,createdAt,requestId,reviewHash");
    parseEvolutionReviewInput({ analysisId: o.analysisId, suggestionId: o.suggestionId, expectedHash: o.suggestionHash, decision: o.decision, note: o.note, operationId: o.requestId });
    if (o.version !== 1 || o.kind !== "evolution-review" || !project(o.projectId) || !sha(o.manifestHash) || !sha(o.basisHash) || !timestamp(o.createdAt) || !Array.isArray(o.sources) || !o.sources.length || o.sources.length > 2000)
        throw new Error("演进审核记录无效");
    const seen = new Set<string>();
    for (const value of o.sources) {
        const s = evolutionExact(value, "reference,recordHash");
        if (typeof s.reference !== "string" || !/^[KX]:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(s.reference) || !sha(s.recordHash) || seen.has(s.reference))
            throw new Error("演进审核来源无效");
        seen.add(s.reference);
    }
    const { reviewHash, ...body } = o;
    if (evolutionGovernanceHash(body) !== reviewHash)
        throw new Error("演进审核记录摘要不符");
    return raw as EvolutionReview;
}
export function parseEvolutionConversionPrepared(raw: unknown): EvolutionConversionPrepared {
    const o = evolutionExact(raw, "version,kind,projectId,operationId,analysisId,suggestionId,suggestionHash,reviewHash,manifestHash,basisHash,createdAt,proposal,proposalHash,preparedHash");
    parseEvolutionConvertInput({ analysisId: o.analysisId, suggestionId: o.suggestionId, expectedHash: o.suggestionHash, reviewHash: o.reviewHash, operationId: o.operationId });
    if (o.version !== 1 || o.kind !== "evolution-conversion-prepared" || !project(o.projectId) || !sha(o.manifestHash) || !sha(o.basisHash) || !timestamp(o.createdAt))
        throw new Error("演进转换准备记录无效");
    const proposal = parseMaintenanceProposal(o.proposal, String(o.projectId)), initial = proposal.revisions[0]!;
    if (proposal.id !== evolutionProposalId(proposal.projectId, String(o.analysisId), String(o.suggestionId)) || proposal.reviews.length || proposal.revisions.length !== 1 || initial.createdAt !== o.createdAt || !["revalidate", "exact-duplicate", "structure-conditions"].includes(initial.plan.action) || evolutionGovernanceHash(proposal) !== o.proposalHash)
        throw new Error("演进转换目标初始提案无效");
    const { preparedHash, ...body } = o;
    if (evolutionGovernanceHash(body) !== preparedHash)
        throw new Error("演进转换准备摘要不符");
    return raw as EvolutionConversionPrepared;
}
export function parseEvolutionConversionResult(raw: unknown, prepared: EvolutionConversionPrepared): EvolutionConversionResult {
    const o = evolutionExact(raw, "version,kind,operationId,preparedHash,proposalId,planHash,status");
    if (o.version !== 1 || o.kind !== "evolution-conversion-result" || o.operationId !== prepared.operationId || o.preparedHash !== prepared.preparedHash || o.proposalId !== prepared.proposal.id || o.planHash !== prepared.proposal.revisions[0]!.planHash || o.status !== "converted")
        throw new Error("演进转换结果绑定无效");
    return raw as EvolutionConversionResult;
}
