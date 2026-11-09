/**
 * 术语应用服务：候选提取不等于接受别名，账本候选/人审不改 K/X，也不接入检索排名。
 * Java 对照：领域 DTO + Repository + 持一次锁的应用服务；每个写入绑定完整原文和稳定命令ID。
 */
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { withProjectLock, safeJoin } from "./paths";
import { assertCacheRoot } from "./cache-storage";
import { projectIdentity } from "./identity";
import { parseEvolutionConfig } from "./evolution-config";
import { readTermSources } from "./term-input";
import { parseTermRequest, parseTermDraft, parseTermReview, extractTermCandidates, nativeTermId, TERM_LIMITS } from "./term-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { readTermLedger, saveTermLedger, readTermBundle, writeTermBundle, listTermBundles, termBundleDirectory, termLedgerByteHash } from "./term-store";
import { writeEvolution } from "./evolution-store";
import { QueryError } from "./query-snapshot";
import { taskSignal } from "../cancellation";
import type { ProjectConfig } from "./types";
import type { TermRequest, TermBundle, TermDraftInput, TermReviseInput, TermReviewInput, TermRevision, TermLedger, TermOperation, TermHooks } from "./term-types";
const reference = (r: TermRevision) => `T:${r.termId}:${r.revision}`;
function enabled(cfg: ProjectConfig) { assertCacheRoot(cfg.output); if (!parseEvolutionConfig(cfg.memoryEvolution)?.enabled)
    throw new Error("术语写入需要显式启用本地 memoryEvolution"); taskSignal()?.throwIfAborted(); }
/**
 * 显式提取独立候选，先封存输入，再核验并发布 manifest；没有 manifest 不代表成功。
 * @param raw 完整修订白名单、单仓库、语言和需定位的原文短语。
 * @returns 一次独立 analysisId 与候选包摘要。候选不追加到术语账本，也不改变 K/X。
 * @throws 预算、旧修订、来源漂移或取消时拒绝；已开始的失败材料仍保留。
 */
export async function planTerms(cfg: ProjectConfig, raw: TermRequest, hooks: TermHooks = {}) {
    const request = parseTermRequest(raw);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead);
        if (listTermBundles(cfg.output, budget).length >= 1000)
            throw new Error("术语分析历史达到1000份");
        const input = await readTermSources(cfg, request, budget.charge), analysisId = randomUUID(), createdAt = new Date().toISOString(), dir = termBundleDirectory(analysisId);
        fs.mkdirSync(safeJoin(cfg.output, dir), { recursive: true });
        writeEvolution(cfg.output, `${dir}/start.json`, { version: 1, kind: "term-start", analysisId, projectId: input.read.input.projectId, createdAt, requestHash: digest(request) }, 16000);
        try {
            const candidates = extractTermCandidates(request, input.sources), body = { version: 1 as const, kind: "term-candidates" as const, analysisId, projectId: input.read.input.projectId, createdAt, policyHash: input.policyHash, request, input: input.read.input, sources: input.sources, candidates, coverage: { sources: input.sources.length, fields: input.sources.reduce((n, s) => n + s.fields.length, 0), occurrences: candidates.reduce((n, c) => n + c.occurrences.length, 0), candidates: candidates.length, limitations: ["连续汉字按原段保留，未执行短语分词或语义同义推断。", "候选仅表示原文词形；需独立人工确认，未启用别名排名。", "来源通过基础状态核对，无任务时不声明场景资格。"] } }, bundle: TermBundle = { ...body, bundleHash: digest(body) };
            if (Buffer.byteLength(JSON.stringify(bundle, null, 2)) + 1 > input.read.settings.maxOutputBytes)
                throw new Error("术语输出超过演进字节预算");
            await hooks.beforeCommit?.();
            await input.read.snapshot.verify();
            taskSignal()?.throwIfAborted();
            writeTermBundle(cfg.output, bundle);
            await input.read.snapshot.verify();
            return { status: "complete", analysisId, bundleHash: bundle.bundleHash, coverage: bundle.coverage };
        }
        catch (error) {
            writeEvolution(cfg.output, `${dir}/failure.json`, { version: 1, kind: "term-failure", analysisId, status: taskSignal()?.aborted ? "interrupted" : "failed" }, 16000);
            throw error;
        }
    });
}
function bundleFor(cfg: ProjectConfig, id: string, budget: EvolutionGovernanceBudget) { const result = readTermBundle(cfg.output, id, budget); budget.charge(4096); if (!result?.bundle || result.bundle.projectId !== projectIdentity(cfg))
    throw new Error("术语需要完整同项目候选分析"); return result.bundle; }
