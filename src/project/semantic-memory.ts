/** 显式语义维护编排：计划不联网，run只执行一次；网络等待不持项目锁，发布前重新核验。 */
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { withProjectLock, safeJoin, hash } from "./paths";
import { assertCacheRoot } from "./cache-storage";
import { writeEvolution } from "./evolution-store";
import { captureSemanticMemory } from "./semantic-memory-input";
import { semanticMemoryDirectory, readSemanticMemory, semanticInventory, semanticSuggestions } from "./semantic-memory-store";
import { parseSemanticMemoryRequest, semSha, semanticProviderHash } from "./semantic-memory-validation";
import { semanticCacheAdapter } from "./semantic-memory-cache";
import { SemanticMemoryJournal } from "./semantic-memory-journal";
import { embedTexts } from "./embeddings";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError, listEvolutionGovernanceDirectory } from "./evolution-governance-store";
import { parseEvolutionConfig } from "./evolution-config";
import { projectIdentity } from "./identity";
import { taskSignal } from "../cancellation";
import { QueryError } from "./query-snapshot";
import type { ProjectConfig } from "./types";
import type { SemanticMemoryRequest, SemanticMemoryHooks, SemanticMemoryObservation } from "./semantic-memory-types";
function enabled(cfg: ProjectConfig) {
    assertCacheRoot(cfg.output);
    const setting = parseEvolutionConfig(cfg.memoryEvolution);
    if (!setting?.enabled || !setting.semantic.enabled)
        throw new Error("语义维护需要显式开启memoryEvolution.enabled与semantic.enabled");
    semanticProviderHash(cfg);
}
/**
 * 项目锁内封存资格/正文/提供器/缓存来源，不读取凭证值、不调用embedding。
 * @returns inputHash是待执行计划摘要，run必须显式携带；预览不能暗中执行工具。
 * Java对照：先构造不可变执行计划，再交独立执行器消费。
 */
