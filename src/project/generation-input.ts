/** 真实F/C/E取证与生成计划绑定。计划不读取凭证值，不调用HTTP，不伪造人类草稿。 */
import * as path from "node:path";
import * as fs from "node:fs";
import { readCacheFile } from "./cache-storage";
import { candidateDigest } from "./candidate-validation";
import { captureCandidateSource, candidateProtocolHash } from "./candidate-input";
import { parseGenerationRequest, parseGenerationInput, generationPrompt, generationInputHash, generationModel, generationProviderHash } from "./generation-validation";
import { scenarioGovernance } from "./scenario-config";
import { hash } from "./paths";
import type { GenerationInput } from "./generation-types";
import type { ProjectConfig } from "./types";
/** 所有请求/来源解释器均进入协议，升级后重新计划，不修改旧摘要。 */
export function generationProtocolHash(accountRead?: (bytes: number) => void) {
    const ext = path.extname(__filename);
    const read = (root: string, name: string) => { const file = name + ext; accountRead?.(fs.statSync(path.join(root, file)).size); return readCacheFile(root, file, 2000000).hash; };
    return candidateDigest(["maintenance-generation-v1", candidateProtocolHash(accountRead), ["generation-input", "generation-types", "generation-validation", "generation-store", "generation-service", "generation-materialize"].map(n => [n, read(__dirname, n)]), ["client", "model-protocol", "model-execution", "http"].map(n => [n, read(path.join(__dirname, "../ai"), n)])]);
}
export async function captureGeneration(cfg: ProjectConfig, raw: unknown, runId: string, createdAt: string, accountRead?: (bytes: number) => void) {
    const request = parseGenerationRequest(raw), model = generationModel(cfg);
    if (request.providerHash !== generationProviderHash(cfg) || request.budget.maxTokens > model.maxTokens! || request.budget.timeoutMs > model.timeoutMs) throw new Error("generation-provider-or-budget-mismatch");
    const captured = await captureCandidateSource(cfg, request.selection, accountRead);
    const policy = (kind: "review" | "retrieval") => {
        const f = cfg.policies?.[kind] ?? path.join(__dirname, "../../policies", `${kind}.md`), body = readCacheFile(path.dirname(f), path.basename(f), 20000);
        captured.read.snapshot.accountNativeReads(body.bytes.length); if (!body.bytes.toString("utf8").trim()) throw new Error("generation-policy-empty"); return body.hash;
    };
    const policies = { retrieval: policy("retrieval"), review: policy("review"), scenario: hash(JSON.stringify(scenarioGovernance(cfg))) }, protocolHash = generationProtocolHash(n => captured.read.snapshot.accountNativeReads(n));
    captured.read.snapshot.bind("generation-protocol", protocolHash, () => generationProtocolHash(n => captured.read.snapshot.accountNativeReads(n)));
    captured.read.snapshot.bind("generation-provider", request.providerHash, () => generationProviderHash(cfg));
    captured.read.snapshot.bind("generation-scenario", policies.scenario, () => hash(JSON.stringify(scenarioGovernance(cfg))));
    captured.read.snapshot.bind("generation-retrieval", policies.retrieval, () => policy("retrieval")); captured.read.snapshot.bind("generation-review", policies.review, () => policy("review"));
    const input: Omit<GenerationInput, "inputHash"> = { version: 1, kind: "maintenance-generation-input", runId, projectId: request.selection.projectId, createdAt, request, protocolHash,
        source: captured.source, triggerIntegrityHash: captured.trigger.integrityHash, generationId: captured.state.activeGenerationId, targetLedgerHash: captured.targetLedgerHash, evidence: captured.evidence, evidenceBytes: captured.evidenceBytes, policies,
        model: { type: model.type, model: model.model, maxTokens: request.budget.maxTokens, timeoutMs: request.budget.timeoutMs }, prompt: generationPrompt(request, captured.evidence) };
    return { input: parseGenerationInput({ ...input, inputHash: generationInputHash(input) }), captured, model: { ...model, maxTokens: request.budget.maxTokens, timeoutMs: request.budget.timeoutMs, maxRetries: 0 } };
}
export async function verifyGenerationCurrent(cfg: ProjectConfig, input: GenerationInput, accountRead?: (bytes: number) => void) {
    const fresh = await captureGeneration(cfg, input.request, input.runId, input.createdAt, accountRead);
    if (fresh.input.inputHash !== input.inputHash) throw new Error("generation-source-stale");
    await fresh.captured.verify(); return fresh;
}
