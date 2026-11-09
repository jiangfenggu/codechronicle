/**
 * 候选导入单账本提交器。prepared/原字节保留，只有原生candidateImports是提交权威。
 * 不调用普通save入口放宽其回执保护；在项目锁内同步核对历史并只追加精确候选+一条导入回执。
 */
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { hash, safeJoin } from "./paths";
import { projectIdentity } from "./identity";
import { assertWritableStorage } from "./storage-compatibility";
import { bindEvidence, parseKnowledgeLedger, knowledgeId } from "./domain-store";
import { bindExperience, parseExperienceLedger, experienceId } from "./experience-store";
import { candidateImportHash } from "./candidate-import-record";
import { evolutionExact } from "./evolution-validation";
import { candidateDigest, parseCandidateImportCommand } from "./candidate-validation";
import { candidateJson, candidateOperationDirectory, candidateWrite, readCandidateBundle } from "./candidate-store";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory } from "./evolution-governance-store";
import type { CandidateBundle, CandidateImportCommand, CandidatePrepared, CandidateReview } from "./candidate-types";
import type { MemoryCandidateImport, ProjectConfig, ProjectIndex, MaintenanceKind } from "./types";
export const candidateLedgerPath = (kind: MaintenanceKind) => kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
export function parseCandidateLedger(raw: unknown, kind: MaintenanceKind, project: string) { return kind === "knowledge" ? parseKnowledgeLedger(raw, project) : parseExperienceLedger(raw, project); }
export function readCandidateLedger(cfg: ProjectConfig, kind: MaintenanceKind, budget = new EvolutionGovernanceBudget()) {
    const file = candidateJson(cfg.output, candidateLedgerPath(kind), budget, 8000000);
    if (!file) throw new Error("candidate-target-ledger-missing");
    const ledger = parseCandidateLedger(file.value, kind, projectIdentity(cfg));
    return { ...file, ledger };
}

/** 原生锚点+固定提交时间只构造一次。测试hook之后重试复用prepared，不产生不同候选时间。 */
export function compileCandidateImport(cfg: ProjectConfig, index: ProjectIndex, bundle: CandidateBundle, review: CandidateReview, command: CandidateImportCommand, budget = new EvolutionGovernanceBudget()): CandidatePrepared {
    const source = readCandidateLedger(cfg, command.kind, budget);
    if (source.ledger.version !== 3 || source.hash !== bundle.targetLedgerHash) throw new Error("candidate-ledger-changed-or-not-v3");
    if (review.decision !== "accept" || review.reviewHash !== command.reviewHash || bundle.bundleHash !== command.planHash || command.bundleId !== bundle.bundleId || command.kind !== bundle.request.kind || command.projectId !== bundle.projectId) throw new Error("candidate-import-approval-mismatch");
    const createdAt = new Date().toISOString(), additions = bundle.request.drafts.map(draft => {
        const id = "statement" in draft ? knowledgeId(draft) : experienceId(draft);
        if (source.ledger.revisions.some(row => row.id === id || ("statement" in row ? knowledgeId(row) : experienceId(row)) === id)) throw new Error("candidate-id-already-owned");
        const common = { id, revision: 1, decision: "candidate" as const, origin: bundle.origin === "model-draft" ? "model" as const : "human" as const, rationale: bundle.origin === "model-draft" ? "模型草稿经独立导入检查；仍待原生人审接受。" : "独立人类草稿经导入检查；仍待原生人审接受。", createdAt, lifecycle: "active" as const };
        return "statement" in draft ? { ...draft, ...common, anchors: bindEvidence(index, draft.evidence) } : { ...draft, ...common, project: bundle.projectId, ...bindExperience(draft, index, cfg) };
    });
    const receiptBody: Omit<MemoryCandidateImport, "recordHash"> = { version: 1, operationId: command.operationId, projectId: command.projectId, kind: command.kind,
        sourceTriggerId: bundle.request.sourceTriggerId, sourceAcceptedHash: bundle.request.sourceAcceptedHash, sourceResultHash: bundle.request.sourceResultHash,
        draftBundleHash: bundle.bundleHash, reviewHash: review.reviewHash, planHash: command.planHash, expectedLedgerHash: source.hash,
        outputRevisions: additions.map(row => `${command.kind === "knowledge" ? "K" : "X"}:${row.id}:1`), outputRecordHashes: additions.map(candidateDigest) };
    const receipt = { ...receiptBody, recordHash: candidateImportHash(receiptBody) };
    const target = parseCandidateLedger({ ...source.ledger, revisions: [...source.ledger.revisions, ...additions], candidateImports: [...source.ledger.candidateImports!, receipt] }, command.kind, command.projectId);
    const text = JSON.stringify(target);
    if (Buffer.byteLength(text) > 8000000) throw new Error("candidate-ledger-output-budget");
    return { version: 1, kind: "candidate-import-prepared", command, commandHash: candidateDigest(command), sourceHash: source.hash, targetHash: hash(text), createdAt, additions, receipt };
}