async function currentBundle(cfg: ProjectConfig, bundle: TermBundle, budget: EvolutionGovernanceBudget) { const actual = await readTermSources(cfg, bundle.request, budget.charge); if (actual.read.input.basisHash !== bundle.input.basisHash || actual.policyHash !== bundle.policyHash || digest(actual.sources) !== digest(bundle.sources))
    throw new Error("术语分析或原文出处已变化，请重新提取"); return actual; }
/** 从已保存候选组合原词。只返回有出处的数据，canonical 也必须属于所选候选。 */
function content(bundle: TermBundle, input: TermDraftInput) { const candidates = input.candidateIds.map(id => { const c = bundle.candidates.find(c => c.id === id); if (!c)
    throw new Error("术语候选不属于已绑定分析"); return c; }); if (!candidates.some(c => c.normalized === input.canonicalForm))
    throw new Error("规范词必须来自已选择原词"); const occurrences = candidates.flatMap(c => c.occurrences); if (occurrences.length > TERM_LIMITS.draftOccurrences)
    throw new Error("术语所选出处超过256项，请缩小原生白名单"); return { canonicalForm: input.canonicalForm, originalForms: [...new Set(occurrences.map(o => o.original))], language: bundle.request.language, repositories: [bundle.request.scope], sourceOccurrences: occurrences, analysisId: bundle.analysisId, analysisHash: bundle.bundleHash, candidateIds: input.candidateIds }; }
function replay(ledger: TermLedger, id: string, action: TermOperation["action"], requestHash: string) { const operation = ledger.appliedOperations.find(o => o.operationId === id); if (!operation)
    return null; if (operation.action !== action || operation.requestHash !== requestHash)
    throw new Error("术语操作ID已绑定其他内容"); const revision = ledger.revisions.find(r => reference(r) === operation.outputReference)!; return { status: "committed", replayed: true, revision, operation }; }
function latest(ledger: TermLedger, id: string) { return ledger.revisions.filter(r => r.termId === id).at(-1); }
async function commit(cfg: ProjectConfig, ledger: TermLedger, body: Omit<TermRevision, "recordHash">, operation: Omit<TermOperation, "outputReference" | "recordHash">, budget: EvolutionGovernanceBudget, hooks: TermHooks, verify: () => Promise<void>) {
    const revision: TermRevision = { ...body, recordHash: digest(body) }, receipt: TermOperation = { ...operation, outputReference: reference(revision), recordHash: revision.recordHash };
    const next = { ...ledger, revisions: [...ledger.revisions, revision], appliedOperations: [...ledger.appliedOperations, receipt] }, byteHash = termLedgerByteHash(cfg.output, budget.charge);
    await hooks.beforeCommit?.();
    await verify();
    if (termLedgerByteHash(cfg.output, budget.charge) !== byteHash)
        throw new Error("术语账本原字节在提交前变化");
    taskSignal()?.throwIfAborted();
    saveTermLedger(cfg.output, next, ledger, budget);
    await hooks.afterCommit?.();
    return { status: "committed", replayed: false, revision, operation: receipt };
}
/**
 * 操作者将有出处的候选组合成术语；revise 仍回到 candidate，旧批准不继承。
 * termId 绑定初始规范词，改 canonicalForm 不重新计算 ID，类似 Java 聚合稳定主键。
 * 每次只追加一个修订及其幂等回执；重复命令只读原结果，变更参数不能复用 operationId。
 */
