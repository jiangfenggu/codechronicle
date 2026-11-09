/** 语义维护只读捕获。复用场景观察/资格/全文格式，不让保存的建议标签提供请求授权。 */
import { taskPolicy } from "./policies";
import * as fs from "node:fs";
import * as path from "node:path";
import { hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { readEvolutionInput, evolutionProtocolHash } from "./evolution-input";
import { sourceChunks, lexicalChunks } from "./chunks";
import { prepareMemoryContext } from "./context";
import { createScenarioSession } from "./scenario-session";
import { knowledgeMemoryCandidates } from "./domain-store";
import { experienceMemoryCandidates } from "./experience-store";
import { maintenanceScope } from "./memory-maintenance";
import { parseSemanticMemoryRequest, semanticProviderHash, parseSemanticMemoryInput } from "./semantic-memory-validation";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { readSemanticMemory } from "./semantic-memory-store";
import type { ProjectConfig } from "./types";
import type { SemanticMemoryRequest, SemanticMemoryInput, SemanticMemoryCandidate } from "./semantic-memory-types";
export function semanticMemoryProtocol(account?: (n: number) => void) {
    const ext = path.extname(__filename), modules = ["semantic-memory-review", "semantic-memory-types", "semantic-memory-validation", "semantic-memory-input", "semantic-memory-store", "semantic-memory-cache", "semantic-memory-journal", "semantic-memory", "embeddings", "embedding-execution", "memory-eligibility", "context", "scenario-session"];
    return digest(["semantic-memory-v1", process.version, evolutionProtocolHash(account), modules.map(name => {
            const size = fs.statSync(path.join(__dirname, name + ext)).size;
            if (size > 2000000)
                throw new Error("语义协议超限");
            account?.(size);
            return [name, readCacheFile(__dirname, name + ext, size).hash];
        })]);
}
/**
 * 白名单只缩小原生资格，不能覆盖人工决定、来源、关系或场景；query不扩展别名，intent不猜测。
 * @returns 封存输入与只读verify回调，发布前再次核对源、规则、完整配置和检索规范。
 */
export async function captureSemanticMemory(cfg: ProjectConfig, raw: SemanticMemoryRequest, analysisId: string, createdAt: string, account?: (n: number) => void) {
    const request = structuredClone(parseSemanticMemoryRequest(raw));
    if (request.providerHash !== semanticProviderHash(cfg))
        throw new Error("语义维护提供器配置摘要不符");
    const read = await readEvolutionInput(cfg, {}, account), index = read.index;
    if (request.projectId !== read.input.projectId || request.repositories.some(repo => !index.repositories.some(r => r.id === repo)))
        throw new Error("语义维护项目身份/仓库范围不符");
    // 别名与向量排名不参与本轮维护资格；原任务意图不从query猜测。源码观察固定BM25。
    const sessionCfg: ProjectConfig = { ...cfg, memoryEvolution: { ...read.settings, aliasRanking: false }, rag: undefined, knowledgeServices: [], validation: {} }, files = index.files.filter(f => request.repositories.includes(f.repo));
    const records = [...read.knowledge.revisions.map(r => ({ kind: "knowledge" as const, record: r, reference: `K:${r.id}:${r.revision}` })), ...read.experience.revisions.map(r => ({ kind: "experience" as const, record: r, reference: `X:${r.id}:${r.revision}` }))];
    const allowed = request.memoryReferences.filter(ref => { const r = records.find(r => r.reference === ref); return !!r && maintenanceScope(r.kind, r.record).every(repo => request.repositories.includes(repo)) && !("applicability" in r.record && r.record.applicability === "historical"); });
    const session = createScenarioSession(index, sessionCfg, request.taskKind, request.query, undefined, { explicitRepositories: request.repositories }), chunked = sourceChunks({ ...index, files }), ranked = lexicalChunks(chunked.chunks, request.query), boundary = { repositories: request.repositories, files: files.map(f => f.id), memoryReferences: allowed };
    const eligibility = prepareMemoryContext(index, request.query, sessionCfg, [], ranked, chunked.chunks.length, chunked.oversizedLines, { boundary, priorityFiles: boundary.files, task: request.taskKind, scenarioSession: session, lexicalOnly: true });
    const native = [...knowledgeMemoryCandidates(index, sessionCfg, request.query, eligibility), ...experienceMemoryCandidates(index, sessionCfg, request.query, new Set(request.repositories), eligibility)];
    const candidates: SemanticMemoryCandidate[] = native.map(c => { const r = records.find(r => r.reference === c.reference)!; return { reference: c.reference, kind: c.kind, recordHash: digest(r.record), textHash: hash(c.text), text: c.text, repositories: maintenanceScope(r.kind, r.record), record: r.record as unknown as Record<string, unknown> }; }).sort((a, b) => a.reference < b.reference ? -1 : 1);
    const pairs: [
        string,
        string
    ][] = [];
    let prefilterOmitted = 0, budgetOmitted = 0;
    for (let i = 0; i < candidates.length; i++)
        for (let j = i + 1; j < candidates.length; j++) {
            const a = candidates[i]!, b = candidates[j]!;
            if (a.kind !== b.kind || digest(a.repositories) !== digest(b.repositories)) {
                prefilterOmitted++;
                continue;
            }
            if (pairs.length >= request.budget.maxPairs) {
                budgetOmitted++;
                continue;
            }
            pairs.push([a.reference, b.reference]);
        }
    const protocolHash = semanticMemoryProtocol(account);
    let cacheSource: SemanticMemoryInput["cacheSource"] = null;
    if (request.cache.sourceAnalysisId) {
        if (request.cache.sourceAnalysisId === analysisId)
            throw new Error("语义计划不能引用自身缓存");
        const previous = readSemanticMemory(cfg.output, request.cache.sourceAnalysisId, new EvolutionGovernanceBudget(account));
        if (previous.status !== "complete" || previous.input.projectId !== request.projectId || previous.input.request.providerHash !== request.providerHash || previous.input.protocolHash !== protocolHash)
            throw new Error("语义缓存来源生产绑定不符");
        cacheSource = { analysisId: previous.input.analysisId, manifestHash: previous.files.find(f => f.path === "manifest.json")!.sha256 };
    }
    const body = { version: 1 as const, kind: "semantic-memory-input" as const, analysisId, projectId: read.input.projectId, createdAt, model: cfg.rag!.embedding!.model, request, protocolHash, configurationHash: digest(cfg), retrievalPolicyHash: taskPolicy(cfg, "retrieval").fingerprint, cacheSource, source: read.input, candidates, scenario: session.trace(), pairs, coverage: { declared: request.memoryReferences.length, eligible: candidates.length, excluded: request.memoryReferences.filter(ref => !candidates.some(c => c.reference === ref)), possiblePairs: candidates.length * (candidates.length - 1) / 2, prefilterOmitted, budgetOmitted } }, input: SemanticMemoryInput = { ...body, inputHash: digest(body) };
    parseSemanticMemoryInput(input);
    const verify = async () => {
        await read.snapshot.verify();
        eligibility.assert(index, sessionCfg, request.query, new Set(request.repositories));
        await session.verify();
        if (semanticMemoryProtocol(account) !== protocolHash || semanticProviderHash(cfg) !== request.providerHash || digest(cfg) !== input.configurationHash || taskPolicy(cfg, "retrieval").fingerprint !== input.retrievalPolicyHash)
            throw new Error("语义维护提供器/协议变化");
    };
    await verify();
    return { input, read, verify };
}
