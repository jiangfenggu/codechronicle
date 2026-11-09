/** 工作台生成准备与发送预览：只读固定配置和原生材料，不读取凭证值或建索引。 */
import { QueryError, type QuerySnapshot } from "./query-snapshot";
import { WorkflowRead } from "./workflow-read";
import { generationModel, generationProviderHash } from "./generation-validation";
import { parseEventLedger } from "./events";
import { modelAttempt } from "../ai/model-execution";
import type { HttpAi } from "../ai/client";

export async function queryGenerationWeb(s: QuerySnapshot, route: string, p: Record<string, string>) {
    if (route === "generation-options") {
        const cfg = s.cfg, allowed = cfg.server?.allowedActions ?? [], task = cfg.web?.allowTasks === true && cfg.memoryEvolution?.enabled === true;
        let provider: { providerHash: string; type: string; model: string; maxTokens: number; timeoutMs: number } | null = null;
        try { const model = generationModel(cfg); provider = { providerHash: generationProviderHash(cfg), type: model.type, model: model.model, maxTokens: model.maxTokens!, timeoutMs: model.timeoutMs }; } catch { /* 未配置保持只读解释，不能回显端点/凭证环境名称。 */ }
        return { data: { projectId: s.projectId, provider, actions: {
            candidatePlan: task && allowed.includes("candidate-plan"), generationPlan: task && !!provider && allowed.includes("generation-plan"),
            generationRun: task && !!provider && cfg.web?.allowGeneration === true && allowed.includes("generation-run"), materialize: task && allowed.includes("generation-materialize"),
        }, execution: "read-only-no-credential-read" } };
    }
    const r = new WorkflowRead(s);
    if (route === "generation-source") {
        if (!["knowledge", "experience"].includes(p.kind ?? "")) throw new QueryError(400, "generation-kind-invalid");
        const trigger = r.trigger(p.id ?? ""), a = trigger.accepted;
        if (trigger.status !== "complete" || !trigger.resultHash) throw new QueryError(409, "generation-trigger-incomplete");
        const state = r.target(a.repository, a.targetRef), index = s.requireIndex();
        if (state.activeGenerationId !== (a.generationId ?? null)) throw new QueryError(409, "generation-trigger-historical");
        const files = index.files.filter(f => f.repo === a.repository), commits = index.history[a.repository]?.entries ?? [];
        const events = parseEventLedger(s.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, s.projectId!).filter(e => e.repositories.length === 1 && e.repositories[0] === a.repository);
        return { data: { projectId: s.projectId, repository: a.repository, sourceTriggerId: a.triggerId, sourceAcceptedHash: trigger.acceptedHash, sourceResultHash: trigger.resultHash,
            sourceReferences: [...files.slice(0, 200).map(f => ({ reference: `F:${f.id}`, description: f.path })), ...commits.slice(0, 100).map(c => ({ reference: `C:${a.repository}:${c.sha}`, description: c.subject }))],
            eventReferences: events.slice(0, 100).map(e => ({ reference: e.id, description: e.summary })),
            omitted: Math.max(0, files.length - 200) + Math.max(0, commits.length - 100) + Math.max(0, events.length - 100), execution: "read-only-select-explicit-references-native-plan-revalidates" } };
    }
    if (route === "generation-preview") {
        const run = r.run(p.id ?? ""), freshness = await r.freshness("run", run.input.runId);
        const attempt = modelAttempt({ ...run.input.model, baseUrl: "http://127.0.0.1", maxRetries: 0 } as HttpAi, run.input.prompt);
        return { data: { runId: run.input.runId, inputHash: run.input.inputHash, status: run.status, freshness, prompt: run.input.prompt, inputBytes: attempt.inputBytes, bodyBytes: attempt.bodyBytes,
            model: run.input.model, budget: run.input.request.budget, selection: run.input.request.selection, output: run.output, materializations: r.materializations(run.input.runId),
            requestCount: run.requestCount, receipt: run.receipt, costs: run.costs, execution: "read-only-no-request-no-materialize" } };
    }
    throw new QueryError(404, "generation-query-invalid");
}
