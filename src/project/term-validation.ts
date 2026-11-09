/** 严格术语格式与纯提取逻辑。as 不能验证磁盘 JSON，所有跨字段和区间都在运行时核对。 */
import { hash } from "./paths";
import { evolutionExact, parseEvolutionInput } from "./evolution-validation";
import { evolutionGovernanceHash as digest, governanceId } from "./evolution-governance-validation";
import { evolutionDirectory } from "./evolution-store";
import type { TermRequest, TermOccurrence, TermSource, TermCandidate, TermBundle, TermDraftInput, TermReviseInput, TermReviewInput, TermRevision, TermLedger } from "./term-types";
export const TERM_LIMITS = Object.freeze({ ledgerBytes: 8000000, entries: 2000, revisions: 10000, operations: 10000, sources: 200, candidates: 2000, occurrences: 10000, forms: 8, draftOccurrences: 256, bundleBytes: 32000000 });
const sha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const ref = (v: unknown): v is string => typeof v === "string" && /^[KX]:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(v);
const id = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{24}$/.test(v);
const project = (v: unknown) => typeof v === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(v);
const scope = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 128 && !/[\\/:\x00-\x1f]/.test(v);
const language = (v: unknown): v is string => typeof v === "string" && /^[a-z]{2,8}(?:-[a-z0-9]{2,8})*$/.test(v) && v.length <= 35;
const stamp = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v;
/** 拒绝孤立代理项，否则 JSON roundtrip 与 UTF-8 替换字符可能改变原词含义。 */
export function termText(v: unknown, max = 256): v is string { return typeof v === "string" && v.length > 0 && v.length <= max && !/[\x00\x7f]/.test(v) && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(v); }
export const normalizeTerm = (s: string) => s.normalize("NFKC").toLowerCase().trim();
function uniqueStrings(v: unknown, min: number, max: number, test: (s: unknown) => boolean): v is string[] { return Array.isArray(v) && v.length >= min && v.length <= max && v.every(test) && new Set(v).size === v.length; }
function note(v: unknown) { return termText(v, 4000) && !!v.trim(); }
export function parseTermRequest(raw: unknown): TermRequest { const o = evolutionExact(raw, "scope,language,references,phrases"); if (!scope(o.scope) || !language(o.language) || !uniqueStrings(o.references, 1, TERM_LIMITS.sources, ref) || !uniqueStrings(o.phrases, 0, 100, v => termText(v) && !!normalizeTerm(v)))
    throw new Error("术语请求需要单仓库、语言、完整修订白名单和有界原词"); return raw as TermRequest; }
export function parseTermOccurrence(raw: unknown): TermOccurrence { const o = evolutionExact(raw, "reference,recordHash,field,start,end,original,textHash"); if (!ref(o.reference) || !sha(o.recordHash) || typeof o.field !== "string" || !/^(title|statement|problem|solution|rationale|conditions\/[0-9]+|contraindications\/[0-9]+)$/.test(o.field) || !Number.isSafeInteger(o.start) || Number(o.start) < 0 || !Number.isSafeInteger(o.end) || Number(o.end) <= Number(o.start) || Number(o.end) > 1000000 || !termText(o.original) || Number(o.end) - Number(o.start) !== o.original.length || o.textHash !== hash(o.original))
    throw new Error("术语原文区间无效"); return raw as TermOccurrence; }
export const termCandidateId = (request: TermRequest, normalized: string) => digest(["term-candidate-v1", request.scope, request.language, normalized]).slice(0, 32);
export const nativeTermId = (projectId: string, repo: string, lang: string, initial: string) => digest(["term-v1", projectId, repo, lang, initial]).slice(0, 24);
/**
 * 有界词形发现；连续中日韩文字保留整段，不冒充短语分词。人工 phrases 只定位原文中实际存在的子串。
 * JS regex.index/slice 使用 UTF-16 单元，不能用规范化文本的 offset 反查原文。
 */
