/**
 * 明确关系意图应用服务。发现异常不授权改动；选择动作、保存意图、审核、原生提案批准分别进行。
 * 同一项目只持一次锁。预览和状态只读；所有写入都有精确摘要和发布前复核。
 */
import { withProjectLock } from "./paths";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { projectIdentity } from "./identity";
import { parseEvolutionConfig } from "./evolution-config";
import { readEvolutionInput } from "./evolution-input";
import { loadEvolution, evolutionDirectory } from "./evolution-store";
import { analyzeEvolution } from "./evolution-analysis";
import { accountEvolutionNativeReads } from "./evolution-governance";
import { buildManualMaintenancePlanForReferences, inspectMaintenanceProposal } from "./memory-maintenance";
import { maintenanceGovernance } from "./scenario-config";
import { maintenancePlanHash, parseMaintenanceProposal, saveMaintenanceProposal } from "./maintenance-store";
import { readMaintenanceConversionTarget } from "./maintenance-conversion-target";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError, EvolutionConversionIncompleteError } from "./evolution-governance-store";
import { readRelationRecord, listRelationRecords, writeRelationIntent, writeRelationReview, readRelationConversion, listRelationConversions, writeRelationPrepared, writeRelationResult } from "./evolution-relation-store";
import { parseRelationSelection, parseRelationPreview, parseRelationReviewInput, parseRelationConvertInput, relationHash, relationProposalId } from "./evolution-relation-validation";
import { QueryError } from "./query-snapshot";
import { taskSignal } from "../cancellation";
import type { ProjectConfig, MaintenanceProposal } from "./types";
import type { EvolutionRelationSelection, EvolutionRelationPreview, EvolutionRelationIntent, EvolutionRelationReviewInput, EvolutionRelationReview, EvolutionRelationConvertInput, EvolutionRelationPrepared, EvolutionRelationHooks } from "./evolution-relation-types";
function enabled(cfg: ProjectConfig) { assertCacheRoot(cfg.output); if (!parseEvolutionConfig(cfg.memoryEvolution)?.enabled || !maintenanceGovernance(cfg).enabled || maintenanceGovernance(cfg).useEmbedding)
    throw new Error("关系意图写入需要启用本地演进与原生维护"); taskSignal()?.throwIfAborted(); }
/** 绑定保存分析及两个完整可见最新 K 修订。没有真实目标的孤立关系只能保持提示。 */
function origin(cfg: ProjectConfig, selection: EvolutionRelationSelection, budget: EvolutionGovernanceBudget) {
    const bundle = loadEvolution(cfg.output, selection.analysisId, 32064000, budget.charge);
    budget.charge(4096);
    if (!bundle.analysis || !bundle.input || bundle.start.projectId !== projectIdentity(cfg))
        throw new Error("关系意图需要完整同项目分析");
    const suggestion = bundle.analysis.suggestions.find(s => s.id === selection.suggestionId);
    if (suggestion?.type !== "relation-anomaly" || suggestion.suggestionHash !== selection.expectedHash)
        throw new Error("关系意图需要匹配的关系异常建议");
    const nodes = [selection.ownerRef, selection.targetRef].map(reference => { const n = bundle.analysis!.timeline.nodes.find(n => n.reference === reference); if (!n || n.kind !== "knowledge" || !n.latest || n.omittedLinks !== 0 || !suggestion.references.includes(reference))
        throw new Error("关系来源必须是异常建议中完整可见的最新K；孤立或裁剪来源不能补造"); return n; });
    budget.charge(16000);
    const manifestHash = readCacheFile(cfg.output, `${evolutionDirectory(selection.analysisId)}/manifest.json`, 16000).hash;
    return { bundle, nodes, manifestHash };
}
type Origin = ReturnType<typeof origin>;
/** 原生/保存记录可以过期后供恢复核对，但不能借过期记录构造新的关系计划。 */
function assertOrigin(preview: EvolutionRelationPreview, source: Origin) {
    if (preview.projectId !== source.bundle.start.projectId || preview.basisHash !== source.bundle.start.basisHash || preview.manifestHash !== source.manifestHash || preview.plan.sources.some((s, i) => s.reference !== source.nodes[i]!.reference || s.contentHash !== source.nodes[i]!.recordHash))
        throw new Error("关系意图与保存分析来源绑定不符");
}
async function prepare(cfg: ProjectConfig, raw: EvolutionRelationSelection, budget: EvolutionGovernanceBudget, reanalyze = false) {
    const selection = parseRelationSelection(raw), source = origin(cfg, selection, budget), read = await readEvolutionInput(cfg, source.bundle.input!.options, budget.charge);
    if (read.input.basisHash !== source.bundle.start.basisHash)
        throw new Error("关系分析已过期，请显式生成新分析");
    if (reanalyze && digest(analyzeEvolution(read, cfg, selection.analysisId, source.bundle.start.createdAt)) !== digest(source.bundle.analysis))
        throw new Error("关系分析与原生确定性结果不符");
    accountEvolutionNativeReads(read, budget);
    const plan = buildManualMaintenancePlanForReferences(read.index, cfg, { kind: "knowledge", action: selection.action, references: [selection.ownerRef, selection.targetRef], ...(read.input.options.scope ? { scope: read.input.options.scope } : {}), ...(selection.action === "remove-relation" ? { relation: selection.relation } : {}) });
    const body = { version: 1 as const, kind: "evolution-relation-preview" as const, projectId: read.input.projectId, selection, manifestHash: source.manifestHash, basisHash: read.input.basisHash, plan, planHash: maintenancePlanHash(plan) }, preview: EvolutionRelationPreview = { ...body, previewHash: digest(body) };
    parseRelationPreview(preview);
    assertOrigin(preview, source);
    const verify = async () => { await read.snapshot.verify(); if (digest(origin(cfg, selection, budget)) !== digest(source))
        throw new Error("关系分析在查询/发布期间变化"); };
    return { preview, verify, read };
}
/** 只读预览，不写意图、不生成独立建议；输出阻断来自同一原生手工计划构造器。 */
export async function previewEvolutionRelation(cfg: ProjectConfig, selection: EvolutionRelationSelection, hooks: EvolutionRelationHooks = {}) {
    const value = await prepare(cfg, selection, new EvolutionGovernanceBudget(hooks.accountRead));
    await hooks.beforeWrite?.();
    await value.verify();
    return value.preview;
}
/**
 * 显式保存所见预览。固定内容决定 intentId，重复保存同预览读取原记录，不创建第二份意图。
 * @param expectedPreviewHash 预览返回的摘要，包含具体方向、原生计划和来源。
 */
