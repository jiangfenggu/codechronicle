import { queryCandidateAction } from "./candidate-web-query";
import { queryGenerationWeb } from "./generation-web-query";
/** 固定只读路由投影；分页、预算与发布前核验由既有ProjectQueryService统一处理。 */
import { QueryError, type QuerySnapshot } from "./query-snapshot";
import { WorkflowRead, candidateSummary } from "./workflow-read";
import { CANDIDATE_BUNDLES, CANDIDATE_IMPORTS } from "./candidate-store";
import { GENERATION_RUNS } from "./generation-store";
import { buildWorkflowReport, workflowMarkdown, workflowSelection } from "./workflow-report";
import { EvolutionGovernanceBudgetError } from "./evolution-governance-store";
export const WORKFLOW_KEYS: Record<string, string[]> = {
    "generation-options": [], "generation-source": ["id", "kind"], "generation-preview": ["id"],
    "candidate-action": ["id"],
    "generation-runs": ["limit", "cursor"], "generation-run": ["id", "section", "limit", "cursor"],
    "candidate-bundles": ["limit", "cursor"], "candidate-bundle": ["id", "section", "limit", "cursor"],
    "candidate-imports": ["limit", "cursor"], "candidate-import": ["id"],
    "memory-closure-report": ["triggerIds", "runIds", "bundleIds", "operationIds", "commandIds", "jobIds", "includeBodies", "format"],
};
function section(value: string | undefined, allowed: string[]) { const name = value ?? allowed[0]!; if (!allowed.includes(name)) throw new QueryError(400, "workflow-section-invalid"); return name; }
/** 文本按字符切段后再分页，外层始终按UTF8 JSON实际字节检查响应，避免长prompt一次挤爆界面。 */
function textRows(value: string | null) {
    if (value === null) return [];
    const rows = [];
    for (let start = 0; start < value.length;) {
        let end = Math.min(value.length, start + 8000);
        // UTF-16代理对不能被切开，否则emoji在两页会各显示半个替换字符。
        if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
        rows.push({ segment: rows.length + 1, text: value.slice(start, end) }); start = end;
    }
    return rows;
}
export async function queryWorkflow(s: QuerySnapshot, route: string, p: Record<string, string>): Promise<{ data: Record<string, unknown>; items?: unknown[] }> {
    try { return await selectWorkflow(s, route, p); }
    catch (error) { if (error instanceof EvolutionGovernanceBudgetError) throw new QueryError(413, "workflow-read-budget"); throw error; }
}
async function selectWorkflow(s: QuerySnapshot, route: string, p: Record<string, string>): Promise<{ data: Record<string, unknown>; items?: unknown[] }> {
    if (["generation-options", "generation-source", "generation-preview"].includes(route)) return queryGenerationWeb(s, route, p);
    if(route==="candidate-action")return queryCandidateAction(s,p.id??"");
    const r = new WorkflowRead(s);
    if (route === "generation-runs") {
        const items = r.list(GENERATION_RUNS, "directory", 1000).map(id => { const run = r.run(id); return { id, status: run.status, createdAt: run.input.createdAt, repository: run.input.request.selection.repository, kind: run.input.request.selection.kind, requestCount: run.requestCount, missingReceipt: run.missingReceipt, inputHash: run.input.inputHash, freshness: "not-evaluated-select-detail" }; });
        return { data: { status: items.length ? "observed" : "not-built", execution: "read-only-no-replay" }, items };
    }
    if (route === "candidate-bundles") {
        const items = r.list(CANDIDATE_BUNDLES, "directory", 1000).map(id => { const b = r.bundle(id); return candidateSummary(b.bundle, b.review); });
        return { data: { status: items.length ? "observed" : "not-built", execution: "read-only-no-import" }, items };
    }
    if (route === "candidate-imports") {
        const items = r.list(CANDIDATE_IMPORTS, "directory", 1000).map(id => { const operation = r.operation(id), status = r.status(id); return { id, kind: operation?.command.kind ?? null, bundleId: operation?.command.bundleId ?? null, status: status.status, resultRecorded: status.resultRecorded, laterRevisions: status.laterRevisions }; });
        return { data: { status: items.length ? "observed" : "not-built", execution: "read-only-native-receipts" }, items };
    }
    if (route === "generation-run") {
        const id = r.id(p.id ?? ""), run = r.run(id), selection = section(p.section, ["requests", "input", "prompt", "output", "evidence", "materializations"]), input = run.input;
        const materializations = r.materializations(id);
        const data = { runId: id, status: run.status, freshness: await r.freshness("run", id), inputHash: input.inputHash, kind: input.request.selection.kind, repository: input.request.selection.repository, requestCount: run.requestCount, missingReceipt: run.missingReceipt, costs: run.costs, elapsedMs: null, section: selection, execution: "read-only-no-request" };
        const items = selection === "requests" ? [{ requestCount: run.requestCount, hashes: run.hashes, receipt: run.receipt, budget: input.request.budget }] : selection === "input" ? [{ model: input.model, query: input.request.query, evidenceReferences: input.request.selection.evidenceReferences, eventReferences: input.request.selection.eventReferences, sourceTriggerId: input.request.selection.sourceTriggerId, sourceHashes: input.source.files, policies: input.policies }] : selection === "prompt" ? textRows(input.prompt) : selection === "output" ? textRows(run.output) : selection === "materializations" ? materializations : [...input.evidence.files, ...input.evidence.commits, ...input.evidence.events, ...input.evidence.artifacts];
        return { data, items };
    }
    if (route === "candidate-bundle") {
        const id = r.id(p.id ?? ""), saved = r.bundle(id), b = saved.bundle, selection = section(p.section, ["drafts", "evidence", "review", "coverage"]);
        const data = { ...candidateSummary(b, saved.review), freshness: await r.freshness("bundle", id), section: selection, execution: "read-only-independent-review-not-native-acceptance" };
        return { data, items: selection === "drafts" ? b.request.drafts : selection === "evidence" ? [...b.evidence.files, ...b.evidence.commits, ...b.evidence.events, ...b.evidence.artifacts, ...b.evidence.relations] : selection === "review" ? saved.review ? [saved.review] : [] : [b.coverage] };
    }
    if (route === "candidate-import") {
        const id = r.id(p.id ?? ""), op = r.operation(id), status = r.status(id);
        return { data: { ...status, kind: op?.command.kind ?? null, bundleId: op?.command.bundleId ?? null, nativeReview: status.receipt ? r.native(status.receipt, true) : [], execution: "read-only-no-recovery" } };
    }
    if (route === "memory-closure-report") {
        if (p.format !== undefined && !["json", "markdown"].includes(p.format)) throw new QueryError(400, "workflow-report-format-invalid");
        const report = await buildWorkflowReport(r, workflowSelection(p));
        return { data: { status: "observed", reportHash: report.reportHash, report, ...(p.format === "markdown" ? { markdown: workflowMarkdown(report) } : {}), execution: "read-only-no-file-write" } };
    }
    throw new QueryError(404, "workflow-route-not-found");
}
