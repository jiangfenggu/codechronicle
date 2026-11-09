/** 只读原生结果观察：不以 Web 终态代替真实审核、准备记录和提案。支持存储闭包复用同一核对。 */
import { EvolutionGovernanceBudget, readEvolutionReview, readEvolutionConversion } from "./evolution-governance-store";
import { evolutionReviewIntent } from "./evolution-web-validation";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import { loadEvolution, evolutionDirectory } from "./evolution-store";
import { readCacheFile } from "./cache-storage";
import { parseMaintenanceProposal } from "./maintenance-store";
import { safeJoin } from "./paths";
import * as fs from "node:fs";
import type { EvolutionWebAccepted, EvolutionWebOutcome } from "./evolution-web-types";
/**
 * 从原生记录推导受理命令的当前结果。摘要相同还要同时符合项目、原建议、请求意图和原生计划。
 * @returns null 表示没有找到能证明本命令完成的记录，不等于已经安全回滚。
 * @throws 损坏、错绑、硬链接或读取超限时拒绝；上层不能把未知解释成成功。
 */
export function readEvolutionWebNative(root: string, a: EvolutionWebAccepted, budget = new EvolutionGovernanceBudget()): EvolutionWebOutcome | null {
    const t = a.target, review = readEvolutionReview(root, t.analysisId, t.suggestionId, budget);
    if (!review)
        return null;
    const bundle = loadEvolution(root, t.analysisId, 32064000, budget.charge), suggestion = bundle.analysis?.suggestions.find(s => s.id === t.suggestionId);
    budget.charge(16000);
    if (!bundle.analysis || bundle.start.projectId !== a.projectId || review.projectId !== a.projectId || bundle.start.basisHash !== review.basisHash || readCacheFile(root, `${evolutionDirectory(t.analysisId)}/manifest.json`, 16000).hash !== review.manifestHash || suggestion?.suggestionHash !== t.suggestionHash || review.suggestionHash !== t.suggestionHash || evolutionGovernanceHash(review.sources) !== evolutionGovernanceHash(suggestion.references.map(reference => { const n = bundle.analysis!.timeline.nodes.find(n => n.reference === reference)!; return { reference, recordHash: n.recordHash }; })))
        throw new Error("演进Web审核依据不符");
    if (a.action === "evolution-review") {
        if (review.requestId !== t.operationId || review.decision !== t.decision || evolutionReviewIntent({ analysisId: t.analysisId, suggestionId: t.suggestionId, expectedHash: t.suggestionHash, decision: review.decision, note: review.note, operationId: t.operationId }) !== t.reviewIntentHash)
            return null;
        return { type: a.action, reviewHash: review.reviewHash, operationId: t.operationId, proposalId: null, preparedHash: null, nativeState: "reviewed" };
    }
    if (review.decision !== "accept" || review.reviewHash !== t.reviewHash)
        throw new Error("演进Web转换审核不符");
    const operation = readEvolutionConversion(root, t.operationId, budget);
    if (!operation)
        return null;
    const p = operation.prepared;
    if (p.projectId !== a.projectId || p.analysisId !== t.analysisId || p.suggestionId !== t.suggestionId || p.suggestionHash !== t.suggestionHash || p.reviewHash !== t.reviewHash || p.basisHash !== review.basisHash || p.manifestHash !== review.manifestHash || p.proposal.revisions[0]!.planHash !== t.planHash || p.proposal.revisions[0]!.plan.action !== suggestion.type || evolutionGovernanceHash(p.proposal.revisions[0]!.plan.sources.map(s => ({ reference: s.reference, recordHash: s.contentHash }))) !== evolutionGovernanceHash(review.sources))
        throw new Error("演进Web转换准备绑定不符");
    const relative = `knowledge/maintenance/proposals/${p.proposal.id}.json`, file = safeJoin(root, relative);
    let exists = false;
    try {
        const stat = fs.lstatSync(file);
        if (stat.nlink !== 1 || stat.size > 1000000)
            throw new Error("演进目标文件无效");
        budget.charge(stat.size);
        const raw = readCacheFile(root, relative, stat.size);
        const target = parseMaintenanceProposal(JSON.parse(raw.bytes.toString("utf8")), a.projectId);
        if (evolutionGovernanceHash(target.revisions[0]) !== evolutionGovernanceHash(p.proposal.revisions[0]))
            throw new Error("演进目标初始计划冲突");
        exists = true;
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    }
    return { type: a.action, reviewHash: review.reviewHash, operationId: t.operationId, proposalId: p.proposal.id, preparedHash: p.preparedHash, nativeState: operation.result ? exists ? "converted" : "outcome-unknown" : exists ? "target-written-receipt-missing" : "prepared" };
}