export async function saveEvolutionRelation(cfg: ProjectConfig, selection: EvolutionRelationSelection, expectedPreviewHash: string, hooks: EvolutionRelationHooks = {}) {
    parseRelationSelection(selection);
    if (!relationHash(expectedPreviewHash))
        throw new Error("关系保存需要所见预览摘要");
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), id = expectedPreviewHash.slice(0, 32), existing = readRelationRecord(cfg.output, id, budget);
        if (existing) {
            if (existing.intent.preview.previewHash !== expectedPreviewHash || digest(existing.intent.preview.selection) !== digest(selection))
                throw new Error("关系意图 ID 冲突");
            assertOrigin(existing.intent.preview, origin(cfg, selection, budget));
            return { status: "saved", replayed: true, intent: existing.intent };
        }
        const previous = listRelationRecords(cfg.output, budget);
        if (previous.length >= 1000 || previous.some(row => row.intent.preview.projectId !== projectIdentity(cfg)))
            throw new Error("关系意图历史容量或项目身份异常");
        const value = await prepare(cfg, selection, budget, true);
        if (value.preview.previewHash !== expectedPreviewHash)
            throw new Error("所见关系预览已变化");
        const body = { version: 1 as const, kind: "evolution-relation-intent" as const, intentId: id, createdAt: new Date().toISOString(), preview: value.preview }, intent: EvolutionRelationIntent = { ...body, intentHash: digest(body) };
        if (Buffer.byteLength(JSON.stringify(intent, null, 2)) + 1 > 1100000)
            throw new Error("关系意图超过字节预算");
        await hooks.beforeWrite?.();
        await value.verify();
        taskSignal()?.throwIfAborted();
        writeRelationIntent(cfg.output, intent);
        return { status: "saved", replayed: false, intent };
    });
}
function requireRecord(cfg: ProjectConfig, id: string, budget: EvolutionGovernanceBudget) { const record = readRelationRecord(cfg.output, id, budget); if (!record)
    throw new Error("关系意图不存在"); assertOrigin(record.intent.preview, origin(cfg, record.intent.preview.selection, budget)); return record; }
function verifyRecord(cfg: ProjectConfig, record: NonNullable<ReturnType<typeof readRelationRecord>>, budget: EvolutionGovernanceBudget) { if (digest(requireRecord(cfg, record.intent.intentId, budget)) !== digest(record))
    throw new Error("关系意图/审核在操作期间变化"); }
