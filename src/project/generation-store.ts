/**
 * 生成原始记录只追加，run独占、attempt在网络前持久化。检查从真实prompt重算请求字节。
 * 读取不联网、不补日志；缺receipt保留unknown，成功HTTP不等于已发布分析或已导入。
 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { writeEvolution } from "./evolution-store";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory } from "./evolution-governance-store";
import { candidateDigest, candidateId, candidateSha, parseCandidateRequest } from "./candidate-validation";
import { evolutionExact } from "./evolution-validation";
import { parseGenerationInput } from "./generation-validation";
import { modelAttempt, modelHash, type ModelReceipt } from "../ai/model-execution";
import { parseContractJson } from "./contract-json-source";
import { assertModelMemoryDraft } from "./memory-ledger";
import type { GenerationInput, GenerationProvenance } from "./generation-types";
import type { HttpAi } from "../ai/client";
export const GENERATION_RUNS = "evolution/generation-runs";
export const generationDirectory = (id: string) => { if (!candidateId(id)) throw new Error("generation-run-id"); return `${GENERATION_RUNS}/${id}`; };
export function generationJson(root: string, relative: string, budget = new EvolutionGovernanceBudget(), maximum = 32000000) {
    let stat; try { stat = fs.lstatSync(safeJoin(root, relative)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maximum) throw new Error("generation-file-invalid");
    budget.charge(stat.size); const body = readCacheFile(root, relative, stat.size);
    return { hash: body.hash, bytes: body.bytes.length, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown };
}
export function generationWrite(root: string, relative: string, value: unknown, max = 32000000) {
    fs.mkdirSync(safeJoin(root, relative.slice(0, relative.lastIndexOf("/"))), { recursive: true }); return writeEvolution(root, relative, value, max).sha256;
}
export function writeGenerationStage(root: string, input: GenerationInput, kind: string, previousHash: string, data: unknown) {
    return generationWrite(root, `${generationDirectory(input.runId)}/${kind}.json`, { version: 1, kind, runId: input.runId, inputHash: input.inputHash, previousHash, data });
}
export function readGeneration(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = generationDirectory(id), allowed = ["input.json", "start.json", "run.json", "request-attempt.json", "request-receipt.json", "output-text.json", "result.json", "failure.json"];
    // 唯一可变扩展是显式materialize记录；不把它加入网络执行链，后续本地恢复不改变原请求。
    const handle = fs.opendirSync(safeJoin(root, dir)); const names: string[] = [];
    try { for (let e = handle.readSync(); e; e = handle.readSync()) {
        budget.entry(); if (names.length >= 9 || e.isSymbolicLink() || (e.name === "materializations" ? !e.isDirectory() : !e.isFile() || !allowed.includes(e.name))) throw new Error("generation-layout-invalid"); names.push(e.name);
    } } finally { handle.closeSync(); }
    const file = generationJson(root, `${dir}/input.json`, budget); if (!file) throw new Error("generation-input-missing");
    const input = parseGenerationInput(file.value); if (input.runId !== id) throw new Error("generation-path-mismatch");
    let previous = file.hash, gap = false, status = "planned", output: string | null = null, receipt: ModelReceipt | null = null;
    const hashes: Record<string, string> = { input: file.hash };
    for (const kind of ["start", "run", "request-attempt", "request-receipt", "output-text", "result"]) {
        const row = generationJson(root, `${dir}/${kind}.json`, budget); if (!row) { if (kind === "start") throw new Error("generation-start-missing"); gap = true; continue; }
        if (gap) throw new Error("generation-stage-gap");
        const value = evolutionExact(row.value, "version,kind,runId,inputHash,previousHash,data");
        if (value.version !== 1 || value.kind !== kind || value.runId !== id || value.inputHash !== input.inputHash || value.previousHash !== previous) throw new Error("generation-stage-binding");
        const d = value.data;
        if (kind === "start" || kind === "run") { const r = evolutionExact(d, "executor"); if (r.executor !== "maintenance-generation-v1") throw new Error("generation-executor-invalid"); if (kind === "run") status = "incomplete"; }
        if (kind === "request-attempt") {
            const a = evolutionExact(d, "protocol,model,route,bodyHash,bodyBytes,inputBytes,promptHash");
            const { body, ...expected } = modelAttempt({ ...input.model, baseUrl: "http://127.0.0.1", maxRetries: 0 } as HttpAi, input.prompt); void body;
            if (candidateDigest(a) !== candidateDigest(expected)) throw new Error("generation-attempt-serialization-invalid"); status = "outcome-unknown";
        }
        if (kind === "request-receipt") {
            const r = evolutionExact(d, "status,httpStatus,error,responseBytes,responseHash,outputBytes,outputHash,usage"), u = evolutionExact(r.usage, "state,inputTokens,outputTokens,totalTokens,cachedInputTokens,cacheCreationInputTokens");
            if (!["completed", "failed"].includes(String(r.status)) || r.httpStatus !== null && (!Number.isSafeInteger(r.httpStatus) || Number(r.httpStatus) < 100 || Number(r.httpStatus) > 599) || r.error !== null && !["auth", "http", "protocol", "response-budget", "output-budget", "cancelled", "timeout", "network"].includes(String(r.error)) || ![r.responseBytes, r.outputBytes].every(n => Number.isSafeInteger(n) && Number(n) >= 0) || r.responseHash !== null && !candidateSha(r.responseHash) || r.outputHash !== null && !candidateSha(r.outputHash) || !["provided", "missing", "invalid"].includes(String(u.state)) || [u.inputTokens, u.outputTokens, u.totalTokens, u.cachedInputTokens, u.cacheCreationInputTokens].some(n => n !== null && (!Number.isSafeInteger(n) || Number(n) < 0))) throw new Error("generation-receipt-invalid");
            if (r.status === "failed" && r.error === null || u.state === "provided" && Object.entries(u).filter(([k]) => k !== "state").every(([,n]) => n === null) || u.totalTokens !== null && (u.inputTokens !== null && Number(u.totalTokens) < Number(u.inputTokens) || u.outputTokens !== null && Number(u.totalTokens) < Number(u.outputTokens) || u.inputTokens !== null && u.outputTokens !== null && Number(u.totalTokens) < Number(u.inputTokens) + Number(u.outputTokens))) throw new Error("generation-receipt-usage-inconsistent");
            if (u.state !== "provided" && Object.entries(u).some(([k, n]) => k !== "state" && n !== null)) throw new Error("generation-unknown-usage-invalid");
            if (r.status === "completed" && (r.error !== null || Number(r.httpStatus) < 200 || Number(r.httpStatus) >= 300 || !candidateSha(r.responseHash) || !candidateSha(r.outputHash) || Number(r.responseBytes) > input.request.budget.maxResponseBytes || Number(r.outputBytes) > input.request.budget.maxOutputTextBytes)) throw new Error("generation-success-receipt-invalid");
            receipt = r as unknown as ModelReceipt; status = receipt.status === "completed" ? "incomplete" : "failed";
        }
        if (kind === "output-text") {
            const o = evolutionExact(d, "text");
            if (!receipt || receipt.status !== "completed" || typeof o.text !== "string" || modelHash(o.text) !== receipt.outputHash || Buffer.byteLength(o.text) !== receipt.outputBytes) throw new Error("generation-output-invalid"); output = o.text;
        }
        if (kind === "result") { const r = evolutionExact(d, "status,execution"); if (output === null || r.status !== "complete" || r.execution !== "model-text-only-not-candidate") throw new Error("generation-result-invalid"); status = "complete"; }
        previous = row.hash; hashes[kind] = row.hash;
    }
    const failure = generationJson(root, `${dir}/failure.json`, budget, 16000);
    if (failure) { const f = evolutionExact(failure.value, "version,kind,runId,inputHash,previousHash,data"), d = evolutionExact(f.data, "status,reason");
        if (f.version !== 1 || f.kind !== "failure" || f.runId !== id || f.inputHash !== input.inputHash || f.previousHash !== previous || !["failed", "interrupted"].includes(String(d.status)) || d.reason !== "generation-not-published" || status === "complete") throw new Error("generation-failure-invalid"); status = String(d.status); hashes.failure = failure.hash;
    }
    return { status, input, receipt, output, hashes, requestCount: hashes["request-attempt"] ? 1 : 0, missingReceipt: !!hashes["request-attempt"] && !receipt, costs: "not-measured" };
}
/** 仅成功且完整的本地文本可解析；不修复JSON、不调用模型、不替模型授予治理字段。 */
export function generationCandidateRequest(input: GenerationInput, text: string) {
    parseContractJson(text, 20000, 32); const raw: unknown = JSON.parse(text), o = evolutionExact(raw, "entries");
    if (!Array.isArray(o.entries) || !o.entries.length || o.entries.length > input.request.budget.maxDrafts) throw new Error("generation-entries-invalid");
    for (const entry of o.entries) {
        assertModelMemoryDraft(entry);
        if (!entry || typeof entry !== "object" || Object.keys(entry).some(k => ["supersedes", "conflicts"].includes(k))) throw new Error("generation-relation-unselected");
    }
    return parseCandidateRequest({ ...input.request.selection, drafts: o.entries });
}
export function generationProvenance(run: ReturnType<typeof readGeneration>): GenerationProvenance {
    if (run.status !== "complete" || !run.output) throw new Error("generation-not-complete");
    return { runId: run.input.runId, inputHash: run.input.inputHash, attemptHash: run.hashes["request-attempt"]!, receiptHash: run.hashes["request-receipt"]!, outputTextHash: run.hashes["output-text"]!, resultHash: run.hashes.result! };
}
export function generationCapacity(root: string, budget = new EvolutionGovernanceBudget()) { if (listEvolutionGovernanceDirectory(root, GENERATION_RUNS, budget, "directory", 1000).length >= 1000) throw new Error("generation-capacity"); }
