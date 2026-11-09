/**
 * 候选计划→独立检查→单账本导入应用服务。只有导入会写v3 candidate，不替代原生人审。
 * Java对照：应用服务拥有锁/提交次序；领域草稿与原生Repository拥有事实和约束。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { safeJoin } from "./paths";
import { randomUUID } from "node:crypto";
import { withProjectLock } from "./paths";
import { projectIdentity } from "./identity";
import { taskSignal } from "../cancellation";
import { evolutionExact } from "./evolution-validation";
import { captureCandidate } from "./candidate-input";
import { candidateDigest, candidateId, candidateSha, parseCandidateRequest, parseCandidateImportCommand, parseCandidateReview } from "./candidate-validation";
import { CANDIDATE_BUNDLES, CANDIDATE_IMPORTS, candidateCapacity, candidateDirectory, candidateOperationDirectory, candidateWrite, readCandidateBundle } from "./candidate-store";
import { readCandidateOperation, readCandidateLedger, compileCandidateImport, saveCandidatePrepared, commitCandidateImport } from "./candidate-import";
import { publishKnowledge, type KnowledgePublishControl } from "./knowledge";
import { readCacheFile } from "./cache-storage";
import { QuerySnapshot } from "./query-snapshot";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory } from "./evolution-governance-store";
import type { CandidateBundle, CandidateHooks, CandidateImportCommand } from "./candidate-types";
import type { ProjectConfig } from "./types";
function enabled(cfg: ProjectConfig) { if (!cfg.memoryEvolution?.enabled) throw new Error("candidate-maintenance-disabled"); }
async function current(cfg: ProjectConfig, bundle: CandidateBundle, accountRead?: (bytes: number) => void) {
    if (bundle.generation) { const { verifyGenerationCurrent } = await import("./generation-input"), { readGeneration } = await import("./generation-store"); await verifyGenerationCurrent(cfg, readGeneration(cfg.output, bundle.generation.runId, new EvolutionGovernanceBudget(accountRead)).input, accountRead); }
    const fresh = await captureCandidate(cfg, bundle.request, bundle.bundleId, bundle.createdAt, bundle.generation, accountRead);
    if (fresh.bundle.bundleHash !== bundle.bundleHash) throw new Error("candidate-bundle-stale");
    return fresh;
}
export async function planCandidates(cfg: ProjectConfig, raw: unknown, hooks: CandidateHooks = {}) {
    enabled(cfg); const request = parseCandidateRequest(raw), budget = new EvolutionGovernanceBudget(hooks.accountRead);
    if (hooks.planId !== undefined && !candidateId(hooks.planId)) throw new Error("candidate-plan-id-invalid");
    return withProjectLock(cfg.output, async () => {
        const id = hooks.planId ?? randomUUID().replaceAll("-", "");
        if (fs.existsSync(safeJoin(cfg.output, candidateDirectory(id)))) {
            const prior = readCandidateBundle(cfg.output, id, budget).bundle;
            if (prior.projectId !== projectIdentity(cfg) || prior.origin !== "human-draft" || candidateDigest(prior.request) !== candidateDigest(request)) throw new Error("candidate-plan-id-conflict");
            return { status: "planned", bundleId: id, planHash: prior.bundleHash, candidates: prior.request.drafts.length, execution: "existing-plan-read-only-no-import" };
        }
        const captured = await captureCandidate(cfg, request, id, new Date().toISOString(), undefined, hooks.accountRead);
        candidateCapacity(cfg.output, CANDIDATE_BUNDLES, budget); await hooks.point?.("before-plan"); await captured.verify();
        const checked = await current(cfg, captured.bundle, hooks.accountRead); await checked.verify(); taskSignal()?.throwIfAborted();
        hooks.beforeWrite?.();
        candidateWrite(cfg.output, `${candidateDirectory(id)}/bundle.json`, captured.bundle);
        return { status: "planned", bundleId: id, planHash: captured.bundle.bundleHash, candidates: request.drafts.length, execution: "local-human-drafts-no-import-no-generation" };
    });
}
/** 独立accept只批准导入候选；每个bundle只保存一次决定，改正文必须新计划。 */
export async function reviewCandidates(cfg: ProjectConfig, raw: unknown, hooks: CandidateHooks = {}) {
    enabled(cfg);
    const r = evolutionExact(raw, "bundleId,expectedHash,decision,note,operationId");
    if (!candidateId(r.bundleId) || !candidateSha(r.expectedHash) || !candidateId(r.operationId) || !["accept", "reject"].includes(String(r.decision)) || typeof r.note !== "string" || !r.note.trim() || r.note.length > 4000) throw new Error("candidate-review-command-invalid");
    return withProjectLock(cfg.output, async () => {
        const loaded = readCandidateBundle(cfg.output, r.bundleId as string, new EvolutionGovernanceBudget(hooks.accountRead)), { bundle, review } = loaded;
        if (bundle.projectId !== projectIdentity(cfg) || bundle.bundleHash !== r.expectedHash) throw new Error("candidate-review-binding-invalid");
        if (review) {
            if (review.operationId !== r.operationId || review.decision !== r.decision || review.note !== r.note) throw new Error("candidate-review-already-decided");
            return { status: "reviewed", reviewHash: review.reviewHash, decision: review.decision, bundleId: bundle.bundleId };
        }
        const reviewBudget = new EvolutionGovernanceBudget(hooks.accountRead);
        for (const id of listEvolutionGovernanceDirectory(cfg.output, CANDIDATE_BUNDLES, reviewBudget, "directory", 1000)) {
            const other = readCandidateBundle(cfg.output, id, reviewBudget);
            if (other.review?.operationId === r.operationId) throw new Error("candidate-review-operation-conflict");
        }
        const fresh = await current(cfg, bundle, hooks.accountRead); await hooks.point?.("before-review"); await fresh.verify(); taskSignal()?.throwIfAborted();
        const body = { version: 1 as const, kind: "candidate-review" as const, bundleId: bundle.bundleId, bundleHash: bundle.bundleHash, projectId: bundle.projectId,
            decision: r.decision as "accept" | "reject", origin: "human" as const, note: r.note as string, operationId: r.operationId as string, createdAt: new Date().toISOString() };
        const result = parseCandidateReview({ ...body, reviewHash: candidateDigest(body) });
        hooks.beforeWrite?.();
        candidateWrite(cfg.output, `${candidateDirectory(bundle.bundleId)}/review.json`, result, 16000);
        return { status: "reviewed", reviewHash: result.reviewHash, decision: result.decision, bundleId: bundle.bundleId };
    });
}
/** 状态优先从原生回执读取；无回执且账本漂移时报告conflict，不把旧prepared重新绑定。 */
export function candidateImportStatus(cfg: ProjectConfig, id: string, budget = new EvolutionGovernanceBudget()) {
    const op = readCandidateOperation(cfg.output, id, budget);
    if (!op) return { status: "not-started", operationId: id, receipt: null, laterRevisions: false, resultRecorded: false };
    if (op.command.projectId !== projectIdentity(cfg)) throw new Error("candidate-operation-project-mismatch");
    if (!op.prepared) return { status: "incomplete", operationId: id, receipt: null, laterRevisions: false, resultRecorded: false };
    const prepared = op.prepared;
    if (prepared.command.projectId !== projectIdentity(cfg)) throw new Error("candidate-operation-project-mismatch");
    const native = readCandidateLedger(cfg, prepared.command.kind, budget), receipt = native.ledger.candidateImports?.find(r => r.operationId === id);
    if (receipt) {
        if (candidateDigest(receipt) !== candidateDigest(prepared.receipt)) throw new Error("candidate-native-receipt-conflict");
        const ids = new Set(receipt.outputRevisions.map(ref => ref.split(":")[1]!));
        return { status: "committed", operationId: id, receipt, laterRevisions: native.ledger.revisions.some(row => ids.has(row.id) && row.revision > 1), resultRecorded: !!op.result };
    }
    if (op.result) throw new Error("candidate-result-without-native-receipt");
    return { status: native.hash === prepared.sourceHash ? "prepared-not-committed" : "conflict", operationId: id, receipt: null, laterRevisions: false, resultRecorded: false };
}
async function finish(cfg: ProjectConfig, command: CandidateImportCommand, hooks: CandidateHooks) {
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    const status = candidateImportStatus(cfg, command.operationId, budget), operation = readCandidateOperation(cfg.output, command.operationId, budget);
    if (status.status !== "committed" || !operation?.prepared) throw new Error("candidate-commit-not-proven");
    await hooks.point?.("before-result");
    hooks.beforeWrite?.();
    if (!operation.result) candidateWrite(cfg.output, `${candidateOperationDirectory(command.operationId)}/result.json`, { version: 1, kind: "candidate-import-result", operationId: command.operationId, projectId: command.projectId, preparedHash: operation.preparedHash, receiptHash: operation.prepared.receipt.recordHash, status: "committed" }, 16000);
    let projection = "complete";
    try {
        await hooks.point?.("before-projection"); taskSignal()?.throwIfAborted();
        const snapshot = new QuerySnapshot(cfg, hooks.accountRead); await snapshot.initialize(); const index = snapshot.requireIndex(); await snapshot.verify();
        // 发布知识目录会复读账本、事件、引用产物和规范。把这些读取接到同一个
        // 有界读取器，才能让“写前核对”和“读取预算”覆盖真实字节，而不是用固定
        // 常数假装已经统计完成。Java 对照：这里是受控 Repository，而非第二套资格算法。
        const boundedRead = (root: string, relative: string, maxBytes: number): Buffer | null => {
            let stat: fs.Stats;
            try { stat = fs.lstatSync(safeJoin(root, relative)); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) throw new Error("candidate-projection-file-invalid");
            // 先扣额度再分配，readCacheFile 用句柄复核链接/大小/并发变化，读取不超过已计量大小。
            snapshot.accountNativeReads(stat.size + 1); // reader 多读1字节用于检测读取期间增长。
            const bytes = readCacheFile(root, relative, Math.min(maxBytes, stat.size)).bytes;
            if (bytes.length !== stat.size || fs.lstatSync(safeJoin(root, relative)).nlink !== 1) throw new Error("candidate-projection-file-changed");
            return bytes;
        };
        const control: KnowledgePublishControl = {
            projectId: snapshot.projectId!,
            // 发布过程是同步的，刚写好的内容对象可能被再次引用，不能把自身写入当成旧查询快照漂移。
            read: (relative, maxBytes) => boundedRead(cfg.output, relative, maxBytes),
            readPolicy: (file, maxBytes) => {
                const bytes = boundedRead(path.dirname(file), path.basename(file), maxBytes);
                if (bytes === null) throw new Error("candidate-projection-policy-missing");
                return bytes;
            },
            beforeWrite: () => { taskSignal()?.throwIfAborted(); hooks.beforeWrite?.(); },
            accountNativeReads: bytes => { snapshot.accountNativeReads(bytes); },
        };
        hooks.beforeWrite?.(); publishKnowledge(index, cfg, hooks.accountRead ? control : undefined);
    } catch { projection = "pending-explicit-recovery"; }
    return { ...candidateImportStatus(cfg, command.operationId, budget), projection, execution: "candidate-only-native-review-required" };
}
/** 原生提交后失联/取消也不回滚候选；同operationId精确重试只补回执/展示，不生成新修订。 */
export async function importCandidates(cfg: ProjectConfig, raw: unknown, hooks: CandidateHooks = {}) {
    enabled(cfg); const command = parseCandidateImportCommand(raw), budget = new EvolutionGovernanceBudget(hooks.accountRead);
    return withProjectLock(cfg.output, async () => {
        if (command.projectId !== projectIdentity(cfg)) throw new Error("candidate-import-project-mismatch");
        let operation = readCandidateOperation(cfg.output, command.operationId, budget);
        if (operation && candidateDigest(operation.command) !== candidateDigest(command)) throw new Error("candidate-operation-command-conflict");
        if (operation?.prepared && candidateImportStatus(cfg, command.operationId, budget).status === "committed") return finish(cfg, command, hooks);
        // 防止同一operation跨K/X或已有C/D操作目录复用；不将两账本当共同事务。
        for (const kind of ["knowledge", "experience"] as const) {
            const relative = kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
            if (!fs.existsSync(safeJoin(cfg.output, relative))) continue;
            const native = readCandidateLedger(cfg, kind, budget);
            if (native.ledger.appliedOperations?.some(op => op.operationId === command.operationId) || native.ledger.candidateImports?.some(op => op.operationId === command.operationId)) throw new Error("candidate-operation-already-owned");
        }
        if (fs.existsSync(safeJoin(cfg.output, `knowledge/maintenance/operations/${command.operationId}`))) throw new Error("candidate-operation-cd-conflict");
        const saved = readCandidateBundle(cfg.output, command.bundleId, budget), bundle = saved.bundle;
        if (!saved.review || saved.review.decision !== "accept" || saved.review.reviewHash !== command.reviewHash || bundle.bundleHash !== command.planHash || bundle.request.kind !== command.kind || bundle.projectId !== command.projectId) throw new Error("candidate-import-not-approved");
        const fresh = await current(cfg, bundle, hooks.accountRead);
        if (!operation?.prepared) {
            candidateCapacity(cfg.output, CANDIDATE_IMPORTS);
            const prepared = compileCandidateImport(cfg, fresh.read.index, bundle, saved.review, command, budget);
            await fresh.verify(); hooks.beforeWrite?.(); operation = saveCandidatePrepared(cfg, prepared, budget);
        }
        if (!operation.prepared) throw new Error("candidate-prepared-incomplete");
        await hooks.point?.("prepared"); await fresh.verify(); await hooks.point?.("before-replace");
        const final = await current(cfg, bundle, hooks.accountRead); await final.verify(); taskSignal()?.throwIfAborted();
        hooks.beforeWrite?.(); commitCandidateImport(cfg, operation.prepared, budget);
        await hooks.point?.("after-replace");
        return finish(cfg, command, hooks);
    });
}
/** 读取完整封存草稿；stale仍显示历史，GET不生成新计划、不检查批准、不导入。 */
export async function inspectCandidates(cfg: ProjectConfig, id: string) {
    const loaded = readCandidateBundle(cfg.output, id);
    if (loaded.bundle.projectId !== projectIdentity(cfg)) throw new Error("candidate-bundle-project-mismatch");
    let freshness = "stale";
    try { const captured = await current(cfg, loaded.bundle); await captured.verify(); freshness = "current"; } catch { /* 原始材料与失败仍保留。 */ }
    return { status: loaded.review ? loaded.review.decision === "accept" ? "approved-for-candidate-import" : "rejected" : "pending-independent-review", freshness, ...loaded, execution: "read-only-no-import" };
}