/** 意图确认仅认可明确动作，原生 validationErrors 仍可存在；真正批准继续由维护 review 完成。 */
export async function reviewEvolutionRelation(cfg: ProjectConfig, raw: EvolutionRelationReviewInput, hooks: EvolutionRelationHooks = {}) {
    const input = parseRelationReviewInput(raw);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), record = requireRecord(cfg, input.intentId, budget), intent = record.intent;
        if (intent.intentHash !== input.expectedHash)
            throw new Error("所见关系意图摘要不符");
        const reviews = listRelationRecords(cfg.output, budget);
        if (reviews.some(row => row.intent.preview.projectId !== intent.preview.projectId))
            throw new Error("关系审核历史混入其他项目");
        const same = reviews.find(row => row.review?.operationId === input.operationId);
        if (same && same.intent.intentId !== input.intentId)
            throw new Error("审核请求已绑定另一关系意图");
        if (record.review) {
            if (record.review.operationId !== input.operationId || record.review.decision !== input.decision || record.review.note !== input.note)
                throw new Error("关系意图已决定，不覆盖历史");
            return { status: "reviewed", replayed: true, review: record.review };
        }
        const value = await prepare(cfg, intent.preview.selection, budget, true);
        if (value.preview.previewHash !== intent.preview.previewHash)
            throw new Error("关系意图已过期");
        const body = { version: 1 as const, kind: "evolution-relation-review" as const, projectId: intent.preview.projectId, intentId: intent.intentId, intentHash: intent.intentHash, planHash: intent.preview.planHash, decision: input.decision, note: input.note, operationId: input.operationId, createdAt: new Date().toISOString() }, review: EvolutionRelationReview = { ...body, reviewHash: digest(body) };
        await hooks.beforeWrite?.();
        await value.verify();
        verifyRecord(cfg, record, budget);
        taskSignal()?.throwIfAborted();
        writeRelationReview(cfg.output, review, intent);
        return { status: "reviewed", replayed: false, review };
    });
}
function boundConversion(operation: NonNullable<ReturnType<typeof readRelationConversion>>, input: EvolutionRelationConvertInput) { const p = operation.prepared; if (p.intentId !== input.intentId || p.intentHash !== input.expectedHash || p.reviewHash !== input.reviewHash)
    throw new Error("关系转换操作 ID 绑定冲突"); }
/** 已写目标仅补关联；未写目标必须复核当前原生计划。失败保留记录，不自动撤销、不自动重放。 */
export async function convertEvolutionRelation(cfg: ProjectConfig, raw: EvolutionRelationConvertInput, hooks: EvolutionRelationHooks = {}) {
    const input = parseRelationConvertInput(raw);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), record = requireRecord(cfg, input.intentId, budget), { intent, review } = record;
        if (intent.intentHash !== input.expectedHash || !review || review.decision !== "accept" || review.reviewHash !== input.reviewHash)
            throw new Error("关系转换缺少匹配的独立意图确认");
        const operations = listRelationConversions(cfg.output, budget);
        if (operations.some(row => row.prepared.projectId !== intent.preview.projectId))
            throw new Error("关系转换历史项目异常");
        const sameId = operations.find(row => row.prepared.operationId === input.operationId), sameIntent = operations.find(row => row.prepared.intentId === input.intentId);
        if (sameId && sameIntent && sameId !== sameIntent)
            throw new Error("关系操作与意图关联冲突");
        let operation = sameId ?? sameIntent;
        if (operation) {
            boundConversion(operation, input);
            if (operation.prepared.operationId !== input.operationId && !operation.result)
                throw new Error("请使用原关系 operationId 恢复未完成转换");
        }
        if (!operation) {
            if (operations.length >= 1000)
                throw new Error("关系转换容量超过1000");
            const value = await prepare(cfg, intent.preview.selection, budget, true);
            if (value.preview.previewHash !== intent.preview.previewHash)
                throw new Error("关系意图来源/计划已变化");
            const createdAt = new Date().toISOString(), proposal: MaintenanceProposal = { version: 1, id: relationProposalId(intent), projectId: intent.preview.projectId, revisions: [{ revision: 1, createdAt, plan: intent.preview.plan, planHash: intent.preview.planHash }], reviews: [] };
            parseMaintenanceProposal(proposal, proposal.projectId);
            if (readMaintenanceConversionTarget(cfg, proposal, budget.charge))
                throw new Error("原生目标已存在但无关系准备记录，不接管");
            const body = { version: 1 as const, kind: "evolution-relation-prepared" as const, projectId: proposal.projectId, operationId: input.operationId, intentId: intent.intentId, intentHash: intent.intentHash, reviewHash: review.reviewHash, createdAt, proposal }, prepared: EvolutionRelationPrepared = { ...body, preparedHash: digest(body) };
            await hooks.beforeWrite?.();
            await value.verify();
            verifyRecord(cfg, record, budget);
            taskSignal()?.throwIfAborted();
            writeRelationPrepared(cfg.output, prepared, intent, review);
            operation = { prepared, result: null };
            await hooks.fault?.("after-prepared");
        }
        const p = operation.prepared, verify = () => { verifyRecord(cfg, record, budget); if (digest(readRelationConversion(cfg.output, p.operationId, budget)) !== digest(operation))
            throw new Error("关系转换记录在发布前变化"); };
        let target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
        if (operation.result)
            return { status: target ? "converted" : "outcome-unknown", operationId: p.operationId, proposalId: p.proposal.id, replayed: true };
        if (!target) {
            const value = await prepare(cfg, intent.preview.selection, budget, true);
            if (value.preview.previewHash !== intent.preview.previewHash)
                throw new Error("prepared 后原生关系计划变化");
            await hooks.fault?.("before-proposal");
            await hooks.beforeWrite?.();
            await value.verify();
            verify();
            taskSignal()?.throwIfAborted();
            saveMaintenanceProposal(cfg, p.proposal);
            await hooks.fault?.("after-proposal");
            target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
        }
        if (!target)
            throw new Error("关系目标缺失，结果未知");
        await hooks.fault?.("before-result");
        await hooks.beforeWrite?.();
        verify();
        if (!readMaintenanceConversionTarget(cfg, p.proposal, budget.charge))
            throw new Error("回执前原生目标消失");
        taskSignal()?.throwIfAborted();
        writeRelationResult(cfg.output, p);
        await hooks.fault?.("after-result");
        return { status: "converted", operationId: p.operationId, proposalId: p.proposal.id, replayed: false };
    });
}
function rethrowBudget(error: unknown) { if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status) || taskSignal()?.aborted)
    throw error; }