export async function proposeTerm(cfg: ProjectConfig, raw: TermDraftInput | TermReviseInput, revise = false, hooks: TermHooks = {}) {
    const input = parseTermDraft(raw, revise), action = revise ? "revise" : "propose", requestHash = digest([action, input]);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), project = projectIdentity(cfg), ledger = readTermLedger(cfg.output, project, budget), existing = replay(ledger, input.operationId, action, requestHash);
        if (existing)
            return existing;
        const bundle = bundleFor(cfg, input.analysisId, budget);
        if (bundle.bundleHash !== input.analysisHash)
            throw new Error("术语分析摘要不符");
        const read = await currentBundle(cfg, bundle, budget), draft = content(bundle, input), old = revise ? latest(ledger, (input as TermReviseInput).termId) : undefined;
        const termId = old?.termId ?? nativeTermId(project, bundle.request.scope, bundle.request.language, draft.canonicalForm);
        if (revise) {
            const r = input as TermReviseInput;
            if (!old || old.revision !== r.revision || old.recordHash !== r.expectedHash || old.language !== draft.language || digest(old.repositories) !== digest(draft.repositories))
                throw new Error("术语修订需要精确最新版本且不能更换作用域/语言");
        }
        else if (latest(ledger, termId))
            throw new Error("同范围初始规范词已存在，请显式修订，不能覆盖");
        const body = { termId, revision: old ? old.revision + 1 : 1, initialForm: old?.initialForm ?? draft.canonicalForm, ...draft, decision: "candidate" as const, lifecycle: "active" as const, createdAt: new Date().toISOString(), note: input.note, previousRef: old ? reference(old) : null };
        return commit(cfg, ledger, body, { operationId: input.operationId, action, requestHash }, budget, hooks, async () => { await read.read.snapshot.verify(); if (digest(bundleFor(cfg, bundle.analysisId, budget)) !== digest(bundle))
            throw new Error("术语候选包发布前变化"); });
    });
}
/**
 * 精确术语人审。accept/reject 核对 candidate 与来源；revoke 仅收回 accepted，允许原来源已过期。
 * @returns 同账本原子回执与新历史修订；不修改 K/X 的决定、场景规则或任何检索请求。
 */
export async function reviewTerm(cfg: ProjectConfig, raw: TermReviewInput, hooks: TermHooks = {}) {
    const input = parseTermReview(raw), requestHash = digest([input.decision, input]);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), ledger = readTermLedger(cfg.output, projectIdentity(cfg), budget), existing = replay(ledger, input.operationId, input.decision, requestHash);
        if (existing)
            return existing;
        const old = latest(ledger, input.termId);
        if (!old || old.revision !== input.revision || old.recordHash !== input.expectedHash)
            throw new Error("术语审核所见完整修订已变化");
        if (input.decision === "revoke" ? old.decision !== "accepted" : old.decision !== "candidate")
            throw new Error("接受/驳回仅针对候选，撤销仅针对已接受术语");
        const bundle = bundleFor(cfg, old.analysisId, budget);
        if (bundle.bundleHash !== old.analysisHash)
            throw new Error("术语原分析不符");
        const draft = content(bundle, { analysisId: old.analysisId, analysisHash: old.analysisHash, candidateIds: old.candidateIds, canonicalForm: old.canonicalForm, note: old.note, operationId: input.operationId });
        if (digest(draft.sourceOccurrences) !== digest(old.sourceOccurrences) || digest(draft.originalForms) !== digest(old.originalForms))
            throw new Error("术语出处与保存候选不符");
        // 撤销是收回已接受权限，允许来源现已失效；仍绑定旧完整内容和保存分析，不能改出处。
        const read = input.decision === "revoke" ? null : await currentBundle(cfg, bundle, budget), { recordHash, ...previous } = old, body = { ...previous, revision: old.revision + 1, decision: input.decision === "accept" ? "accepted" as const : input.decision === "reject" ? "rejected" as const : "revoked" as const, lifecycle: input.decision === "revoke" ? "revoked" as const : "active" as const, createdAt: new Date().toISOString(), note: input.note, previousRef: reference(old) };
        return commit(cfg, ledger, body, { operationId: input.operationId, action: input.decision, requestHash }, budget, hooks, async () => { await read?.read.snapshot.verify(); if (digest(bundleFor(cfg, bundle.analysisId, budget)) !== digest(bundle))
            throw new Error("术语历史分析变化"); });
    });
}
function budgets(error: unknown) { if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status) || taskSignal()?.aborted)
    throw error; }
