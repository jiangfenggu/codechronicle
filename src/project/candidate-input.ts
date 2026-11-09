/**
 * 候选草稿原生取证：只读当前来源和明确白名单，不执行源码/模型，不改写旧触发输入。
 * 触发证明提交范围；本次source快照独立证明当前账本/事件，允许先K后X各自明确计划。
 */
import * as path from "node:path";
import * as fs from "node:fs";
import { readCacheFile } from "./cache-storage";
import { hash } from "./paths";
import { taskSignal } from "../cancellation";
import { readTriggerInput } from "./commit-trigger-input";
import { loadTrigger, loadTriggerTarget, TriggerReadBudget } from "./commit-trigger-store";
import { evolutionBasis, evolutionProtocolHash } from "./evolution-input";
import { bindEvidence, knowledgeId, latestKnowledge } from "./domain-store";
import { bindExperience, experienceId } from "./experience-store";
import { maintenanceScope } from "./memory-maintenance";
import { candidateBundleHash, candidateDigest, parseCandidateBundle, parseCandidateRequest, parseCandidateSelection } from "./candidate-validation";
import type { CandidateBundle, CandidateEvidence } from "./candidate-types";
import type { GenerationProvenance } from "./generation-types";
import type { ProjectConfig } from "./types";
export function candidateProtocolHash(accountRead?: (bytes: number) => void) {
    return candidateDigest(["candidate-import-v1", evolutionProtocolHash(accountRead), ["candidate-types", "candidate-input", "candidate-validation", "candidate-store", "candidate-import", "candidate-service", "candidate-import-record", "trigger-generation", "commit-trigger-store"].map(name => { const file = name + path.extname(__filename); accountRead?.(fs.statSync(path.join(__dirname, file)).size); return [name, readCacheFile(__dirname, file, 2000000).hash]; })]);
}
/** 预算委托同时覆盖原生快照与触发读取；实际证据字节另列，不把完整快照IO估算成正文用量。 */
export async function captureCandidateSource(cfg: ProjectConfig, raw: unknown, accountRead?: (bytes: number) => void) {
    const request = parseCandidateSelection(raw);
    let bytes = 0;
    const account = (size: number) => { accountRead?.(size); taskSignal()?.throwIfAborted(); if ((bytes += size) > request.budget.maxInputBytes) throw new Error("candidate-native-input-budget"); };
    const budget = new TriggerReadBudget(account), trigger = loadTrigger(cfg.output, request.sourceTriggerId, budget);
    if (trigger.status !== "complete" || trigger.acceptedHash !== request.sourceAcceptedHash || trigger.resultHash !== request.sourceResultHash || trigger.accepted.projectId !== request.projectId || trigger.accepted.repository !== request.repository) throw new Error("candidate-trigger-not-complete-or-mismatched");
    const state = loadTriggerTarget(cfg.output, request.repository, trigger.accepted.targetRef, budget);
    if (!state || state.activeGenerationId !== (trigger.accepted.generationId ?? null)) throw new Error("candidate-trigger-historical-generation");
    const source = await readTriggerInput(cfg, trigger.accepted, trigger.accepted.predecessorSHA, account), read = source.read;
    // 仅原始源码/索引/策略需与触发相同。K/X新候选不会倒写旧触发；当前账本由下面的新快照绑定。
    if (Object.entries(source.baseline).some(([key, value]) => trigger.accepted[key as keyof typeof trigger.accepted] !== value) || trigger.accepted.input.protocolHash !== read.input.protocolHash || trigger.accepted.input.configurationHash !== read.input.configurationHash) throw new Error("candidate-trigger-source-stale");
    const ledger = request.kind === "knowledge" ? read.knowledge : read.experience;
    if (ledger.version !== 3) throw new Error("candidate-import-requires-v3");
    const ledgerPath = request.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", targetLedgerHash = read.snapshot.files.get(ledgerPath)?.sha256;
    if (!targetLedgerHash) throw new Error("candidate-target-ledger-missing");
    const evidence: CandidateEvidence = { files: [], commits: [], events: [], artifacts: [], relations: [] };
    let evidenceBytes = 0;
    const take = (size: number) => { if ((evidenceBytes += size) > request.budget.maxEvidenceBytes) throw new Error("candidate-evidence-byte-budget"); };
    for (const reference of request.evidenceReferences) {
        if (reference.startsWith("F:")) {
            const file = read.index.files.find(f => `F:${f.id}` === reference && f.repo === request.repository);
            if (!file || file.truncated) throw new Error("candidate-source-not-indexed-or-incomplete");
            take(Buffer.byteLength(file.text)); evidence.files.push({ reference, hash: file.hash, mode: file.mode ?? null, text: file.text, lines: file.text.split(/\r?\n/).length });
        } else {
            const commit = read.index.history[request.repository]?.entries.find(c => `C:${request.repository}:${c.sha}` === reference);
            if (!commit) throw new Error("candidate-commit-not-indexed");
            take(Buffer.byteLength(JSON.stringify(commit))); evidence.commits.push({ reference, hash: candidateDigest(commit), record: commit });
        }
    }
    for (const reference of request.eventReferences) {
        const event = read.allEvents.find(e => e.id === reference);
        if (!event || event.repositories.some(repo => repo !== request.repository) || event.evidence.some(ref => !request.evidenceReferences.includes(ref))) throw new Error("candidate-event-scope-or-evidence-invalid");
        take(Buffer.byteLength(JSON.stringify(event))); evidence.events.push({ reference, hash: candidateDigest(event), record: event });
        if (event.artifact && !evidence.artifacts.some(a => a.path === event.artifact!.path)) {
            const body = read.snapshot.read(event.artifact.path, 16000000);
            if (!body || hash(body) !== event.artifact.hash) throw new Error("candidate-event-artifact-stale");
            take(body.length); evidence.artifacts.push({ path: event.artifact.path, hash: event.artifact.hash, bytes: body.length });
        }
        if (event.kind === "commit" && !evidence.commits.some(c => c.reference === event.source)) throw new Error("candidate-commit-event-not-read");
    }
    const nativeBody = { ...read.input, files: [...read.snapshot.files.values()].sort((a, b) => a.relative < b.relative ? -1 : 1) };
    const { basisHash: previousBasis, ...body } = nativeBody; void previousBasis;
    const protocolHash = candidateProtocolHash(account);
    read.snapshot.bind("candidate-protocol", protocolHash, () => candidateProtocolHash(account));
    return { request, source: { ...body, basisHash: evolutionBasis(body) }, read, trigger, state, evidence, evidenceBytes, take, targetLedgerHash, protocolHash, verify: async () => {
        await read.snapshot.verify();
        const fresh = loadTrigger(cfg.output, request.sourceTriggerId, budget), target = loadTriggerTarget(cfg.output, request.repository, trigger.accepted.targetRef, budget);
        if (fresh.integrityHash !== trigger.integrityHash || target?.activeGenerationId !== state.activeGenerationId) throw new Error("candidate-trigger-changed");
    } };
}