/** 只读保存意图，检查输入当前性但不重生成意图/提案；关闭开关仍可查看历史。 */
export async function inspectEvolutionRelation(cfg: ProjectConfig, id: string, hooks: EvolutionRelationHooks = {}) {
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    let record: ReturnType<typeof readRelationRecord>;
    try {
        record = readRelationRecord(cfg.output, id, budget);
    }
    catch (error) {
        if (error instanceof EvolutionConversionIncompleteError)
            return { status: "incomplete", intent: null, review: null };
        throw error;
    }
    if (!record)
        return { status: "not-found", intent: null, review: null };
    assertOrigin(record.intent.preview, origin(cfg, record.intent.preview.selection, budget));
    let status = "stale";
    try {
        const source = origin(cfg, record.intent.preview.selection, budget), read = await readEvolutionInput(cfg, source.bundle.input!.options, budget.charge);
        await hooks.beforeWrite?.();
        await read.snapshot.verify();
        if (read.input.basisHash === record.intent.preview.basisHash)
            status = "current";
    }
    catch (error) {
        rethrowBudget(error);
    }
    const conversion = listRelationConversions(cfg.output, budget).find(row => row.prepared.intentId === id);
    let converted = null;
    if (conversion) {
        const p = conversion.prepared, target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
        converted = { operationId: p.operationId, proposalId: p.proposal.id, status: conversion.result ? target ? "converted" : "outcome-unknown" : target ? "target-written-receipt-missing" : "prepared" };
    }
    verifyRecord(cfg, record, budget);
    return { status, ...record, conversion: converted };
}
/** 只读操作状态，真实 D 应用状态来自原生提案/账本，不来自关系 result 自报标签。 */
export async function statusEvolutionRelation(cfg: ProjectConfig, id: string, hooks: EvolutionRelationHooks = {}) {
    const budget = new EvolutionGovernanceBudget(hooks.accountRead);
    let operation: ReturnType<typeof readRelationConversion>;
    try {
        operation = readRelationConversion(cfg.output, id, budget);
    }
    catch (error) {
        if (error instanceof EvolutionConversionIncompleteError)
            return { status: "incomplete", operationId: id };
        throw error;
    }
    if (!operation)
        return { status: "not-found", operationId: id };
    const { prepared: p, result } = operation, record = requireRecord(cfg, p.intentId, budget), target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
    let native: unknown = null;
    if (target)
        try {
            const read = await readEvolutionInput(cfg, {}, budget.charge);
            accountEvolutionNativeReads(read, budget);
            native = inspectMaintenanceProposal(read.index, cfg, target);
            await read.snapshot.verify();
        }
        catch (error) {
            rethrowBudget(error);
            native = { status: "unverified", proposal: target };
        }
    await hooks.beforeWrite?.();
    verifyRecord(cfg, record, budget);
    if (digest(readRelationConversion(cfg.output, id, budget)) !== digest(operation) || digest(readMaintenanceConversionTarget(cfg, p.proposal, budget.charge)) !== digest(target))
        throw new Error("查询期间关系转换变化");
    return { status: result ? target ? "converted" : "outcome-unknown" : target ? "target-written-receipt-missing" : "prepared", operationId: id, prepared: p, result, native };
}
