/** 原生同文件术语回执确认：后续人审/撤销不会覆盖旧命令，缺失或内容变化不从Web日志猜成功。 */
import { readTermLedger, readTermBundle } from "./term-store";
import { assertTermRevisionBundle } from "./term-validation";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import type { TermWebAccepted, TermWebOutcome } from "./term-web-validation";
export function readTermWebNative(root: string, a: TermWebAccepted, budget = new EvolutionGovernanceBudget()): TermWebOutcome | null {
    const { requestId, ...native } = a.input, action = a.action === "term-review" && "decision" in native ? native.decision : a.action === "term-revise" ? "revise" : "propose", ledger = readTermLedger(root, a.projectId, budget), receipt = ledger.appliedOperations.find(o => o.operationId === native.operationId);
    if (!receipt)
        return null;
    if (receipt.action !== action || receipt.requestHash !== digest([action, native]))
        throw new Error("术语Web原生请求内容不符");
    const row = ledger.revisions.find(r => `T:${r.termId}:${r.revision}` === receipt.outputReference)!;
    if (row.recordHash !== receipt.recordHash)
        throw new Error("术语Web原生修订不符");
    const b = readTermBundle(root, row.analysisId, budget);
    if (!b?.bundle || b.bundle.projectId !== a.projectId)
        throw new Error("术语Web依据缺失");
    assertTermRevisionBundle(row, b.bundle);
    return { operationId: receipt.operationId, reference: receipt.outputReference, recordHash: row.recordHash, decision: row.decision, analysisId: row.analysisId, analysisHash: row.analysisHash };
}
