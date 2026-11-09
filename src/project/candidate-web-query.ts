/** 操作预览只读：完整材料与当前性由WorkflowRead验证，明确已有原生operation用于精确恢复。 */
import { WorkflowRead } from "./workflow-read";
import { QueryError, type QuerySnapshot } from "./query-snapshot";
import { CANDIDATE_IMPORTS } from "./candidate-store";
import { knowledgeId } from "./domain-store";
import { experienceId } from "./experience-store";
export async function queryCandidateAction(snapshot: QuerySnapshot, id: string) {
    const read = new WorkflowRead(snapshot); read.id(id);
    const { bundle, review } = read.bundle(id), operations = [];
    for (const operationId of read.list(CANDIDATE_IMPORTS, "directory", 1000)) {
        // 原生读取器验证全部操作，但预览仅回显所选bundle，不按标题猜关联。
        const operation = read.operation(operationId);
        if (operation?.command.bundleId === id) operations.push(read.status(operationId));
    }
    if (operations.length > 1) throw new QueryError(409, "candidate-multiple-operations-require-inspection");
    const freshness = await read.freshness("bundle", id), operation = operations[0] ?? null;
    return { data: { projectId: bundle.projectId, bundleId: id, kind: bundle.request.kind, origin: bundle.origin, planHash: bundle.bundleHash, targetLedgerHash: bundle.targetLedgerHash, freshness,
        drafts: bundle.request.drafts, evidence: bundle.evidence, coverage: bundle.coverage, review, operation,
        reviewable: !review && freshness === "current", importable: review?.decision === "accept" && (operation?.status === "committed" || freshness === "current" && (!operation || ["prepared-not-committed", "incomplete"].includes(operation.status))),
        outputs: bundle.request.drafts.map(d => `${bundle.request.kind === "knowledge" ? "K" : "X"}:${"statement" in d ? knowledgeId(d) : experienceId(d)}:1`), execution: "read-only-preview-no-native-write" } };
}