/** 人类候选使用共用取证结果后再检查正文；生成取证无需伪造空草稿。 */
export async function captureCandidate(cfg: ProjectConfig, raw: unknown, bundleId: string, createdAt: string, generation?: GenerationProvenance, accountRead?: (bytes: number) => void) {
    const request = parseCandidateRequest(raw), { drafts, ...selection } = request; void drafts;
    const captured = await captureCandidateSource(cfg, selection, accountRead);
    const { read, trigger, state, evidence, take, targetLedgerHash, protocolHash } = captured;
    const ledger = request.kind === "knowledge" ? read.knowledge : read.experience;
    const existing = new Set(ledger.revisions.flatMap(row => [row.id, "statement" in row ? knowledgeId(row) : experienceId(row)]));
    for (const draft of request.drafts) if (existing.has("statement" in draft ? knowledgeId(draft) : experienceId(draft))) throw new Error("candidate-id-already-owned");
    const knowledge = new Map(latestKnowledge(read.knowledge).map(row => [row.id, row]));
    for (const draft of request.drafts) {
        if ("statement" in draft) {
            bindEvidence(read.index, draft.evidence);
            for (const id of [...draft.supersedes ?? [], ...draft.conflicts ?? []]) {
                const row = knowledge.get(id);
                if (!row || maintenanceScope("knowledge", row).some(repo => repo !== request.repository) || row.kind !== draft.kind || (row.applicability ?? "current") !== (draft.applicability ?? "current")) throw new Error("candidate-relation-target-invalid");
                if (!evidence.relations.some(r => r.reference === `K:${row.id}:${row.revision}`)) { take(Buffer.byteLength(JSON.stringify(row))); evidence.relations.push({ reference: `K:${row.id}:${row.revision}`, hash: candidateDigest(row), record: row }); }
            }
        } else {
            read.snapshot.accountNativeReads((read.snapshot.files.get("knowledge/engineering-events.json")?.bytes ?? 0) + evidence.artifacts.reduce((n, a) => n + a.bytes, 0) + 4096);
            bindExperience(draft, read.index, cfg);
        }
    }
    const bundleBody: Omit<CandidateBundle, "bundleHash"> = { version: generation ? 2 : 1, kind: "candidate-bundle", bundleId, projectId: request.projectId, createdAt, origin: generation ? "model-draft" : "human-draft", ...(generation ? { generation } : {}), request,
        protocolHash, source: captured.source, triggerIntegrityHash: trigger.integrityHash, generationId: state.activeGenerationId, targetLedgerHash, evidence,
        coverage: { evidenceBytes: captured.evidenceBytes + evidence.relations.reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r.record)), 0), draftBytes: Buffer.byteLength(JSON.stringify(request.drafts)), truncatedCommits: evidence.commits.filter(c => c.record.truncated).map(c => c.reference), triggerCoverage: (trigger.analysis as { coverage: unknown }).coverage,
            limitations: [generation ? "模型草稿仍需独立检查与原生人审，来源不授予接受资格。" : "人类提供的新草稿仍是待审核候选，导入不接受业务结论。", "提交事件不证明测试、合入其他分支或部署。", "C证据的截断仍保留；当前实现必须引用当前F。"] } };
    const bundle = parseCandidateBundle({ ...bundleBody, bundleHash: candidateBundleHash(bundleBody) });
    return { bundle, read, trigger, verify: captured.verify };
}