/** 有界只读prepared证明。重算完整目标账本，检查正文与封存草稿相同；不信任“targetHash”自述。 */
export function readCandidateOperation(root: string, operationId: string, budget = new EvolutionGovernanceBudget()) {
    const dir = candidateOperationDirectory(operationId), names = listEvolutionGovernanceDirectory(root, dir, budget, "file", 4);
    if (!names.length) return null;
    if (names.some(n => !["command.json", "source-ledger.json", "prepared.json", "result.json"].includes(n))) throw new Error("candidate-operation-layout");
    const commandFile = candidateJson(root, `${dir}/command.json`, budget, 16000);
    if (!commandFile) throw new Error("candidate-operation-command-missing");
    const originalCommand = parseCandidateImportCommand(commandFile.value);
    if (originalCommand.operationId !== operationId) throw new Error("candidate-operation-command-id");
    const raw = candidateJson(root, `${dir}/prepared.json`, budget, 4000000), source = candidateJson(root, `${dir}/source-ledger.json`, budget, 8000000);
    if (!raw) { if (names.includes("result.json")) throw new Error("candidate-result-without-prepared"); return { status: "incomplete", command: originalCommand, prepared: null, source, result: null }; }
    const p = evolutionExact(raw.value, "version,kind,command,commandHash,sourceHash,targetHash,createdAt,additions,receipt"), command = parseCandidateImportCommand(p.command);
    if (p.version !== 1 || p.kind !== "candidate-import-prepared" || candidateDigest(command) !== candidateDigest(originalCommand) || command.operationId !== operationId || p.commandHash !== candidateDigest(command) || !source || p.sourceHash !== source.hash || typeof p.createdAt !== "string" || !Number.isFinite(Date.parse(p.createdAt)) || !Array.isArray(p.additions)) throw new Error("candidate-prepared-invalid");
    const prepared = p as unknown as CandidatePrepared, sourceLedger = parseCandidateLedger(source.value, command.kind, command.projectId);
    if (sourceLedger.version !== 3) throw new Error("candidate-prepared-source-version");
    const { bundle, review } = readCandidateBundle(root, command.bundleId, budget);
    if (!review || review.decision !== "accept" || review.reviewHash !== command.reviewHash || bundle.bundleHash !== command.planHash || bundle.targetLedgerHash !== source.hash || bundle.projectId !== command.projectId || bundle.request.kind !== command.kind || prepared.additions.length !== bundle.request.drafts.length) throw new Error("candidate-prepared-approval");
    for (const [i, row] of prepared.additions.entries()) {
        const draft = bundle.request.drafts[i]!, expectedId = "statement" in draft ? knowledgeId(draft) : experienceId(draft);
        const common = ["id", "revision", "decision", "origin", "rationale", "createdAt", "anchors", "lifecycle", ...("statement" in draft ? [] : ["project", "eventAnchors"])];
        if (Object.keys(row).some(key => ![...Object.keys(draft), ...common].includes(key)) || row.id !== expectedId || row.revision !== 1 || row.decision !== "candidate" || row.origin !== (bundle.origin === "model-draft" ? "model" : "human") || row.createdAt !== prepared.createdAt || row.lifecycle !== "active" || sourceLedger.revisions.some(r => r.id === row.id) || Object.entries(draft).some(([key, v]) => candidateDigest(row[key as keyof typeof row]) !== candidateDigest(v))) throw new Error("candidate-prepared-draft-mismatch");
        for (const anchor of row.anchors) {
            const file = bundle.evidence.files.find(f => f.reference === anchor.evidence), commit = bundle.evidence.commits.find(c => c.reference === anchor.evidence);
            if (!file && !commit) throw new Error("candidate-prepared-anchor-unread");
            // F指纹还含文件mode，由捕获时的原生bindEvidence构造；完整输出摘要及提交前复核绑定该值。
            if (file && anchor.fingerprint !== candidateDigest([file.hash, file.mode ?? undefined])) throw new Error("candidate-prepared-file-anchor");
            if (commit && anchor.fingerprint !== commit.hash) throw new Error("candidate-prepared-commit-anchor");
        }
        if ("eventAnchors" in row && row.eventAnchors.some(a => bundle.evidence.events.find(e => e.reference === a.id)?.hash !== a.fingerprint)) throw new Error("candidate-prepared-event-anchor");
    }
    const receipt = prepared.receipt;
    if (receipt.operationId !== operationId || receipt.projectId !== command.projectId || receipt.kind !== command.kind || receipt.sourceTriggerId !== bundle.request.sourceTriggerId || receipt.sourceAcceptedHash !== bundle.request.sourceAcceptedHash || receipt.sourceResultHash !== bundle.request.sourceResultHash || receipt.draftBundleHash !== bundle.bundleHash || receipt.reviewHash !== review.reviewHash || receipt.planHash !== command.planHash || receipt.expectedLedgerHash !== source.hash || candidateDigest(receipt.outputRecordHashes) !== candidateDigest(prepared.additions.map(candidateDigest))) throw new Error("candidate-prepared-receipt-binding");
    const target = parseCandidateLedger({ ...sourceLedger, revisions: [...sourceLedger.revisions, ...prepared.additions], candidateImports: [...sourceLedger.candidateImports!, receipt] }, command.kind, command.projectId);
    if (hash(JSON.stringify(target)) !== prepared.targetHash) throw new Error("candidate-prepared-target-hash");
    const result = candidateJson(root, `${dir}/result.json`, budget, 16000);
    if (result) {
        const r = evolutionExact(result.value, "version,kind,operationId,projectId,preparedHash,receiptHash,status");
        if (r.version !== 1 || r.kind !== "candidate-import-result" || r.operationId !== operationId || r.projectId !== command.projectId || r.preparedHash !== raw.hash || r.receiptHash !== receipt.recordHash || r.status !== "committed") throw new Error("candidate-import-result-invalid");
    }
    return { status: "prepared", command, prepared, preparedHash: raw.hash, source, target, result };
}

