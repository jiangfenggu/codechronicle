/** 独立语义分析仓库：计划与运行分开，run.json独占创建，检查不重放attempt；预算/缓存原字节可核验。 */
import * as fs from "node:fs";
import { safeJoin, hash } from "./paths";
import { readCacheFile } from "./cache-storage";
import { evolutionExact } from "./evolution-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { parseSemanticMemoryInput, parseSemanticObservation, semUuid } from "./semantic-memory-validation";
import { parseSemanticCacheVector } from "./semantic-memory-cache";
import { cosine } from "./embeddings";
import type { SemanticMemoryInput, SemanticMemoryAttempt, SemanticMemoryReceipt } from "./semantic-memory-types";
export const semanticMemoryDirectory = (id: string) => {
    if (!semUuid(id))
        throw new Error("语义维护analysisId无效");
    return `evolution/semantic-analyses/${id}`;
};
export function semanticSuggestions(input: SemanticMemoryInput, vectors: ReadonlyMap<string, number[]>) { return input.pairs.flatMap(references => { const a = input.candidates.find(c => c.reference === references[0])!, b = input.candidates.find(c => c.reference === references[1])!, similarity = Math.min(1, Math.max(-1, cosine(vectors.get(a.textHash)!, vectors.get(b.textHash)!))); return similarity >= input.request.minSimilarity ? [{ type: "semantic-duplicate-candidate" as const, references, similarity, confidence: "weak-signal" as const, state: "pending-review-not-converted" as const, limitations: ["向量相似仅为需复核信号，不能证明重复、冲突或业务正确。", "两份完整条件、反例、规则和来源须独立人工审查；不自动合并。"] }] : []; }).sort((a, b) => b.similarity - a.similarity || JSON.stringify(a.references).localeCompare(JSON.stringify(b.references))); }
/** 逐级枚举固定布局；所有残留文件都计量并绑定，不随坏JSON中的任意路径读取其他目录。 */
export function semanticInventory(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = semanticMemoryDirectory(id), files: {
        path: string;
        sha256: string;
        bytes: number;
    }[] = [], pending = [""];
    let total = 0, count = 0;
    while (pending.length) {
        const relative = pending.pop()!, handle = fs.opendirSync(safeJoin(root, dir + (relative ? "/" + relative : "")));
        try {
            for (let e = handle.readSync(); e; e = handle.readSync()) {
                budget.entry();
                if (++count > 400 || e.isSymbolicLink())
                    throw new Error("语义分析枚举/链接无效");
                const next = relative ? `${relative}/${e.name}` : e.name;
                if (e.isDirectory()) {
                    if (!["requests", "cache"].includes(next) && !/^cache\/[a-f0-9]{64}$/.test(next))
                        throw new Error("语义分析未知目录");
                    pending.push(next);
                    continue;
                }
                if (!e.isFile() || !(/^(input|start|run|failure|observations|manifest)\.json$/.test(next) || /^requests\/[0-9]{6}-(attempt|receipt)\.json$/.test(next) || /^cache\/[a-f0-9]{64}\/[a-f0-9]{64}\.json$/.test(next)))
                    throw new Error("语义分析未知文件");
                const stat = fs.lstatSync(safeJoin(root, `${dir}/${next}`));
                if (stat.nlink !== 1 || stat.size > 32000000 || (total += stat.size) > 64000000)
                    throw new Error("语义分析文件/总字节超限");
                budget.charge(stat.size);
                const raw = readCacheFile(root, `${dir}/${next}`, stat.size);
                files.push({ path: next, sha256: raw.hash, bytes: raw.bytes.length });
            }
        }
        finally {
            handle.closeSync();
        }
    }
    return files.sort((a, b) => a.path < b.path ? -1 : 1);
}
export function readSemanticMemory(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = semanticMemoryDirectory(id), files = semanticInventory(root, id, budget), byPath = new Map(files.map(f => [f.path, f])), get = (name: string, max = 32000000) => {
        const f = byPath.get(name);
        if (!f)
            return null;
        if (f.bytes > max)
            throw new Error("语义固定文件超限");
        budget.charge(f.bytes);
        const raw = readCacheFile(root, `${dir}/${name}`, f.bytes);
        if (raw.hash !== f.sha256)
            throw new Error("语义文件查询期间变化");
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes)) as unknown;
    };
    const input = parseSemanticMemoryInput(get("input.json")), start = evolutionExact(get("start.json", 16000), "version,kind,analysisId,projectId,inputHash,createdAt");
    if (start.version !== 1 || start.kind !== "semantic-memory-start" || start.analysisId !== id || input.analysisId !== id || start.projectId !== input.projectId || start.inputHash !== input.inputHash || start.createdAt !== input.createdAt)
        throw new Error("语义计划身份不符");
    const attempts: SemanticMemoryAttempt[] = [], receipts: SemanticMemoryReceipt[] = [], positions = new Set<number>(), authorized = input.candidates.length ? [{ reference: "query", text: input.request.query }, ...input.candidates] : [];
    let inputBytes = 0, bodyBytes = 0;
    for (const f of files.filter(f => /^requests\/.*-attempt\.json$/.test(f.path))) {
        const a = evolutionExact(get(f.path, 16000), "version,id,analysisId,inputHash,providerHash,createdAt,bodyHash,bodyBytes,inputBytes,positions,inputs"), expectedId = String(attempts.length + 1).padStart(6, "0");
        if (a.version !== 1 || a.id !== expectedId || f.path !== `requests/${expectedId}-attempt.json` || a.analysisId !== id || a.inputHash !== input.inputHash || a.providerHash !== input.request.providerHash || typeof a.createdAt !== "string" || !Number.isFinite(Date.parse(a.createdAt)) || !Array.isArray(a.positions) || !a.positions.length || a.positions.length > 16 || new Set(a.positions).size !== a.positions.length || !Array.isArray(a.inputs) || a.inputs.length !== a.positions.length)
            throw new Error("语义请求尝试无效");
        const texts: string[] = [];
        for (const [i, p] of a.positions.entries()) {
            if (!Number.isSafeInteger(p) || !authorized[p] || positions.has(p))
                throw new Error("语义请求位置重复或越界");
            const expected = authorized[p]!, entry = evolutionExact(a.inputs[i], "reference,hash,bytes");
            if (entry.reference !== expected.reference || entry.hash !== hash(expected.text) || entry.bytes !== Buffer.byteLength(expected.text))
                throw new Error("语义请求实际输入不符");
            texts.push(expected.text);
            positions.add(p);
        }
        const body = JSON.stringify({ model: input.model, input: texts, encoding_format: "float" }), bytes = texts.reduce((n, text) => n + Buffer.byteLength(text), 0);
        if (a.inputBytes !== bytes || a.bodyBytes !== Buffer.byteLength(body) || a.bodyHash !== hash(body))
            throw new Error("语义请求序列化计量不符");
        inputBytes += bytes;
        bodyBytes += Buffer.byteLength(body);
        attempts.push(a as unknown as SemanticMemoryAttempt);
    }
    const b = input.request.budget;
    if (attempts.length > b.maxRequests || inputBytes > b.maxInputBytes || bodyBytes > b.maxTotalBodyBytes || attempts.some(a => a.bodyBytes > b.maxBodyBytes))
        throw new Error("语义请求预算越界");
    for (const f of files.filter(f => /^requests\/.*-receipt\.json$/.test(f.path))) {
        const r = evolutionExact(get(f.path, 16000), "version,id,status,httpStatus,usage,error,finishedAt");
        if (r.version !== 1 || !attempts.some(a => a.id === r.id) || f.path !== `requests/${r.id}-receipt.json` || !["completed", "failed"].includes(String(r.status)) || typeof r.finishedAt !== "string" || !Number.isFinite(Date.parse(r.finishedAt)) || r.httpStatus !== null && (!Number.isInteger(r.httpStatus) || Number(r.httpStatus) < 100 || Number(r.httpStatus) > 599) || r.error !== null && !["auth", "http", "protocol", "network", "timeout", "cancelled", "transport"].includes(String(r.error)) || r.status === "completed" && (r.error !== null || Number(r.httpStatus) < 200 || Number(r.httpStatus) >= 300))
            throw new Error("语义请求回执无效");
        if (r.usage !== null) {
            const u = evolutionExact(r.usage, "promptTokens,totalTokens");
            for (const v of Object.values(u))
                if (v !== null && (!Number.isSafeInteger(v) || Number(v) < 0))
                    throw new Error("语义用量无效");
            if (u.promptTokens !== null && u.totalTokens !== null && Number(u.totalTokens) < Number(u.promptTokens))
                throw new Error("语义用量不一致");
        }
        receipts.push(r as unknown as SemanticMemoryReceipt);
    }
    const cache = new Map<string, ReturnType<typeof parseSemanticCacheVector>>();
    for (const f of files.filter(f => f.path.startsWith("cache/"))) {
        const row = parseSemanticCacheVector(get(f.path, 1000000), input);
        if (f.path !== `cache/${row.namespace}/${row.key}.json` || cache.has(row.key) || !authorized.some(a => hash(a.text) === row.key))
            throw new Error("语义缓存路径/输入越界");
        cache.set(row.key, row);
    }
    const runRaw = get("run.json", 16000);
    if (runRaw) {
        const run = evolutionExact(runRaw, "version,kind,analysisId,inputHash,startedAt");
        if (run.version !== 1 || run.kind !== "semantic-memory-run" || run.analysisId !== id || run.inputHash !== input.inputHash || typeof run.startedAt !== "string" || !Number.isFinite(Date.parse(run.startedAt)))
            throw new Error("语义运行身份无效");
    }
    if (!runRaw && (attempts.length || receipts.length || cache.size || byPath.has("observations.json") || byPath.has("manifest.json")))
        throw new Error("未显式运行却出现执行产物");
    const failureRaw = get("failure.json", 16000);
    if (failureRaw) {
        const f = evolutionExact(failureRaw, "version,kind,analysisId,inputHash,status,reason");
        if (f.version !== 1 || f.kind !== "semantic-memory-failure" || f.analysisId !== id || f.inputHash !== input.inputHash || !["failed", "interrupted"].includes(String(f.status)) || f.reason !== "analysis-not-published")
            throw new Error("语义失败记录无效");
        return { status: String(f.status), input, attempts, receipts, cache, observation: null, files };
    }
    if (!byPath.has("manifest.json"))
        return { status: runRaw ? "incomplete" : "planned", input, attempts, receipts, cache, observation: null, files };
    const manifest = evolutionExact(get("manifest.json", 32000000), "version,kind,analysisId,inputHash,files");
    if (manifest.version !== 1 || manifest.kind !== "semantic-memory-manifest" || manifest.analysisId !== id || manifest.inputHash !== input.inputHash || digest(manifest.files) !== digest(files.filter(f => f.path !== "manifest.json")))
        throw new Error("语义运行完整清单不符");
    const observation = parseSemanticObservation(get("observations.json"), input);
    if (attempts.length !== receipts.length || receipts.some(r => r.status !== "completed") || observation.requestCount !== attempts.length || observation.inputBytes !== inputBytes || observation.bodyBytes !== bodyBytes || observation.cacheHits + positions.size !== authorized.length || cache.size !== new Set(authorized.map(a => hash(a.text))).size)
        throw new Error("语义成功覆盖不完整");
    const dimension = cache.values().next().value?.dimensions ?? null;
    if ([...cache.values()].some(c => c.dimensions !== dimension) || observation.dimensions !== dimension)
        throw new Error("语义缓存维度不一致");
    for (const v of observation.vectors) {
        const vector = cache.get(v.key);
        if (!vector || digest(vector.vector) !== v.vectorHash)
            throw new Error("语义观测向量摘要不符");
    }
    const token = (key: "promptTokens" | "totalTokens") => receipts.some(r => r.usage?.[key] == null) ? null : receipts.reduce((n, r) => n + r.usage![key]!, 0);
    if (observation.tokens.prompt !== token("promptTokens") || observation.tokens.total !== token("totalTokens") || digest(observation.suggestions) !== digest(semanticSuggestions(input, new Map([...cache].map(([k, v]) => [k, v.vector])))))
        throw new Error("语义计分/用量与原始观测不符");
    return { status: "complete", input, attempts, receipts, cache, observation, files };
}
