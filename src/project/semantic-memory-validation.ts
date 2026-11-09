/** 固定维护协议严格解析；请求预算显式传入，不能使用默认预算意外发送整个账本。 */
import { evolutionExact, parseEvolutionInput } from "./evolution-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { parseEmbeddingConfig } from "./embedding-config";
import { SCENARIO_TASK_KINDS } from "./scenario-rules";
import { hash } from "./paths";
import { knowledgeMemoryText, parseKnowledgeDraft } from "./domain-store";
import { experienceMemoryText, parseExperienceDraft } from "./experience-store";
import type { ProjectConfig } from "./types";
import type { SemanticMemoryRequest, SemanticMemoryInput, SemanticMemoryObservation } from "./semantic-memory-types";
export const semSha = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export const semUuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const full = (v: unknown) => typeof v === "string" && /^[KX]:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(v);
const number = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
const unique = (v: unknown, min: number, max: number, test: (v: unknown) => boolean): v is string[] => Array.isArray(v) && v.length >= min && v.length <= max && v.every(test) && new Set(v).size === v.length;
export function semanticProviderHash(cfg: ProjectConfig) {
    if (!cfg.rag?.embedding)
        throw new Error("语义维护需要显式embedding配置");
    return digest(["semantic-memory-provider-v1", parseEmbeddingConfig(cfg.rag.embedding)]);
}
export function parseSemanticMemoryRequest(raw: unknown): SemanticMemoryRequest {
    const o = evolutionExact(raw, "version,projectId,query,taskKind,repositories,memoryReferences,providerHash,minSimilarity,budget,cache"), b = evolutionExact(o.budget, "maxRequests,maxInputBytes,maxBodyBytes,maxTotalBodyBytes,maxPairs"), c = evolutionExact(o.cache, "mode,sourceAnalysisId");
    if (o.version !== 1 || typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId) || typeof o.query !== "string" || !o.query.trim() || o.query.length > 32000 || !SCENARIO_TASK_KINDS.includes(o.taskKind as never) || !unique(o.repositories, 1, 32, v => typeof v === "string" && !!v && v.length <= 128 && !/[\\/:\x00-\x1f]/.test(v)) || !unique(o.memoryReferences, 0, 128, full) || !semSha(o.providerHash) || typeof o.minSimilarity !== "number" || !Number.isFinite(o.minSimilarity) || o.minSimilarity < 0 || o.minSimilarity > 1 || !number(b.maxRequests, 0, 100) || !number(b.maxInputBytes, 0, 32000000) || !number(b.maxBodyBytes, 0, 4000000) || !number(b.maxTotalBodyBytes, 0, 64000000) || !number(b.maxPairs, 0, 5000) || !["cold", "reuse", "rebuild"].includes(String(c.mode)) || (c.mode === "cold" ? c.sourceAnalysisId !== null : !semUuid(c.sourceAnalysisId)))
        throw new Error("语义维护请求/范围/预算无效");
    return raw as SemanticMemoryRequest;
}
export function parseSemanticMemoryInput(raw: unknown): SemanticMemoryInput {
    const o = evolutionExact(raw, "version,kind,analysisId,projectId,createdAt,model,request,protocolHash,configurationHash,retrievalPolicyHash,cacheSource,source,candidates,scenario,pairs,coverage,inputHash"), request = parseSemanticMemoryRequest(o.request), source = parseEvolutionInput(o.source);
    if (typeof o.model !== "string" || !o.model || o.model.length > 512 || o.version !== 1 || o.kind !== "semantic-memory-input" || !semUuid(o.analysisId) || o.projectId !== request.projectId || source.projectId !== o.projectId || typeof o.createdAt !== "string" || !Number.isFinite(Date.parse(o.createdAt)) || !semSha(o.protocolHash) || !semSha(o.configurationHash) || !semSha(o.retrievalPolicyHash) || !Array.isArray(o.candidates) || o.candidates.length > 128 || !Array.isArray(o.pairs) || o.pairs.length > request.budget.maxPairs)
        throw new Error("语义维护输入身份或容量无效");
    if (request.cache.sourceAnalysisId === null) {
        if (o.cacheSource !== null)
            throw new Error("冷缓存不接受复用来源");
    }
    else {
        const origin = evolutionExact(o.cacheSource, "analysisId,manifestHash");
        if (origin.analysisId !== request.cache.sourceAnalysisId || origin.analysisId === o.analysisId || !semSha(origin.manifestHash))
            throw new Error("语义缓存来源摘要无效");
    }
    const refs = new Set<string>();
    for (const value of o.candidates) {
        const c = evolutionExact(value, "reference,kind,recordHash,textHash,text,repositories,record");
        if (!full(c.reference) || refs.has(String(c.reference)) || !request.memoryReferences.includes(String(c.reference)) || !semSha(c.recordHash) || typeof c.text !== "string" || hash(c.text) !== c.textHash || digest(c.record) !== c.recordHash || !unique(c.repositories, 1, 32, v => typeof v === "string" && request.repositories.includes(v)))
            throw new Error("语义维护候选绑定无效");
        const record = c.record as Record<string, unknown>;
        if (record.decision !== "accepted" || record.lifecycle === "archived" || c.reference !== `${c.kind === "knowledge" ? "K" : "X"}:${record.id}:${record.revision}`)
            throw new Error("语义候选决定/引用无效");
        const text = c.kind === "knowledge" ? knowledgeMemoryText(parseKnowledgeDraft(record)) : c.kind === "experience" ? experienceMemoryText(parseExperienceDraft(record)) : null;
        if (text !== c.text)
            throw new Error("语义候选全文格式不符");
        refs.add(String(c.reference));
    }
    const pairs = new Set<string>();
    for (const pair of o.pairs) {
        if (!Array.isArray(pair) || pair.length !== 2 || !refs.has(String(pair[0])) || !refs.has(String(pair[1])) || pair[0] >= pair[1] || pairs.has(JSON.stringify(pair)))
            throw new Error("语义候选比较引用无效");
        pairs.add(JSON.stringify(pair));
    }
    const candidates = o.candidates as SemanticMemoryInput["candidates"];
    if (candidates.some((c, i) => i > 0 && candidates[i - 1]!.reference >= c.reference))
        throw new Error("语义候选顺序无效");
    const expectedPairs: [
        string,
        string
    ][] = [];
    let filtered = 0, omitted = 0;
    for (let i = 0; i < candidates.length; i++)
        for (let j = i + 1; j < candidates.length; j++) {
            const a = candidates[i]!, b = candidates[j]!;
            if (a.kind !== b.kind || digest(a.repositories) !== digest(b.repositories)) {
                filtered++;
                continue;
            }
            if (expectedPairs.length >= request.budget.maxPairs) {
                omitted++;
                continue;
            }
            expectedPairs.push([a.reference, b.reference]);
        }
    if (digest(expectedPairs) !== digest(o.pairs))
        throw new Error("语义预筛比较集合不符");
    const c = evolutionExact(o.coverage, "declared,eligible,excluded,possiblePairs,prefilterOmitted,budgetOmitted");
    if (c.declared !== request.memoryReferences.length || c.eligible !== refs.size || !unique(c.excluded, 0, 128, full) || (c.excluded as string[]).some(r => refs.has(r) || !request.memoryReferences.includes(r)) || Number(c.eligible) + (c.excluded as string[]).length !== c.declared || ![c.possiblePairs, c.prefilterOmitted, c.budgetOmitted].every(v => number(v, 0, 100000)) || Number(c.prefilterOmitted) + Number(c.budgetOmitted) + o.pairs.length !== c.possiblePairs)
        throw new Error("语义覆盖不一致");
    if (c.possiblePairs !== candidates.length * (candidates.length - 1) / 2 || c.prefilterOmitted !== filtered || c.budgetOmitted !== omitted)
        throw new Error("语义预筛覆盖不一致");
    const s = evolutionExact(o.scenario, "round,mode,snapshotHash,evaluations,selected,eligibleReferences");
    if (s.round !== 1 || !["off", "observe", "enforce"].includes(String(s.mode)) || !semSha(s.snapshotHash) || !Array.isArray(s.evaluations) || !Array.isArray(s.selected) || s.selected.length || !unique(s.eligibleReferences, 0, 128, full) || (s.eligibleReferences as string[]).some(r => !refs.has(r)) || (s.eligibleReferences as string[]).length !== refs.size)
        throw new Error("语义场景轨迹无效");
    const { inputHash, ...body } = o;
    if (digest(body) !== inputHash)
        throw new Error("语义输入摘要不符");
    return raw as SemanticMemoryInput;
}
export function parseSemanticObservation(raw: unknown, input: SemanticMemoryInput): SemanticMemoryObservation {
    const o = evolutionExact(raw, "version,analysisId,inputHash,dimensions,cacheHits,requestCount,inputBytes,bodyBytes,tokens,fees,vectors,suggestions,comparedPairs,elapsedMs"), t = evolutionExact(o.tokens, "prompt,total");
    if (o.version !== 1 || o.analysisId !== input.analysisId || o.inputHash !== input.inputHash || o.fees !== "not-measured" || o.comparedPairs !== input.pairs.length || !number(o.cacheHits, 0, 129) || !number(o.requestCount, 0, input.request.budget.maxRequests) || !number(o.inputBytes, 0, input.request.budget.maxInputBytes) || !number(o.bodyBytes, 0, input.request.budget.maxTotalBodyBytes) || typeof o.elapsedMs !== "number" || !Number.isFinite(o.elapsedMs) || o.elapsedMs < 0 || ![t.prompt, t.total].every(v => v === null || number(v, 0, Number.MAX_SAFE_INTEGER)) || !Array.isArray(o.vectors) || !Array.isArray(o.suggestions) || o.suggestions.length > input.pairs.length || (input.candidates.length ? !number(o.dimensions, 1, 8192) : o.dimensions !== null))
        throw new Error("语义观测无效");
    const expected = input.candidates.length ? [{ reference: "query", textHash: hash(input.request.query) }, ...input.candidates] : [];
    if (o.vectors.length !== expected.length)
        throw new Error("语义向量覆盖不完整");
    for (const [i, value] of o.vectors.entries()) {
        const v = evolutionExact(value, "reference,key,vectorHash");
        if (v.reference !== expected[i]!.reference || v.key !== expected[i]!.textHash || !semSha(v.vectorHash))
            throw new Error("语义向量引用无效");
    }
    const seen = new Set<string>();
    for (const value of o.suggestions) {
        const s = evolutionExact(value, "type,references,similarity,confidence,state,limitations"), key = JSON.stringify(s.references);
        if (s.type !== "semantic-duplicate-candidate" || s.confidence !== "weak-signal" || s.state !== "pending-review-not-converted" || !input.pairs.some(p => JSON.stringify(p) === key) || seen.has(key) || typeof s.similarity !== "number" || !Number.isFinite(s.similarity) || s.similarity < input.request.minSimilarity || s.similarity > 1.000000001 || !Array.isArray(s.limitations) || !s.limitations.length || s.limitations.some(x => typeof x !== "string" || x.length > 2000))
            throw new Error("语义建议无效");
        seen.add(key);
    }
    return raw as SemanticMemoryObservation;
}
