/** 保存语义分析只读投影，GET不发请求/建缓存/补回执，原字节与原生当前性双层复核。 */
import { QuerySnapshot, QueryError } from "./query-snapshot";
import { semanticSuggestionHash } from "./semantic-memory-review";
import { inspectSemanticMemory } from "./semantic-memory";
import { semanticMemoryDirectory } from "./semantic-memory-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
export async function querySemanticMemory(snapshot: QuerySnapshot, params: Record<string, string>) {
    if (!params.analysisId)
        throw new QueryError(400, "semantic-analysis-required");
    const read = () => inspectSemanticMemory(snapshot.cfg, params.analysisId!, n => snapshot.accountNativeReads(n)), value = await read(), dir = semanticMemoryDirectory(params.analysisId);
    // 固定目录全部文件原字节进快照，候选正文仅为原生已授权记忆；无外部服务响应正文。
    const pending = [dir];
    while (pending.length) {
        const relative = pending.pop()!;
        if (relative === dir) {
            for (const f of ["input.json", "start.json", "run.json", "failure.json", "observations.json", "manifest.json"])
                snapshot.read(`${relative}/${f}`, 32000000);
            for (const f of snapshot.list(`${relative}/requests`, 200))
                snapshot.read(`${relative}/requests/${f}`, 16000);
            for (const ns of snapshot.list(`${relative}/cache`, 1, "directory"))
                pending.push(`${relative}/cache/${ns}`);
        }
        else
            for (const file of snapshot.list(relative, 129))
                snapshot.read(`${relative}/${file}`, 1000000);
    }
    snapshot.bind("semantic-maintenance", digest(value), async () => digest(await read()));
    const section = params.section ?? "suggestions";
    if (!["suggestions", "candidates", "requests", "coverage"].includes(section))
        throw new QueryError(400, "semantic-section-invalid");
    return { data: { status: value.status, freshness: value.freshness, analysisId: params.analysisId, inputHash: value.input.inputHash, coverage: value.input.coverage, observation: value.observation ? { ...value.observation, suggestions: undefined, vectors: undefined } : null, missingReceipts: value.missingReceipts, limitations: "仅语义候选，未审核、未转换、不进入任务上下文" }, items: section === "suggestions" ? value.observation?.suggestions.map(s => ({ ...s, suggestionHash: semanticSuggestionHash(value.input.inputHash, s), sources: s.references.map(ref => value.input.candidates.find(c => c.reference === ref)) })) ?? [] : section === "candidates" ? value.input.candidates : section === "requests" ? value.attempts.map(a => ({ ...a, receipt: value.receipts.find(r => r.id === a.id) ?? null })) : [value.input.coverage] };
}