export function extractTermCandidates(request: TermRequest, sources: TermSource[]): TermCandidate[] {
    const groups = new Map<string, TermOccurrence[]>(), seen = new Set<string>();
    let total = 0;
    const add = (source: TermSource, field: string, text: string, start: number, end: number) => { const original = text.slice(start, end), normalized = normalizeTerm(original); if (!termText(original))
        throw new Error("术语原词长度或Unicode编码超过边界，请缩小原文"); if (!normalized)
        return; const key = JSON.stringify([source.reference, field, start, end]); if (seen.has(key))
        return; seen.add(key); if (++total > TERM_LIMITS.occurrences)
        throw new Error("术语出处超过预算，不发布部分候选"); const entries = groups.get(normalized) ?? []; entries.push({ reference: source.reference, recordHash: source.recordHash, field, start, end, original, textHash: hash(original) }); groups.set(normalized, entries); if (groups.size > TERM_LIMITS.candidates)
        throw new Error("术语候选超过预算"); };
    for (const source of sources)
        for (const { field, text } of source.fields) {
            for (const m of text.matchAll(/[\p{L}\p{N}_]+(?:[-.][\p{L}\p{N}_]+)*/gu))
                add(source, field, text, m.index!, m.index! + m[0].length);
            for (const phrase of request.phrases) {
                let at = 0;
                while ((at = text.indexOf(phrase, at)) !== -1) {
                    add(source, field, text, at, at + phrase.length);
                    at += phrase.length;
                }
            }
        }
    for (const phrase of request.phrases)
        if (!sources.some(source => source.fields.some(field => field.text.includes(phrase))))
            throw new Error("明确短语没有原文出处");
    return [...groups].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([normalized, occurrences]) => ({ id: termCandidateId(request, normalized), normalized, occurrences }));
}
export function parseTermBundle(raw: unknown): TermBundle {
    const o = evolutionExact(raw, "version,kind,analysisId,projectId,createdAt,policyHash,request,input,sources,candidates,coverage,bundleHash"), request = parseTermRequest(o.request), input = parseEvolutionInput(o.input);
    evolutionDirectory(String(o.analysisId));
    if (o.version !== 1 || o.kind !== "term-candidates" || !project(o.projectId) || input.projectId !== o.projectId || !stamp(o.createdAt) || !sha(o.policyHash) || !Array.isArray(o.sources) || o.sources.length !== request.references.length || !Array.isArray(o.candidates))
        throw new Error("术语候选包身份无效");
    const sources: TermSource[] = o.sources.map((value, i) => { const s = evolutionExact(value, "reference,recordHash,repositories,fields"); if (s.reference !== request.references[i] || !sha(s.recordHash) || !uniqueStrings(s.repositories, 1, 1, v => v === request.scope) || !Array.isArray(s.fields) || s.fields.length > 2000)
        throw new Error("术语来源投影无效"); const names = new Set<string>(); for (const value of s.fields) {
        const f = evolutionExact(value, "field,text");
        if (typeof f.field !== "string" || !/^(title|statement|problem|solution|rationale|conditions\/[0-9]+|contraindications\/[0-9]+)$/.test(f.field) || typeof f.text !== "string" || f.text.length > 1000000 || names.has(f.field))
            throw new Error("术语字段原文无效");
        names.add(f.field);
    } return value as TermSource; });
    const actual = extractTermCandidates(request, sources);
    if (digest(actual) !== digest(o.candidates))
        throw new Error("术语候选与原文出处不符");
    const c = evolutionExact(o.coverage, "sources,fields,occurrences,candidates,limitations");
    if (c.sources !== sources.length || c.fields !== sources.reduce((n, s) => n + s.fields.length, 0) || c.occurrences !== actual.reduce((n, c) => n + c.occurrences.length, 0) || c.candidates !== actual.length || !uniqueStrings(c.limitations, 1, 10, v => termText(v, 1000)))
        throw new Error("术语候选覆盖无效");
    const { bundleHash, ...body } = o;
    if (digest(body) !== bundleHash)
        throw new Error("术语候选包摘要不符");
    return raw as TermBundle;
}
export function parseTermDraft(raw: unknown, revision = false): TermDraftInput | TermReviseInput {
    const o = evolutionExact(raw, "analysisId,analysisHash,candidateIds,canonicalForm,note,operationId" + (revision ? ",termId,revision,expectedHash" : ""));
    evolutionDirectory(String(o.analysisId));
    if (!sha(o.analysisHash) || !uniqueStrings(o.candidateIds, 1, TERM_LIMITS.forms, governanceId) || !termText(o.canonicalForm) || normalizeTerm(o.canonicalForm) !== o.canonicalForm || !note(o.note) || !governanceId(o.operationId) || revision && (!id(o.termId) || !Number.isSafeInteger(o.revision) || Number(o.revision) < 1 || !sha(o.expectedHash)))
        throw new Error("术语草稿/修订参数无效");
    return raw as TermDraftInput | TermReviseInput;
}
export function parseTermReview(raw: unknown): TermReviewInput { const o = evolutionExact(raw, "termId,revision,expectedHash,decision,note,operationId"); if (!id(o.termId) || !Number.isSafeInteger(o.revision) || Number(o.revision) < 1 || !sha(o.expectedHash) || !["accept", "reject", "revoke"].includes(String(o.decision)) || !note(o.note) || !governanceId(o.operationId))
    throw new Error("术语审核需要精确最新修订、摘要、理由和稳定ID"); return raw as TermReviewInput; }