export async function planSemanticMemory(cfg: ProjectConfig, raw: SemanticMemoryRequest) {
    const request = parseSemanticMemoryRequest(raw);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget();
        if (listEvolutionGovernanceDirectory(cfg.output, "evolution/semantic-analyses", budget, "directory", 1000).length >= 1000)
            throw new Error("语义分析历史达到容量");
        const id = randomUUID(), createdAt = new Date().toISOString(), read = await captureSemanticMemory(cfg, request, id, createdAt, budget.charge), dir = semanticMemoryDirectory(id);
        await read.verify();
        fs.mkdirSync(safeJoin(cfg.output, dir), { recursive: true });
        writeEvolution(cfg.output, `${dir}/input.json`, read.input, cfg.memoryEvolution!.maxOutputBytes);
        writeEvolution(cfg.output, `${dir}/start.json`, { version: 1, kind: "semantic-memory-start", analysisId: id, projectId: read.input.projectId, inputHash: read.input.inputHash, createdAt }, 16000);
        return { status: "planned", analysisId: id, inputHash: read.input.inputHash, coverage: read.input.coverage };
    });
}
/** 运行只有显式命令触发。run.json先于任何请求写入，重复run拒绝，网络失败保留尝试而不重放。 */
export async function runSemanticMemory(cfg: ProjectConfig, id: string, expectedHash: string, hooks: SemanticMemoryHooks = {}) {
    if (!semSha(expectedHash))
        throw new Error("语义执行需要计划摘要");
    enabled(cfg);
    const signal = hooks.signal ?? taskSignal(), started = performance.now();
    signal?.throwIfAborted();
    const loaded = await withProjectLock(cfg.output, async () => {
        const saved = readSemanticMemory(cfg.output, id);
        if (saved.status !== "planned" || saved.input.inputHash !== expectedHash || saved.input.projectId !== projectIdentity(cfg))
            throw new Error("语义计划不符或已开始，不自动重放");
        const read = await captureSemanticMemory(cfg, saved.input.request, id, saved.input.createdAt);
        if (read.input.inputHash !== expectedHash)
            throw new Error("语义计划当前来源已变化");
        await read.verify();
        signal?.throwIfAborted();
        const dir = semanticMemoryDirectory(id);
        writeEvolution(cfg.output, `${dir}/run.json`, { version: 1, kind: "semantic-memory-run", analysisId: id, inputHash: expectedHash, startedAt: new Date().toISOString() }, 16000);
        fs.mkdirSync(safeJoin(cfg.output, `${dir}/requests`));
        fs.mkdirSync(safeJoin(cfg.output, `${dir}/cache`));
        return saved;
    });
    const input = loaded.input, dir = semanticMemoryDirectory(id), journal = new SemanticMemoryJournal(cfg.output, dir, input, cfg), runFiles = semanticInventory(cfg.output, id);
    let source: ReturnType<typeof readSemanticMemory> | null = null;
    const verify = async () => {
        signal?.throwIfAborted();
        const current = readSemanticMemory(cfg.output, id);
        if (current.input.inputHash !== expectedHash || current.status !== "incomplete" || runFiles.some(file => digest(current.files.find(f => f.path === file.path)) !== digest(file)) || digest(current.attempts) !== digest(journal.attempts) || digest(current.receipts) !== digest(journal.receipts))
            throw new Error("语义执行记录已变化");
        for (const [kind, records] of [["attempt", journal.attempts], ["receipt", journal.receipts]] as const)
            for (const record of records) {
                const file = current.files.find(f => f.path === `requests/${record.id}-${kind}.json`);
                if (!file || file.sha256 !== hash(JSON.stringify(record, null, 2) + "\n"))
                    throw new Error("语义请求日志原字节变化");
            }
        const read = await captureSemanticMemory(cfg, input.request, id, input.createdAt);
        if (read.input.inputHash !== expectedHash)
            throw new Error("语义实际候选/基线变化");
        await read.verify();
        if (source) {
            const now = readSemanticMemory(cfg.output, source.input.analysisId);
            if (digest(now.files) !== digest(source.files))
                throw new Error("语义复用缓存来源变化");
        }
        signal?.throwIfAborted();
    };
    try {
        if (input.request.cache.sourceAnalysisId) {
            if (input.request.cache.sourceAnalysisId === id)
                throw new Error("不能复用自身缓存");
            source = readSemanticMemory(cfg.output, input.request.cache.sourceAnalysisId);
            if (source.status !== "complete" || source.input.projectId !== input.projectId || source.input.request.providerHash !== input.request.providerHash || source.input.protocolHash !== input.protocolHash || source.files.find(f => f.path === "manifest.json")?.sha256 !== input.cacheSource?.manifestHash)
                throw new Error("语义缓存来源生产绑定不符");
        }
        await verify();
        let cacheBytes = 0;
        const initialBytes = semanticInventory(cfg.output, id).reduce((n, f) => n + f.bytes, 0), reserve = (bytes: number) => {
            cacheBytes += bytes;
            const requestBytes = [...journal.attempts, ...journal.receipts].reduce((n, r) => n + Buffer.byteLength(JSON.stringify(r, null, 2)) + 1, 0);
            if (initialBytes + requestBytes + cacheBytes > cfg.memoryEvolution!.maxOutputBytes)
                throw new Error("语义缓存总输出超过预算");
        };
        const cache = semanticCacheAdapter(cfg.output, dir, input, source?.cache ?? new Map(), reserve), base = journal.control(async () => { await hooks.point?.("before-request"); await verify(); }, signal), control = { ...base, cache: cache.control };
        const texts = input.candidates.length ? [input.request.query, ...input.candidates.map(c => c.text)] : [], embedded = texts.length ? await embedTexts(cfg.rag!.embedding!, cfg.output, texts, `semantic-memory-v1:${input.projectId}`, undefined, control) : { vectors: [], cacheHits: 0, cacheFiles: [] };
        await hooks.point?.("after-request");
        await verify();
        const vectors = new Map(texts.map((text, i) => [hash(text), embedded.vectors[i]!]));
        const observation: SemanticMemoryObservation = { version: 1, analysisId: id, inputHash: expectedHash, dimensions: embedded.vectors[0]?.length ?? null, cacheHits: embedded.cacheHits, ...journal.totals(), fees: "not-measured", vectors: texts.map((text, i) => ({ reference: i === 0 ? "query" : input.candidates[i - 1]!.reference, key: hash(text), vectorHash: digest(embedded.vectors[i]) })), suggestions: semanticSuggestions(input, vectors), comparedPairs: input.pairs.length, elapsedMs: performance.now() - started };
        await hooks.point?.("before-publish");
        return await withProjectLock(cfg.output, async () => {
            await verify();
            signal?.throwIfAborted();
            if (semanticInventory(cfg.output, id).reduce((n, f) => n + f.bytes, 0) + Buffer.byteLength(JSON.stringify(observation, null, 2)) + 1 > cfg.memoryEvolution!.maxOutputBytes)
                throw new Error("语义观测总输出超过预算");
            writeEvolution(cfg.output, `${dir}/observations.json`, observation, cfg.memoryEvolution!.maxOutputBytes);
            const files = semanticInventory(cfg.output, id);
            writeEvolution(cfg.output, `${dir}/manifest.json`, { version: 1, kind: "semantic-memory-manifest", analysisId: id, inputHash: expectedHash, files }, 32000000);
            const checked = readSemanticMemory(cfg.output, id);
            if (checked.status !== "complete")
                throw new Error("语义发布验证失败");
            return { status: "complete", analysisId: id, inputHash: expectedHash, coverage: input.coverage, observation };
        });
    }
    catch (error) {
        writeEvolution(cfg.output, `${dir}/failure.json`, { version: 1, kind: "semantic-memory-failure", analysisId: id, inputHash: expectedHash, status: signal?.aborted ? "interrupted" : "failed", reason: "analysis-not-published" }, 16000);
        throw error;
    }
}
/** 检查只读，不读取凭证，不发送请求；完整性和当前性分开，不把历史成功解释成现时资格。 */
export async function inspectSemanticMemory(cfg: ProjectConfig, id: string, accountRead?: (n: number) => void) {
    const budget = new EvolutionGovernanceBudget(accountRead), saved = readSemanticMemory(cfg.output, id, budget);
    if (saved.input.projectId !== projectIdentity(cfg))
        throw new Error("语义资料项目身份不符");
    let freshness = "stale";
    try {
        const current = await captureSemanticMemory(cfg, saved.input.request, id, saved.input.createdAt, budget.charge);
        if (current.input.inputHash === saved.input.inputHash)
            freshness = "current";
    }
    catch (error) {
        if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status))
            throw error;
    }
    if (digest(semanticInventory(cfg.output, id, budget)) !== digest(saved.files))
        throw new Error("语义资料查询期间变化");
    return { status: saved.status, freshness, input: saved.input, attempts: saved.attempts, receipts: saved.receipts, observation: saved.observation, cacheFiles: saved.cache.size, missingReceipts: saved.attempts.filter(a => !saved.receipts.some(r => r.id === a.id)).map(a => a.id) };
}
