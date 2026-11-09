/** 只读关系命令事实核对，供命令查询和备份闭包共用；不调用配置模型或重建意图。 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { readRelationRecord, readRelationConversion } from "./evolution-relation-store";
import { loadEvolution, evolutionDirectory } from "./evolution-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { parseMaintenanceProposal } from "./maintenance-store";
import type { RelationWebAccepted, RelationWebOutcome } from "./relation-web-validation";
export function readRelationWebNative(root: string, a: RelationWebAccepted, budget = new EvolutionGovernanceBudget()): RelationWebOutcome | null {
    const input = a.input, id = "selection" in input ? input.expectedPreviewHash.slice(0, 32) : input.intentId, record = readRelationRecord(root, id, budget);
    if (!record)
        return null;
    const { intent, review } = record, p = intent.preview, s = p.selection, bundle = loadEvolution(root, s.analysisId, 32064000, budget.charge), suggestion = bundle.analysis?.suggestions.find(row => row.id === s.suggestionId);
    budget.charge(16000);
    if (p.projectId !== a.projectId || bundle.start.projectId !== a.projectId || bundle.start.basisHash !== p.basisHash || suggestion?.type !== "relation-anomaly" || suggestion.suggestionHash !== s.expectedHash || readCacheFile(root, `${evolutionDirectory(s.analysisId)}/manifest.json`, 16000).hash !== p.manifestHash || p.plan.sources.some(source => { const node = bundle.analysis!.timeline.nodes.find(n => n.reference === source.reference); return !node || node.kind !== "knowledge" || !node.latest || node.omittedLinks > 0 || node.recordHash !== source.contentHash || !suggestion.references.includes(source.reference); }))
        throw new Error("关系Web意图/来源绑定无效");
    if ("selection" in input) {
        if (p.previewHash !== input.expectedPreviewHash || digest(s) !== digest(input.selection))
            return null;
        return { intentId: id, intentHash: intent.intentHash, reviewHash: null, operationId: null, proposalId: null, nativeState: "saved" };
    }
    if (intent.intentHash !== input.expectedHash)
        throw new Error("关系Web意图摘要不符");
    if ("decision" in input) {
        if (!review || review.operationId !== input.operationId || review.decision !== input.decision || review.note !== input.note)
            return null;
        return { intentId: id, intentHash: intent.intentHash, reviewHash: review.reviewHash, operationId: review.operationId, proposalId: null, nativeState: "reviewed" };
    }
    if (!review || review.decision !== "accept" || review.reviewHash !== input.reviewHash)
        throw new Error("关系Web审核不符");
    const operation = readRelationConversion(root, input.operationId, budget);
    if (!operation)
        return null;
    const prepared = operation.prepared;
    if (prepared.intentId !== id || prepared.intentHash !== input.expectedHash || prepared.reviewHash !== input.reviewHash || prepared.projectId !== a.projectId)
        throw new Error("关系Web转换不符");
    const relative = `knowledge/maintenance/proposals/${prepared.proposal.id}.json`;
    let exists = false;
    try {
        const stat = fs.lstatSync(safeJoin(root, relative));
        if (stat.nlink !== 1 || stat.size > 1000000)
            throw new Error("关系目标无效");
        budget.charge(stat.size);
        const raw = readCacheFile(root, relative, stat.size), target = parseMaintenanceProposal(JSON.parse(raw.bytes.toString("utf8")), a.projectId);
        if (digest(target.revisions[0]) !== digest(prepared.proposal.revisions[0]))
            throw new Error("关系目标冲突");
        exists = true;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    }
    return { intentId: id, intentHash: intent.intentHash, reviewHash: input.reviewHash, operationId: input.operationId, proposalId: prepared.proposal.id, nativeState: operation.result ? exists ? "converted" : "outcome-unknown" : exists ? "target-written-receipt-missing" : "prepared" };
}