export function parseTermLedger(raw: unknown, projectId: string): TermLedger {
    const o = evolutionExact(raw, "version,projectId,revisions,appliedOperations");
    if (o.version !== 1 || o.projectId !== projectId || !project(projectId) || !Array.isArray(o.revisions) || o.revisions.length > TERM_LIMITS.revisions || !Array.isArray(o.appliedOperations) || o.appliedOperations.length > TERM_LIMITS.operations || o.appliedOperations.length !== o.revisions.length || Buffer.byteLength(JSON.stringify(o)) > TERM_LIMITS.ledgerBytes)
        throw new Error("术语账本身份/容量无效");
    const latest = new Map<string, TermRevision>(), byRef = new Map<string, TermRevision>();
    for (const rawRow of o.revisions) {
        const r = evolutionExact(rawRow, "termId,revision,initialForm,canonicalForm,originalForms,language,repositories,sourceOccurrences,analysisId,analysisHash,candidateIds,decision,lifecycle,createdAt,note,previousRef,recordHash");
        if (!id(r.termId) || !termText(r.initialForm) || normalizeTerm(r.initialForm) !== r.initialForm || !termText(r.canonicalForm) || normalizeTerm(r.canonicalForm) !== r.canonicalForm || !language(r.language) || !uniqueStrings(r.repositories, 1, 1, scope) || !uniqueStrings(r.originalForms, 1, 64, v => termText(v)) || !uniqueStrings(r.candidateIds, 1, TERM_LIMITS.forms, governanceId) || !Array.isArray(r.sourceOccurrences) || r.sourceOccurrences.length < 1 || r.sourceOccurrences.length > TERM_LIMITS.draftOccurrences || !sha(r.analysisHash) || !stamp(r.createdAt) || !note(r.note) || !["candidate", "accepted", "rejected", "revoked"].includes(String(r.decision)) || r.lifecycle !== (r.decision === "revoked" ? "revoked" : "active"))
            throw new Error("术语修订字段无效");
        evolutionDirectory(String(r.analysisId));
        for (const occurrence of r.sourceOccurrences)
            parseTermOccurrence(occurrence);
        const forms = [...new Set((r.sourceOccurrences as TermOccurrence[]).map(v => v.original))];
        if (digest(forms) !== digest(r.originalForms) || !forms.some(f => normalizeTerm(f) === r.canonicalForm) || r.termId !== nativeTermId(projectId, r.repositories[0]!, r.language, r.initialForm))
            throw new Error("术语原词/身份绑定无效");
        const old = latest.get(r.termId);
        if (r.revision !== (old ? old.revision + 1 : 1) || r.previousRef !== (old ? `T:${old.termId}:${old.revision}` : null) || old && (r.initialForm !== old.initialForm || r.language !== old.language || digest(r.repositories) !== digest(old.repositories) || String(r.createdAt) < old.createdAt) || !old && r.canonicalForm !== r.initialForm)
            throw new Error("术语修订历史不连续");
        const { recordHash, ...body } = r;
        if (digest(body) !== recordHash)
            throw new Error("术语修订摘要不符");
        const value = rawRow as TermRevision;
        latest.set(value.termId, value);
        byRef.set(`T:${value.termId}:${value.revision}`, value);
    }
    if (latest.size > TERM_LIMITS.entries)
        throw new Error("术语条目超过容量");
    const ids = new Set<string>(), outputs = new Set<string>();
    for (const rawOperation of o.appliedOperations) {
        const op = evolutionExact(rawOperation, "operationId,action,requestHash,outputReference,recordHash"), r = byRef.get(String(op.outputReference));
        if (!governanceId(op.operationId) || ids.has(op.operationId) || !sha(op.requestHash) || !r || r.recordHash !== op.recordHash || outputs.has(String(op.outputReference)) || !["propose", "revise", "accept", "reject", "revoke"].includes(String(op.action)) || r.decision !== (op.action === "accept" ? "accepted" : op.action === "reject" ? "rejected" : op.action === "revoke" ? "revoked" : "candidate") || op.action === "propose" && r.revision !== 1 || op.action !== "propose" && r.revision === 1)
            throw new Error("术语提交回执无效");
        const old = r.previousRef ? byRef.get(r.previousRef) : null;
        if (["accept", "reject"].includes(String(op.action)) && old?.decision !== "candidate")
            throw new Error("术语接受/驳回只能追加到候选");
        if (op.action === "revoke" && old?.decision !== "accepted")
            throw new Error("仅撤销已接受术语");
        if (["accept", "reject", "revoke"].includes(String(op.action)) && old) {
            const strip = (row: TermRevision) => { const { revision, decision, lifecycle, createdAt, note, previousRef, recordHash, ...content } = row; return content; };
            if (digest(strip(r)) !== digest(strip(old)))
                throw new Error("术语审核不能修改正文或出处");
        }
        ids.add(op.operationId);
        outputs.add(String(op.outputReference));
    }
    return raw as TermLedger;
}
/** 历史查看与备份共用候选绑定核对；不因账本声称 accepted 就信任伪造的原词/区间。 */
export function assertTermRevisionBundle(row: TermRevision, bundle: TermBundle) {
    if (row.analysisId !== bundle.analysisId || row.analysisHash !== bundle.bundleHash || row.language !== bundle.request.language || digest(row.repositories) !== digest([bundle.request.scope]))
        throw new Error("术语修订与分析身份不符");
    const chosen = row.candidateIds.map(id => { const candidate = bundle.candidates.find(c => c.id === id); if (!candidate)
        throw new Error("术语候选不存在"); return candidate; });
    const occurrences = chosen.flatMap(c => c.occurrences);
    if (!chosen.some(c => c.normalized === row.canonicalForm) || digest(occurrences) !== digest(row.sourceOccurrences) || digest([...new Set(occurrences.map(o => o.original))]) !== digest(row.originalForms))
        throw new Error("术语修订原词与完整出处不符");
}
