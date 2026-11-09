/** 整理命令的只读权威核对：命令日志不能自授成功，D 的账本内回执可独立证明提交。 */
import * as fs from "node:fs";
import { readCacheFile } from "./cache-storage";
import { hash, safeJoin } from "./paths";
import { parseMaintenanceProposal } from "./maintenance-store";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { assertMaintenanceOperationBinding } from "./memory-apply";
import type { MaintenanceCommandAccepted, MaintenanceCommandOutcome, MaintenanceApplyOutcome } from "./maintenance-command-types";
import type { MaintenanceProposal } from "./types";
/** 从真实提案生成审核/修订输出，绑定不可变历史片段，不绑定以后会追加的整份提案。 */
export function maintenanceReviewOutcome(a: MaintenanceCommandAccepted, proposal: MaintenanceProposal): MaintenanceCommandOutcome {
    const t = a.target;
    if (a.commandType !== "maintenance-review" || !("decision" in t) || proposal.id !== t.id || proposal.projectId !== a.projectId)
        throw new Error("review-target-mismatch");
    const revision = proposal.revisions.find(row => row.revision === t.revision + (t.decision === "revise" ? 1 : 0));
    if (!revision || revision.plan.kind !== t.kind)
        throw new Error("review-output-missing");
    const review = t.decision === "revise" ? null : proposal.reviews.find(row => row.revision === t.revision && row.planHash === t.planHash && row.decision === t.decision);
    if (t.decision !== "revise" && !review)
        throw new Error("review-decision-mismatch");
    return { type: "maintenance-review", kind: t.kind, id: t.id, revision: revision.revision, planHash: revision.planHash, decision: t.decision, approvalHash: review?.approvalHash ?? null, recordHash: hash(JSON.stringify(review ?? revision)) };
}
/**
 * 不取写锁、不调用 apply/review/recover；结果缺失时只有 D 回执能独立提供 committed 事实。
 * @param root 固定原生输出根，无客户端路径。
 * @param projectId 已核验项目身份。
 * @param a 从版本化命令记录取得的完整目标绑定。
 * @param expected 已保存命令输出，存在时逐字段匹配；没有时不猜审核结果，D projection 保持 unknown。
 * @returns 真实历史记录/回执的观察，null 不能证明原操作未来不会执行。
 * @throws 身份、来源、回执或完整输出不匹配时拒绝，不能用命令日志代替账本。
 */
export function readMaintenanceCommandNative(root: string, projectId: string, a: MaintenanceCommandAccepted, expected?: MaintenanceCommandOutcome | null): MaintenanceCommandOutcome | null {
    if (a.projectId !== projectId)
        throw new Error("command-project-mismatch");
    const t = a.target, relative = a.commandType === "maintenance-review" ? `knowledge/maintenance/proposals/${t.id}.json` : t.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
    if (a.commandType === "maintenance-review" && !expected)
        return null;
    const stat = fs.lstatSync(safeJoin(root, relative));
    if (!stat.isFile() || stat.nlink !== 1)
        throw new Error("command-native-invalid");
    const limit = a.commandType === "maintenance-review" ? 1000000 : 8000000, body = readCacheFile(root, relative, limit), raw = JSON.parse(body.bytes.toString("utf8"));
    let outcome: MaintenanceCommandOutcome | null = null;
    if (a.commandType === "maintenance-review")
        outcome = maintenanceReviewOutcome(a, parseMaintenanceProposal(raw, projectId));
    else if ("operationId" in t) {
        const ledger = t.kind === "knowledge" ? parseKnowledgeLedger(raw, projectId) : parseExperienceLedger(raw, projectId), operation = ledger.appliedOperations?.find(row => row.operationId === t.operationId);
        if (operation) {
            assertMaintenanceOperationBinding(operation, t);
            const outputs = operation.outputRevisions.map(ref => {
                const [prefix, id, revision] = ref.split(":"), record = ledger.revisions.find(row => row.id === id && row.revision === Number(revision));
                if (prefix !== (t.kind === "knowledge" ? "K" : "X") || !record || record.operationId !== t.operationId)
                    throw new Error("operation-output-invalid");
                return record;
            });
            outcome = { type: "maintenance-apply", ...t, operationHash: hash(JSON.stringify(operation)), recordHash: hash(JSON.stringify(outputs)), outputRevisions: operation.outputRevisions,
                projection: expected?.type === "maintenance-apply" ? expected.projection : "unknown" } as MaintenanceApplyOutcome;
        }
    }
    if (expected && (!outcome || JSON.stringify(outcome) !== JSON.stringify(expected))) {
        // 对象字段顺序可能来自 JSON 编辑器，比较键值，不把插入顺序解释成不同原生结果。
        if (!outcome || Object.keys(expected).some(key => JSON.stringify(expected[key as keyof MaintenanceCommandOutcome]) !== JSON.stringify(outcome![key as keyof MaintenanceCommandOutcome])))
            throw new Error("command-native-outcome-mismatch");
    }
    if (readCacheFile(root, relative, limit).hash !== body.hash)
        throw new Error("command-native-changed");
    return outcome;
}