export async function inspectTermCandidates(cfg: ProjectConfig, id: string, hooks: TermHooks = {}) { const budget = new EvolutionGovernanceBudget(hooks.accountRead), stored = readTermBundle(cfg.output, id, budget); if (!stored)
    return { status: "not-found", bundle: null }; if (stored.start.projectId !== projectIdentity(cfg))
    throw new Error("术语分析身份不符"); let status = stored.status; if (stored.bundle)
    try {
        const actual = await currentBundle(cfg, stored.bundle, budget);
        await actual.read.snapshot.verify();
    }
    catch (error) {
        budgets(error);
        status = "stale";
    } if (digest(readTermBundle(cfg.output, id, budget)) !== digest(stored))
    throw new Error("术语查询期间文件变化"); return { status, bundle: stored.bundle }; }
export async function inspectTerms(cfg: ProjectConfig, termId?: string, hooks: TermHooks = {}) {
    if (termId !== undefined && !/^[a-f0-9]{24}$/.test(termId))
        throw new Error("术语条目ID无效");
    const budget = new EvolutionGovernanceBudget(hooks.accountRead), ledger = readTermLedger(cfg.output, projectIdentity(cfg), budget), bytes = termLedgerByteHash(cfg.output, budget.charge);
    const newest = new Map(ledger.revisions.map(r => [r.termId, r.revision])), rows = termId ? ledger.revisions.filter(r => r.termId === termId) : ledger.revisions.filter(r => newest.get(r.termId) === r.revision), analyses = new Map<string, Awaited<ReturnType<typeof inspectTermCandidates>>>();
    for (const row of rows)
        if (!analyses.has(row.analysisId))
            analyses.set(row.analysisId, await inspectTermCandidates(cfg, row.analysisId, { accountRead: budget.charge }));
    const items = rows.map(row => { const analysis = analyses.get(row.analysisId)!; if (analysis.bundle?.bundleHash !== row.analysisHash)
        throw new Error("术语保存分析缺失或摘要不符"); const draft = content(analysis.bundle, { analysisId: row.analysisId, analysisHash: row.analysisHash, candidateIds: row.candidateIds, canonicalForm: row.canonicalForm, note: row.note, operationId: "0".repeat(32) }); if (digest(draft.sourceOccurrences) !== digest(row.sourceOccurrences))
        throw new Error("术语历史出处不符"); return { record: row, sources: analysis.bundle.sources.filter(source=>row.sourceOccurrences.some(occurrence=>occurrence.reference===source.reference)), latest: newest.get(row.termId) === row.revision, sourceCurrent: analysis.status === "complete", ranking: cfg.memoryEvolution?.aliasRanking?"enabled-for-qualified-candidates":"disabled", scenario: "not-evaluated-no-task" }; });
    await hooks.beforeCommit?.();
    for (const [id, observed] of analyses)
        if (digest(await inspectTermCandidates(cfg, id, { accountRead: budget.charge })) !== digest(observed))
            throw new Error("术语来源查询期间变化");
    if (termLedgerByteHash(cfg.output, budget.charge) !== bytes || digest(readTermLedger(cfg.output, ledger.projectId, budget)) !== digest(ledger))
        throw new Error("术语账本查询期间变化");
    return { status: ledger.revisions.length ? "complete" : "not-built", projectId: ledger.projectId, items };
}
