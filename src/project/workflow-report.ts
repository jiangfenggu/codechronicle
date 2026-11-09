/**
 * 只读闭环报告：只对明确选择及其依赖出报告，不推断未选定的其他导入，也不伪造质量评分。
 * 导出JSON/Markdown纯文本，默认去除全文；所有状态由原生Repository验证后投影。
 */
import { QueryError } from "./query-snapshot";
import { WorkflowRead } from "./workflow-read";
import { candidateDigest } from "./candidate-validation";
import { JOB_UUID } from "./job-store";
export interface WorkflowSelection { triggerIds: string[]; runIds: string[]; bundleIds: string[]; operationIds: string[]; commandIds?: string[]; jobIds?: string[]; includeBodies: boolean }
export function workflowSelection(params: Record<string, string>): WorkflowSelection {
    const ids = (key: string, length: number) => {
        if (params[key] === undefined || params[key] === "") return [];
        const values = params[key]!.split(",");
        if (values.length > 16 || values.some(id => !new RegExp(`^[a-f0-9]{${length}}$`).test(id)) || new Set(values).size !== values.length) throw new QueryError(400, "workflow-report-selection-invalid");
        return values.sort();
    };
    if (params.includeBodies !== undefined && !["true", "false"].includes(params.includeBodies)) throw new QueryError(400, "workflow-report-body-option-invalid");
    const result = { triggerIds: ids("triggerIds", 64), runIds: ids("runIds", 32), bundleIds: ids("bundleIds", 32), operationIds: ids("operationIds", 32), includeBodies: params.includeBodies === "true" };
    const commandIds = params.commandIds ? params.commandIds.split(",") : [];
    if (commandIds.some(id => !JOB_UUID.test(id)) || new Set(commandIds).size !== commandIds.length) throw new QueryError(400, "workflow-report-command-invalid");
    const jobIds = params.jobIds ? params.jobIds.split(",") : [];
    if (jobIds.some(id => !JOB_UUID.test(id)) || new Set(jobIds).size !== jobIds.length) throw new QueryError(400, "workflow-report-job-invalid");
    const count = result.triggerIds.length + result.runIds.length + result.bundleIds.length + result.operationIds.length + commandIds.length + jobIds.length;
    if (!count || count > 16) throw new QueryError(400, "workflow-report-explicit-selection-required"); return { ...result, commandIds: commandIds.sort(), jobIds: jobIds.sort() };
}
/** 不将跨K/X各自完成合成为整体业务通过。导出完整性与资料当前性也分别报告。 */
export async function buildWorkflowReport(read: WorkflowRead, selection: WorkflowSelection) {
    const webCommands = (selection.commandIds ?? []).map(id => read.command(id));
    const serviceJobs = (selection.jobIds ?? []).map(id => read.job(id));
    for (const id of selection.triggerIds) read.trigger(id);
    for (const id of selection.runIds) read.materializations(id);
    for (const id of selection.bundleIds) read.bundle(id);
    for (const id of selection.operationIds) read.status(id);
    // 只包含明确依赖：选择run可带出其已materialize的bundle，选择bundle不全库猜测导入。
    for (const id of [...read.runs.keys()]) read.materializations(id);
    const selectedTriggerIds = new Set(read.triggers.keys());
    const triggers = [...selectedTriggerIds].sort().map(id => {
        const run = read.trigger(id), a = run.accepted, target = read.target(a.repository, a.targetRef);
        return { triggerId: id, status: run.status, repository: a.repository, targetRef: a.targetRef, predecessorSHA: a.predecessorSHA, commitSHA: a.commitSHA, generationId: a.generationId ?? null,
            activeGenerationId: target.activeGenerationId, generationGaps: read.generations(a.repository, a.targetRef), acceptedHash: run.acceptedHash, resultHash: run.resultHash, coverage: (run.analysis as { coverage?: unknown } | null)?.coverage ?? null,
            closedGenerations: target.history.map(h => ({ generationId: h.generationId, completed: h.completed, pending: h.pending ? { triggerId: h.pending.accepted.triggerId, status: h.pending.status } : null })) };
    });
    const generations = [];
    for (const [id, run] of [...read.runs].sort(([a], [b]) => a < b ? -1 : 1)) generations.push({ runId: id, status: run.status, freshness: await read.freshness("run", id), inputHash: run.input.inputHash,
        repository: run.input.request.selection.repository, sourceTriggerId: run.input.request.selection.sourceTriggerId, requestCount: run.requestCount, missingReceipt: run.missingReceipt, receipt: run.receipt, costs: "not-measured", elapsedMs: null,
        requestBudget: run.input.request.budget, evidenceReferences: run.input.request.selection.evidenceReferences, eventReferences: run.input.request.selection.eventReferences,
        materializations: read.materializations(id), ...(selection.includeBodies ? { prompt: run.input.prompt, output: run.output } : {}) });
    const candidates = [];
    for (const [id, saved] of [...read.bundles].sort(([a], [b]) => a < b ? -1 : 1)) {
        const b = saved.bundle;
        candidates.push({ bundleId: id, planHash: b.bundleHash, kind: b.request.kind, repository: b.request.repository, origin: b.origin, freshness: await read.freshness("bundle", id), runId: b.generation?.runId ?? null,
            sourceTriggerId: b.request.sourceTriggerId, candidateCount: b.request.drafts.length,
            evidence: { files: b.evidence.files.map(f => ({ reference: f.reference, hash: f.hash, lines: f.lines })), commits: b.evidence.commits.map(c => ({ reference: c.reference, hash: c.hash, truncated: c.record.truncated })), events: b.evidence.events.map(e => ({ reference: e.reference, hash: e.hash })), artifacts: b.evidence.artifacts },
            coverage: b.coverage, review: saved.review ? { decision: saved.review.decision, origin: saved.review.origin, reviewHash: saved.review.reviewHash, operationId: saved.review.operationId, ...(selection.includeBodies ? { note: saved.review.note } : {}) } : null,
            ...(selection.includeBodies ? { drafts: b.request.drafts, fullEvidence: b.evidence } : {}) });
    }
    const operationIds = [...new Set([...selection.operationIds, ...webCommands.filter(c => c.action === "candidate-import" && c.outcome).map(c => c.outcome!.operationId)])].sort();
    const imports = operationIds.map(id => {
        const state = read.status(id), operation = read.operation(id);
        return { ...state, kind: operation?.command.kind ?? null, bundleId: operation?.command.bundleId ?? null, nativeReview: state.receipt ? read.native(state.receipt, selection.includeBodies) : [] };
    });
    const body = { version: 1, kind: "memory-closure-report", projectId: read.snapshot.projectId!, selection, integrity: "verified-selected-records", sourceFreshness: read.snapshot.freshness,
        triggers, generations, candidates, imports, webCommands, serviceJobs, informationRetention: "not-measured", realGenerationQuality: "not-measured", costs: "not-measured",
        coverage: { selected: selection.triggerIds.length + selection.runIds.length + selection.bundleIds.length + selection.operationIds.length + (selection.commandIds?.length ?? 0) + (selection.jobIds?.length ?? 0), triggers: triggers.length, generations: generations.length, candidates: candidates.length, imports: imports.length, webCommands: webCommands.length, serviceJobs: serviceJobs.length, unselectedImports: "not-enumerated" },
        limitations: ["报告仅核对选定材料链，未选导入不推断为不存在。", "独立检查accept仅批准导入candidate，原生人审另列。", "来源当前不代表本次任务场景匹配；没有业务测试/合并/部署结论。", "未有独立真实评审材料，信息保留与模型质量保持未测。", "没有计时字段时耗时未知，不用文件时间推算。"] };
    return { ...body, reportHash: candidateDigest(body) };
}
export type WorkflowReport = Awaited<ReturnType<typeof buildWorkflowReport>>;
/** Markdown不得把业务文本解析成活动HTML/链接；完整原文放在足够长的代码围栏中。 */
const inline = (v: unknown) => String(v ?? "未知").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\`*_[\]{}()#!|]/g, "\\$&").replace(/[\r\n]/g, " ");
export function workflowMarkdown(report: WorkflowReport): string {
    const lines = ["# 记忆闭环记录", "", `项目：${inline(report.projectId)}`, `报告摘要：${report.reportHash}`, "", "材料链可核对不等于业务验证通过。信息保留、真实生成质量及费用：未测。", "", "## 来源与提交", ""];
    for (const t of report.triggers) lines.push(`- ${inline(t.triggerId)}：${inline(t.status)}；仓库 ${inline(t.repository)}；提交 ${inline(t.commitSHA)}。`);
    lines.push("", "## 模型请求", "");
    for (const g of report.generations) lines.push(`- ${inline(g.runId)}：${inline(g.status)}；当前性 ${inline(g.freshness)}；请求 ${g.requestCount}；缺回执 ${g.missingReceipt ? "是" : "否"}；费用未测。`);
    lines.push("", "## 独立候选检查", "");
    for (const c of report.candidates) lines.push(`- ${inline(c.bundleId)}：${inline(c.kind)} / ${inline(c.origin)}；检查 ${inline(c.review?.decision ?? "未检查")}；${c.candidateCount} 条候选；当前性 ${inline(c.freshness)}。`);
    lines.push("", "## 原生导入与人审", "");
    for (const op of report.imports) { lines.push(`- ${inline(op.operationId)}：${inline(op.kind)}；${inline(op.status)}；后来修订 ${op.laterRevisions ? "有" : "无"}。`); for (const r of op.nativeReview) lines.push(`  - ${inline(r.importedReference)} → ${inline(r.latestReference)}：${inline(r.decision)} / ${inline(r.lifecycle)}；来源当前 ${inline(r.sourceCurrent)}；场景未评估。`); }
    lines.push("", "## Web命令与原生事实", "");
    for (const c of report.webCommands ?? []) lines.push(`- ${inline(c.requestId)}：日志 ${inline(c.journalStatus)}；原生 ${inline(c.outcome?.nativeState)}；提交证明 ${inline(c.authority)}。`);
    lines.push("", "## 服务生成任务与原生事实", "");
    for (const j of report.serviceJobs ?? []) lines.push(`- ${inline(j.jobId)}：任务 ${inline(j.jobStatus)}；原生 ${inline(j.native.nativeState)}；证明 ${inline(j.authority)}；已记录请求 ${j.native.requestCount}。`);
    lines.push("", "## 完整记录", "");
    const json = JSON.stringify(report, null, 2); let fenceLength = 3;
    for (const match of json.matchAll(/`+/g)) fenceLength = Math.max(fenceLength, match[0].length + 1);
    const fence = "`".repeat(fenceLength);
    lines.push(`${fence}json`, json, fence, "", "## 独立信息保留评审（尚未填写）", "", "- 评审者：", "- 资料版本与日期：", "- 事实是否保持：未评审", "- 条件与反例是否保持：未评审", "- 来源、作用域与不确定性是否保持：未评审", "- 删除或新增内容及依据：未评审", "- 结论：未测", "");
    return lines.join("\n");
}