/** 调用者持项目锁；原生权威一次替换。只有本函数能够追加新的candidateImports。 */
export function commitCandidateImport(cfg: ProjectConfig, prepared: CandidatePrepared, budget = new EvolutionGovernanceBudget()): void {
    assertWritableStorage(cfg.output, prepared.command.projectId);
    const operation = readCandidateOperation(cfg.output, prepared.command.operationId, budget);
    if (!operation?.prepared || candidateDigest(operation.prepared) !== candidateDigest(prepared) || !operation.target) throw new Error("candidate-commit-prepared-missing");
    const source = readCandidateLedger(cfg, prepared.command.kind, budget);
    if (source.hash !== prepared.sourceHash || projectIdentity(cfg) !== prepared.command.projectId) throw new Error("candidate-commit-source-changed");
    const text = JSON.stringify(operation.target), file = safeJoin(cfg.output, candidateLedgerPath(prepared.command.kind)), temporary = `${file}.${randomUUID()}.tmp`;
    const stat = fs.lstatSync(file);
    if (stat.nlink !== 1 || !stat.isFile() || hash(text) !== prepared.targetHash || Buffer.byteLength(text) > 8000000) throw new Error("candidate-commit-target-invalid");
    const fd = fs.openSync(temporary, "wx", stat.mode & 0o777);
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (readCandidateLedger(cfg, prepared.command.kind, budget).hash !== prepared.sourceHash) throw new Error("candidate-commit-race");
    fs.renameSync(temporary, safeJoin(cfg.output, candidateLedgerPath(prepared.command.kind)));
}
/** 保存原字节，不规范化源账本；失败留下孤立source，重试只接受相同原字节。 */
export function saveCandidatePrepared(cfg: ProjectConfig, prepared: CandidatePrepared, budget = new EvolutionGovernanceBudget()) {
    const dir = candidateOperationDirectory(prepared.command.operationId), source = readCandidateLedger(cfg, prepared.command.kind, budget);
    if (source.hash !== prepared.sourceHash) throw new Error("candidate-prepare-source-changed");
    fs.mkdirSync(safeJoin(cfg.output, dir), { recursive: true });
    const oldCommand = candidateJson(cfg.output, `${dir}/command.json`, budget, 16000);
    if (oldCommand && candidateDigest(parseCandidateImportCommand(oldCommand.value)) !== candidateDigest(prepared.command)) throw new Error("candidate-command-already-bound");
    if (!oldCommand) candidateWrite(cfg.output, `${dir}/command.json`, prepared.command, 16000);
    const existing = candidateJson(cfg.output, `${dir}/source-ledger.json`, budget, 8000000);
    if (existing && !existing.bytes.equals(source.bytes)) throw new Error("candidate-source-backup-conflict");
    if (!existing) {
        const fd = fs.openSync(safeJoin(cfg.output, `${dir}/source-ledger.json`), "wx", 0o600);
        try { fs.writeFileSync(fd, source.bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    candidateWrite(cfg.output, `${dir}/prepared.json`, prepared, 4000000);
    return readCandidateOperation(cfg.output, prepared.command.operationId, budget)!;
}
