/** unknown输入白名单、原生草稿解析与摘要。系统字段不能随正文进入候选。 */
import { hash, relativePath } from "./paths";
import { evolutionExact, parseEvolutionInput } from "./evolution-validation";
import { parseKnowledgeDraft, knowledgeId } from "./domain-store";
import { parseExperienceDraft, experienceId } from "./experience-store";
import { parseEventLedger } from "./events";
import { parseKnowledgeLedger } from "./domain-store";
import type { CandidateBundle, CandidateImportCommand, CandidateSelection, CandidateRequest, CandidateReview } from "./candidate-types";
export const candidateDigest = (value: unknown) => hash(JSON.stringify(value));
export const candidateSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const candidateId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const project = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v);
const utc = (v: unknown): v is string => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
function refs(value: unknown, test: (v: string) => boolean, maximum: number): string[] {
    if (!Array.isArray(value) || value.length > maximum || value.some(v => typeof v !== "string" || !test(v)) || new Set(value).size !== value.length) throw new Error("candidate-reference-list-invalid");
    return value as string[];
}
export function parseCandidateSelection(raw: unknown): CandidateSelection {
    const r = evolutionExact(raw, "version,projectId,kind,repository,sourceTriggerId,sourceAcceptedHash,sourceResultHash,evidenceReferences,eventReferences,budget");
    if (r.version !== 1 || !project(r.projectId) || !["knowledge", "experience"].includes(String(r.kind)) || typeof r.repository !== "string" || !r.repository || /[\\/:\x00-\x1f]/.test(r.repository) || ![r.sourceTriggerId, r.sourceAcceptedHash, r.sourceResultHash].every(candidateSha)) throw new Error("candidate-request-identity-invalid");
    relativePath(r.repository);
    const evidenceReferences = refs(r.evidenceReferences, v => v.startsWith(`F:${r.repository}/`) || new RegExp(`^C:${String(r.repository).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:(?:[a-f0-9]{40}|[a-f0-9]{64})$`).test(v), 200);
    for (const ref of evidenceReferences) if (ref.startsWith("F:")) relativePath(ref.slice(2));
    const eventReferences = refs(r.eventReferences, v => /^E:[a-f0-9]{32}$/.test(v), 100);
    const b = evolutionExact(r.budget, "maxEntries,maxEvidenceBytes,maxDraftBytes,maxInputBytes");
    for (const [key, min, max] of [["maxEntries", 1, 20], ["maxEvidenceBytes", 1024, 16000000], ["maxDraftBytes", 1024, 1000000], ["maxInputBytes", 4096, 128000000]] as const) if (!Number.isSafeInteger(b[key]) || Number(b[key]) < min || Number(b[key]) > max) throw new Error("candidate-request-budget-invalid");
    if (!evidenceReferences.length) throw new Error("candidate-evidence-required");
    return { ...r, evidenceReferences, eventReferences, budget: b } as unknown as CandidateSelection;
}
export function parseCandidateRequest(raw: unknown): CandidateRequest {
    const rawRequest = evolutionExact(raw, "version,projectId,kind,repository,sourceTriggerId,sourceAcceptedHash,sourceResultHash,evidenceReferences,eventReferences,drafts,budget");
    const { drafts: rawDrafts, ...selection } = rawRequest;
    const r = { ...rawRequest, ...parseCandidateSelection(selection), drafts: rawDrafts }, b = r.budget;
    const { evidenceReferences, eventReferences } = r;
    if (!evidenceReferences.length || !Array.isArray(r.drafts) || !r.drafts.length || r.drafts.length > Number(b.maxEntries)) throw new Error("candidate-draft-count-invalid");
    const ids = new Set<string>();
    const drafts = r.drafts.map(rawDraft => {
        if (!rawDraft || typeof rawDraft !== "object" || Array.isArray(rawDraft)) throw new Error("candidate-draft-invalid");
        const value = rawDraft as Record<string, unknown>;
        const allowed = r.kind === "knowledge" ? ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "scenarioRule"] : ["title", "problem", "solution", "conditions", "contraindications", "repositories", "sourceEvents", "evidence", "scenarioRule"];
        if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("candidate-draft-system-or-unknown-field");
        const draft = r.kind === "knowledge" ? parseKnowledgeDraft(value) : parseExperienceDraft(value);
        if (draft.scenarioRule?.mode === "scope-only" || draft.evidence.some(e => !evidenceReferences.includes(e))) throw new Error("candidate-draft-unauthorized-rule-or-evidence");
        if ("repositories" in draft && (draft.repositories.length !== 1 || draft.repositories[0] !== r.repository || draft.sourceEvents.some(e => !eventReferences.includes(e)))) throw new Error("candidate-draft-event-or-scope-invalid");
        if (!("applicability" in draft && draft.applicability === "historical") && !draft.evidence.some(e => e.startsWith("F:"))) throw new Error("candidate-current-draft-needs-source");
        const id = "statement" in draft ? knowledgeId(draft) : experienceId(draft);
        if (ids.has(id)) throw new Error("candidate-duplicate-id"); ids.add(id);
        return draft;
    });
    if (Buffer.byteLength(JSON.stringify(drafts)) > Number(b.maxDraftBytes)) throw new Error("candidate-draft-byte-budget");
    return { ...r, evidenceReferences, eventReferences, drafts, budget: b } as unknown as CandidateRequest;
}
export function candidateBundleHash(value: Omit<CandidateBundle, "bundleHash">) { return candidateDigest(value); }
export function parseCandidateBundle(raw: unknown): CandidateBundle {
    const b = evolutionExact(raw, "version,kind,bundleId,projectId,createdAt,origin,request,protocolHash,source,triggerIntegrityHash,generationId,targetLedgerHash,evidence,coverage,bundleHash" + (raw && typeof raw === "object" && (raw as {version?:unknown}).version === 2 ? ",generation" : ""));
    const request = parseCandidateRequest(b.request), source = parseEvolutionInput(b.source);
    if (![1, 2].includes(Number(b.version)) || b.kind !== "candidate-bundle" || !candidateId(b.bundleId) || b.projectId !== request.projectId || source.projectId !== request.projectId || source.options.scope !== request.repository || !utc(b.createdAt) || (b.version === 1 ? b.origin !== "human-draft" : b.origin !== "model-draft") || ![b.protocolHash, b.triggerIntegrityHash, b.targetLedgerHash, b.bundleHash].every(candidateSha) || b.generationId !== null && !candidateSha(b.generationId) || candidateDigest(request) !== candidateDigest(b.request)) throw new Error("candidate-bundle-invalid");
    if (b.version === 2) {
        const g = evolutionExact(b.generation, "runId,inputHash,attemptHash,receiptHash,outputTextHash,resultHash");
        if (!candidateId(g.runId) || Object.entries(g).some(([k,v]) => k !== "runId" && !candidateSha(v))) throw new Error("candidate-model-provenance-invalid");
    }
    const evidence = validateCandidateEvidence(request, b.evidence);
    const coverage = evolutionExact(b.coverage, "evidenceBytes,draftBytes,truncatedCommits,triggerCoverage,limitations");
    if (!Number.isSafeInteger(coverage.evidenceBytes) || Number(coverage.evidenceBytes) > request.budget.maxEvidenceBytes || Number(coverage.evidenceBytes) < 0 || coverage.draftBytes !== Buffer.byteLength(JSON.stringify(request.drafts)) || !Array.isArray(coverage.truncatedCommits) || !Array.isArray(coverage.limitations)) throw new Error("candidate-coverage-invalid");
    const e = evidence as unknown as CandidateBundle["evidence"];
    const measured = e.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) + [...e.commits, ...e.events, ...e.relations].reduce((n, v) => n + Buffer.byteLength(JSON.stringify(v.record)), 0) + e.artifacts.reduce((n, a) => n + a.bytes, 0);
    if (coverage.evidenceBytes !== measured || candidateDigest(coverage.truncatedCommits) !== candidateDigest(e.commits.filter(c => c.record.truncated).map(c => c.reference)) || new Set(e.artifacts.map(a => a.path)).size !== e.artifacts.length || e.events.some(event => event.record.artifact && !e.artifacts.some(a => a.path === event.record.artifact!.path && a.hash === event.record.artifact!.hash))) throw new Error("candidate-coverage-proof-mismatch");
    const { bundleHash, ...body } = b;
    if (bundleHash !== candidateBundleHash(body as unknown as Omit<CandidateBundle, "bundleHash">)) throw new Error("candidate-bundle-hash");
    return raw as CandidateBundle;
}
/** 人类/模型取证共用的完整证据校验，既不要求伪造草稿，也不授予正文权限。 */
export function validateCandidateEvidence(request: CandidateSelection, rawEvidence: unknown) {
    const evidence = evolutionExact(rawEvidence, "files,commits,events,artifacts,relations"), seen = new Set<string>();
    for (const key of ["files", "commits", "events", "artifacts", "relations"]) if (!Array.isArray(evidence[key]) || (evidence[key] as unknown[]).length > 200) throw new Error("candidate-evidence-invalid");
    for (const rawFile of evidence.files as unknown[]) {
        const f = evolutionExact(rawFile, "reference,hash,mode,text,lines");
        if (f.mode !== null && (!Number.isSafeInteger(f.mode) || Number(f.mode) < 0 || Number(f.mode) > 0o777) || typeof f.reference !== "string" || !f.reference.startsWith(`F:${request.repository}/`) || !request.evidenceReferences.includes(f.reference) || seen.has(f.reference) || typeof f.text !== "string" || f.hash !== hash(f.text) || f.lines !== f.text.split(/\r?\n/).length) throw new Error("candidate-file-proof-invalid"); seen.add(f.reference);
    }
    for (const rawCommit of evidence.commits as unknown[]) {
        const c = evolutionExact(rawCommit, "reference,hash,record");
        const commit = evolutionExact(c.record, "sha,parents,date,subject,body,files,diff,truncated");
        if (typeof commit.sha !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit.sha) || !Array.isArray(commit.parents) || commit.parents.some(p => typeof p !== "string" || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(p)) || typeof commit.date !== "string" || !Number.isFinite(Date.parse(commit.date)) || typeof commit.subject !== "string" || typeof commit.body !== "string" || typeof commit.diff !== "string" || typeof commit.truncated !== "boolean" || !Array.isArray(commit.files)) throw new Error("candidate-commit-record-invalid");
        for (const rawFile of commit.files) { const f = evolutionExact(rawFile, rawFile && typeof rawFile === "object" && Object.hasOwn(rawFile, "previousPath") ? "status,path,previousPath" : "status,path"); if (typeof f.path !== "string" || typeof f.status !== "string") throw new Error("candidate-commit-path-invalid"); relativePath(f.path); if (f.previousPath !== undefined) { if (typeof f.previousPath !== "string") throw new Error("candidate-commit-path-invalid"); relativePath(f.previousPath); } }
        if (typeof c.reference !== "string" || !request.evidenceReferences.includes(c.reference) || seen.has(c.reference) || !c.record || typeof c.record !== "object" || c.reference !== `C:${request.repository}:${(c.record as { sha?: unknown }).sha}` || c.hash !== candidateDigest(c.record)) throw new Error("candidate-commit-proof-invalid"); seen.add(c.reference);
    }
    for (const rawEvent of evidence.events as unknown[]) {
        const e = evolutionExact(rawEvent, "reference,hash,record"), records = parseEventLedger({ version: 1, events: [e.record] }, request.projectId);
        if (e.reference !== records[0]!.id || !request.eventReferences.includes(records[0]!.id) || seen.has(records[0]!.id) || e.hash !== candidateDigest(e.record) || records[0]!.repositories.some(r => r !== request.repository)) throw new Error("candidate-event-proof-invalid"); seen.add(records[0]!.id);
    }
    if ([...request.evidenceReferences, ...request.eventReferences].some(ref => !seen.has(ref))) throw new Error("candidate-evidence-coverage-incomplete");
    for (const rawRelation of evidence.relations as unknown[]) {
        const relation = evolutionExact(rawRelation, "reference,hash,record");
        const row = relation.record as Record<string, unknown>;
        if (!row || typeof row !== "object" || relation.reference !== `K:${row.id}:${row.revision}` || relation.hash !== candidateDigest(row)) throw new Error("candidate-relation-proof-invalid");
        const { operationId, ...original } = row; void operationId;
        parseKnowledgeLedger({ version: 3, revisions: [{ ...original, revision: 1, lifecycle: row.lifecycle ?? "active" }], appliedOperations: [], candidateImports: [] }, request.projectId);
    }
    for (const rawArtifact of evidence.artifacts as unknown[]) {
        const a = evolutionExact(rawArtifact, "path,hash,bytes");
        if (typeof a.path !== "string" || !candidateSha(a.hash) || !Number.isSafeInteger(a.bytes) || Number(a.bytes) < 0 || Number(a.bytes) > 16000000) throw new Error("candidate-artifact-proof-invalid");
        relativePath(a.path);
        if (!(evidence.events as CandidateBundle["evidence"]["events"]).some(e => e.record.artifact?.path === a.path && e.record.artifact?.hash === a.hash)) throw new Error("candidate-artifact-event-unbound");
    }
    return evidence;
}
export function parseCandidateReview(raw: unknown): CandidateReview {
    const r = evolutionExact(raw, "version,kind,bundleId,bundleHash,projectId,decision,origin,note,operationId,createdAt,reviewHash");
    if (r.version !== 1 || r.kind !== "candidate-review" || !candidateId(r.bundleId) || !candidateSha(r.bundleHash) || !project(r.projectId) || !["accept", "reject"].includes(String(r.decision)) || r.origin !== "human" || typeof r.note !== "string" || !r.note.trim() || r.note.length > 4000 || !candidateId(r.operationId) || !utc(r.createdAt)) throw new Error("candidate-review-invalid");
    const { reviewHash, ...body } = r; if (reviewHash !== candidateDigest(body)) throw new Error("candidate-review-hash"); return raw as CandidateReview;
}
export function parseCandidateImportCommand(raw: unknown): CandidateImportCommand {
    const c = evolutionExact(raw, "version,projectId,kind,bundleId,planHash,reviewHash,operationId");
    if (c.version !== 1 || !project(c.projectId) || !["knowledge", "experience"].includes(String(c.kind)) || !candidateId(c.bundleId) || ![c.planHash, c.reviewHash].every(candidateSha) || !candidateId(c.operationId)) throw new Error("candidate-import-command-invalid");
    return raw as CandidateImportCommand;
}
