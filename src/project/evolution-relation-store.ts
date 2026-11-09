/** 关系意图 Repository：固定路径和独立 parser；副作用只由持项目锁的显式命令调用。 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { assertWritableStorage } from "./storage-compatibility";
import { writeEvolution } from "./evolution-store";
import { EvolutionGovernanceBudget, EvolutionConversionIncompleteError, readEvolutionGovernanceJson, listEvolutionGovernanceDirectory as list } from "./evolution-governance-store";
import { parseRelationIntent, parseRelationReview, parseRelationPrepared, parseRelationResult } from "./evolution-relation-validation";
import { evolutionExact } from "./evolution-validation";
import type { EvolutionRelationIntent, EvolutionRelationReview, EvolutionRelationPrepared, EvolutionRelationResult } from "./evolution-relation-types";
export function relationIntentDirectory(id: string): string { if (!/^[a-f0-9]{32}$/.test(id))
    throw new Error("关系意图 ID 无效"); return `knowledge/evolution-relations/${id}`; }
export function relationIntentPath(id: string): string { return `${relationIntentDirectory(id)}/intent.json`; }
export function relationConversionDirectory(id: string): string { if (!/^[a-f0-9]{32}$/.test(id))
    throw new Error("关系转换 ID 无效"); return `evolution/relation-conversions/${id}`; }
/** 同目录未知文件也拒绝；只有目录确实缺失时返回 null，空目录属于中断痕迹。 */
export function readRelationRecord(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = relationIntentDirectory(id), names = list(root, dir, budget, "file", 2);
    if (names.some(name => !["intent.json", "review.json"].includes(name)))
        throw new Error("关系意图含未知文件");
    const raw = readEvolutionGovernanceJson(root, `${dir}/intent.json`, budget, 1100000);
    if (raw === null) {
        if (names.length || fs.existsSync(safeJoin(root, dir)))
            throw new EvolutionConversionIncompleteError("关系意图缺少完整原记录");
        return null;
    }
    const intent = parseRelationIntent(raw);
    if (intent.intentId !== id)
        throw new Error("关系意图路径身份不符");
    const reviewRaw = readEvolutionGovernanceJson(root, `${dir}/review.json`, budget, 1000000), review = reviewRaw === null ? null : parseRelationReview(reviewRaw, intent);
    return { intent, review };
}
export function listRelationRecords(root: string, budget: EvolutionGovernanceBudget) {
    const rows = list(root, "knowledge/evolution-relations", budget, "directory", 1000).map(id => { const record = readRelationRecord(root, id, budget); if (!record)
        throw new Error("关系意图扫描期间消失"); return record; });
    const reviewed = rows.filter(row => row.review);
    if (new Set(reviewed.map(row => row.review!.operationId)).size !== reviewed.length)
        throw new Error("关系审核请求重复");
    return rows;
}
export function writeRelationIntent(root: string, intent: EvolutionRelationIntent) {
    parseRelationIntent(intent);
    assertWritableStorage(root, intent.preview.projectId);
    fs.mkdirSync(safeJoin(root, "knowledge/evolution-relations"), { recursive: true });
    fs.mkdirSync(safeJoin(root, relationIntentDirectory(intent.intentId)));
    writeEvolution(root, relationIntentPath(intent.intentId), intent, 1100000);
}
export function writeRelationReview(root: string, review: EvolutionRelationReview, intent: EvolutionRelationIntent) { parseRelationReview(review, intent); writeEvolution(root, `${relationIntentDirectory(intent.intentId)}/review.json`, review, 1000000); }
/** prepared 关联真实 intent/review，不能用 as 代替跨记录验证。 */
export function readRelationConversion(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = relationConversionDirectory(id), names = list(root, dir, budget, "file", 2);
    if (names.some(name => !["prepared.json", "result.json"].includes(name)))
        throw new Error("关系转换文件集合无效");
    const raw = readEvolutionGovernanceJson(root, `${dir}/prepared.json`, budget, 1100000);
    if (raw === null) {
        if (names.length || fs.existsSync(safeJoin(root, dir)))
            throw new EvolutionConversionIncompleteError("关系转换缺少完整 prepared");
        return null;
    }
    const fields = evolutionExact(raw, "version,kind,projectId,operationId,intentId,intentHash,reviewHash,createdAt,proposal,preparedHash");
    if (typeof fields.intentId !== "string")
        throw new Error("关系准备意图无效");
    const record = readRelationRecord(root, fields.intentId, budget);
    if (!record?.review)
        throw new Error("关系转换缺少意图审核");
    const prepared = parseRelationPrepared(raw, record.intent, record.review);
    if (prepared.operationId !== id)
        throw new Error("关系转换路径身份不符");
    const resultRaw = readEvolutionGovernanceJson(root, `${dir}/result.json`, budget, 16000), result = resultRaw === null ? null : parseRelationResult(resultRaw, prepared);
    return { prepared, result };
}
export function listRelationConversions(root: string, budget: EvolutionGovernanceBudget) { const rows = list(root, "evolution/relation-conversions", budget, "directory", 1000).map(id => { const row = readRelationConversion(root, id, budget); if (!row)
    throw new Error("关系转换扫描期间消失"); return row; }); if (new Set(rows.map(row => row.prepared.intentId)).size !== rows.length)
    throw new Error("关系意图存在重复转换"); return rows; }
export function writeRelationPrepared(root: string, p: EvolutionRelationPrepared, intent: EvolutionRelationIntent, review: EvolutionRelationReview) {
    parseRelationPrepared(p, intent, review);
    assertWritableStorage(root, p.projectId);
    if (Buffer.byteLength(JSON.stringify(p, null, 2)) + 1 > 1100000)
        throw new Error("关系准备记录超过预算");
    fs.mkdirSync(safeJoin(root, "evolution/relation-conversions"), { recursive: true });
    fs.mkdirSync(safeJoin(root, relationConversionDirectory(p.operationId)));
    writeEvolution(root, `${relationConversionDirectory(p.operationId)}/prepared.json`, p, 1100000);
}
export function writeRelationResult(root: string, p: EvolutionRelationPrepared): EvolutionRelationResult { const result: EvolutionRelationResult = { version: 1, kind: "evolution-relation-result", operationId: p.operationId, preparedHash: p.preparedHash, proposalId: p.proposal.id, planHash: p.proposal.revisions[0]!.planHash, status: "converted" }; parseRelationResult(result, p); writeEvolution(root, `${relationConversionDirectory(p.operationId)}/result.json`, result, 16000); return result; }
