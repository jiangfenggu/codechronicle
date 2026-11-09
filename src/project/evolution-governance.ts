/**
 * MEMORY-2a 应用服务。建议审核不批准提案；转换不应用 K/X；只有原生 D 回执证明真实应用。
 * Java 对照：命令处理器持一次项目锁，Repository 保存事实，重试先读事实再决定是否继续。
 */
import { withProjectLock } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { projectIdentity } from "./identity";
import { parseEvolutionConfig } from "./evolution-config";
import { loadEvolution, evolutionDirectory } from "./evolution-store";
import { readEvolutionInput } from "./evolution-input";
import { analyzeEvolution } from "./evolution-analysis";
import { buildMaintenancePlanForReferences, inspectMaintenanceProposal } from "./memory-maintenance";
import { maintenancePlanHash, parseMaintenanceProposal, saveMaintenanceProposal } from "./maintenance-store";
import { maintenanceGovernance } from "./scenario-config";
import { taskSignal } from "../cancellation";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError, EvolutionConversionIncompleteError, listEvolutionReviews, readEvolutionReview, writeEvolutionReview, listEvolutionConversions, readEvolutionConversion, writeEvolutionPrepared, writeEvolutionConverted } from "./evolution-governance-store";
import { parseEvolutionReviewInput, parseEvolutionConvertInput, evolutionGovernanceHash, evolutionProposalId, governanceId } from "./evolution-governance-validation";
import {readMaintenanceConversionTarget} from "./maintenance-conversion-target";
import { QueryError } from "./query-snapshot";
import type { ProjectConfig, MaintenanceProposal } from "./types";
import type { EvolutionReviewInput, EvolutionConvertInput, EvolutionReview, EvolutionConversionPrepared, EvolutionGovernanceHooks } from "./evolution-governance-types";
function enabled(cfg: ProjectConfig, conversion = false): void {
    assertCacheRoot(cfg.output);
    if (!parseEvolutionConfig(cfg.memoryEvolution)?.enabled)
        throw new Error("演进治理尚未启用，只读查询仍可使用");
    if (conversion && (!maintenanceGovernance(cfg).enabled || maintenanceGovernance(cfg).useEmbedding))
        throw new Error("转换需要启用原生本地 maintenance");
    taskSignal()?.throwIfAborted();
}
/** 只信任固定 bundle parser；历史查看不因分析过期而改写旧资料。 */
function selection(cfg: ProjectConfig, analysisId: string, suggestionId: string, budget: EvolutionGovernanceBudget) {
    if (!governanceId(suggestionId))
        throw new Error("演进建议 ID 无效");
    const bundle = loadEvolution(cfg.output, analysisId, 32064000, budget.charge);
    budget.charge(4096);
    if (!bundle.analysis || !bundle.input || bundle.start.projectId !== projectIdentity(cfg))
        throw new Error("演进建议需要当前项目的完整保存分析");
    const suggestion = bundle.analysis.suggestions.find(s => s.id === suggestionId);
    if (!suggestion)
        throw new Error("演进建议不存在");
    const nodes = suggestion.references.map(reference => bundle.analysis!.timeline.nodes.find(n => n.reference === reference)!);
    budget.charge(16000);
    const manifestHash = readCacheFile(cfg.output, `${evolutionDirectory(analysisId)}/manifest.json`, 16000).hash;
    return { bundle, suggestion, nodes, manifestHash };
}
type Selection = ReturnType<typeof selection>;
/** 审核与转换必须重新运行确定性分析。保存的“当前/建议”标签本身不构成授权依据。 */
async function currentSelection(cfg: ProjectConfig, selected: Selection, budget: EvolutionGovernanceBudget) {
    const read = await readEvolutionInput(cfg, selected.bundle.input!.options, budget.charge);
    if (read.input.basisHash !== selected.bundle.start.basisHash)
        throw new Error("演进分析已过期，请生成新分析再审核或转换");
    const actual = analyzeEvolution(read, cfg, selected.bundle.start.analysisId, selected.bundle.start.createdAt);
    if (evolutionGovernanceHash(actual) !== evolutionGovernanceHash(selected.bundle.analysis))
        throw new Error("保存演进结果与原生重新分析不符");
    if (selected.nodes.some(node => !node.latest || node.omittedLinks > 0))
        throw new Error("审核需要最新且未裁剪的完整来源，请使用完整范围生成分析");
    return read;
}
function assertReview(selected: Selection, review: EvolutionReview, projectId: string): void {
    if (review.projectId !== projectId || review.analysisId !== selected.bundle.start.analysisId || review.manifestHash !== selected.manifestHash || review.basisHash !== selected.bundle.start.basisHash || review.suggestionId !== selected.suggestion.id || review.suggestionHash !== selected.suggestion.suggestionHash ||
        evolutionGovernanceHash(review.sources) !== evolutionGovernanceHash(selected.nodes.map(n => ({ reference: n.reference, recordHash: n.recordHash }))))
        throw new Error("演进审核与保存分析绑定不符");
}
function sameRequest(review: EvolutionReview, input: EvolutionReviewInput): boolean { return review.requestId === input.operationId && review.analysisId === input.analysisId && review.suggestionId === input.suggestionId && review.suggestionHash === input.expectedHash && review.decision === input.decision && review.note === input.note; }
/** 显式保存一个最终人工决定；精确同请求重复读取历史，后续来源变化不会改写已经保存的决定。 */
export async function reviewEvolution(cfg: ProjectConfig, raw: EvolutionReviewInput, hooks: EvolutionGovernanceHooks = {}) {
    const input = parseEvolutionReviewInput(raw);
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), selected = selection(cfg, input.analysisId, input.suggestionId, budget);
        if (input.expectedHash !== selected.suggestion.suggestionHash)
            throw new Error("所见演进建议摘要不符");
        const reviews = listEvolutionReviews(cfg.output, budget), existing = reviews.find(r => r.analysisId === input.analysisId && r.suggestionId === input.suggestionId), sameId = reviews.find(r => r.requestId === input.operationId);
        if (reviews.some(review => review.projectId !== selected.bundle.start.projectId))
            throw new Error("演进审核历史混入其他项目");
        if (sameId && !sameRequest(sameId, input))
            throw new Error("演进审核请求 ID 已绑定其他内容");
        if (existing) {
            assertReview(selected, existing, selected.bundle.start.projectId);
            if (!sameRequest(existing, input))
                throw new Error("演进建议已经决定，不能覆盖历史");
            return { status: "reviewed", replayed: true, review: existing };
        }
        if (reviews.length >= 1000 || reviews.filter(r => r.analysisId === input.analysisId).length >= 100)
            throw new Error("演进审核历史超过容量");
        const read = await currentSelection(cfg, selected, budget);
        const body = { version: 1 as const, kind: "evolution-review" as const, projectId: read.input.projectId, analysisId: input.analysisId, manifestHash: selected.manifestHash, basisHash: read.input.basisHash, suggestionId: input.suggestionId, suggestionHash: input.expectedHash, sources: selected.nodes.map(n => ({ reference: n.reference, recordHash: n.recordHash })), decision: input.decision, note: input.note, createdAt: new Date().toISOString(), requestId: input.operationId };
        const review: EvolutionReview = { ...body, reviewHash: evolutionGovernanceHash(body) };
        await hooks.beforeReview?.();
        await read.snapshot.verify();
        taskSignal()?.throwIfAborted();
        const after = selection(cfg, input.analysisId, input.suggestionId, budget);
        if (evolutionGovernanceHash(after) !== evolutionGovernanceHash(selected))
            throw new Error("审核期间分析变化");
        writeEvolutionReview(cfg.output, review);
        return { status: "reviewed", replayed: false, review };
    });
}
/** 对原生构造器的内部复读预留保守预算；实际字节统计不在本批承诺范围内。 */
export function accountEvolutionNativeReads(read: Awaited<ReturnType<typeof readEvolutionInput>>, budget: EvolutionGovernanceBudget): void {
    const records = [...read.knowledge.revisions, ...read.experience.revisions], native = read.input.files.reduce((sum, file) => sum + file.bytes, 0), fileBytes = new Map(read.index.files.map(file => [`F:${file.id}`, file.bytes]));
    let references = 0;
    for (const record of records) {
        for (const ref of record.evidence)
            references += fileBytes.get(ref) ?? 0;
        if ("sourceEvents" in record)
            for (const id of record.sourceEvents) {
                const event = read.allEvents.find(e => e.id === id);
                if (event?.artifact)
                    references += read.input.files.find(file => file.relative === event.artifact!.path)?.bytes ?? 16000000;
            }
    }
    // 预留账本/事件复读，以及来源在候选、完整计划和差异预览中最多多轮使用的成本。
    budget.charge(native * 8 + references * 16 + 4096 * (records.length + 4));
}
function nativePlan(cfg: ProjectConfig, read: Awaited<ReturnType<typeof readEvolutionInput>>, selected: Selection, budget: EvolutionGovernanceBudget) {
    if (selected.suggestion.type === "relation-anomaly")
        throw new Error("关系异常只能保存建议决定；转换需要后续明确关系意图");
    const kind = selected.nodes[0]!.kind;
    if (selected.nodes.some(n => n.kind !== kind))
        throw new Error("演进转换不能跨 K/X 账本");
    accountEvolutionNativeReads(read, budget);
    return buildMaintenancePlanForReferences(read.index, cfg, { kind, action: selected.suggestion.type, references: selected.suggestion.references, ...read.input.options.scope ? { scope: read.input.options.scope } : {} });
}
/** 只共享初始目标核对机制，转换资格继续由各自严格 parser 和领域流程决定。 */
function target(cfg: ProjectConfig, prepared: EvolutionConversionPrepared, budget: EvolutionGovernanceBudget) {
    return readMaintenanceConversionTarget(cfg,prepared.proposal,budget.charge);
}
function assertPrepared(prepared: EvolutionConversionPrepared, selected: Selection, review: EvolutionReview, input: EvolutionConvertInput): void {
    if (prepared.projectId !== review.projectId || prepared.analysisId !== input.analysisId || prepared.suggestionId !== input.suggestionId || prepared.suggestionHash !== input.expectedHash || prepared.reviewHash !== input.reviewHash || prepared.manifestHash !== selected.manifestHash || prepared.basisHash !== review.basisHash || prepared.proposal.revisions[0]!.plan.action !== selected.suggestion.type ||
        evolutionGovernanceHash(prepared.proposal.revisions[0]!.plan.sources.map(s => ({ reference: s.reference, recordHash: s.contentHash }))) !== evolutionGovernanceHash(review.sources))
        throw new Error("转换准备记录绑定冲突");
}
/** 在每次权威目标/回执写入前复核实际准备和人审文件，测试钩子或外部文件编辑不能偷换授权。 */
function verifySavedOperation(cfg: ProjectConfig, prepared: EvolutionConversionPrepared, selected: Selection, review: EvolutionReview, budget: EvolutionGovernanceBudget): void {
    const operation = readEvolutionConversion(cfg.output, prepared.operationId, budget), currentReview = readEvolutionReview(cfg.output, prepared.analysisId, prepared.suggestionId, budget), current = selection(cfg, prepared.analysisId, prepared.suggestionId, budget);
    if (!operation || evolutionGovernanceHash(operation.prepared) !== evolutionGovernanceHash(prepared) || evolutionGovernanceHash(currentReview) !== evolutionGovernanceHash(review) || evolutionGovernanceHash(current) !== evolutionGovernanceHash(selected))
        throw new Error("转换期间准备、审核或分析记录变化");
}
/**
 * 转换成功只表示独立原生提案存在。取消/应答失败不会撤销已经写入的提案；同 ID 重试先核对持久事实。
 * @throws 原生组变化、审核未接受、目标冲突、预算或取消；已写 prepared/目标保留供显式恢复。
 */
export async function convertEvolution(cfg: ProjectConfig, raw: EvolutionConvertInput, hooks: EvolutionGovernanceHooks = {}) {
    const input = parseEvolutionConvertInput(raw);
    enabled(cfg, true);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(hooks.accountRead), selected = selection(cfg, input.analysisId, input.suggestionId, budget), review = readEvolutionReview(cfg.output, input.analysisId, input.suggestionId, budget);
        if (!review || review.decision !== "accept" || review.reviewHash !== input.reviewHash || selected.suggestion.suggestionHash !== input.expectedHash)
            throw new Error("转换需要匹配的已接受建议审核");
        assertReview(selected, review, selected.bundle.start.projectId);
        const operations = listEvolutionConversions(cfg.output, budget), sameId = operations.find(o => o.prepared.operationId === input.operationId), sameSuggestion = operations.find(o => o.prepared.analysisId === input.analysisId && o.prepared.suggestionId === input.suggestionId);
        if (operations.some(operation => operation.prepared.projectId !== review.projectId))
            throw new Error("演进转换历史混入其他项目");
        let operation = sameId ?? sameSuggestion;
        if (sameId && sameSuggestion && sameId !== sameSuggestion)
            throw new Error("转换 ID 与既有建议操作冲突");
        if (operation) {
            assertPrepared(operation.prepared, selected, review, input);
            if (operation.prepared.operationId !== input.operationId && !operation.result)
                throw new Error("建议已有未完成转换，请用原 operationId 显式恢复");
        }
        if (!operation) {
            if (operations.length >= 1000)
                throw new Error("演进转换超过1000次容量");
            const read = await currentSelection(cfg, selected, budget), plan = nativePlan(cfg, read, selected, budget), createdAt = new Date().toISOString();
            const proposal: MaintenanceProposal = { version: 1, id: evolutionProposalId(review.projectId, input.analysisId, input.suggestionId), projectId: review.projectId, revisions: [{ revision: 1, createdAt, plan, planHash: maintenancePlanHash(plan) }], reviews: [] };
            parseMaintenanceProposal(proposal, review.projectId);
            const body = { version: 1 as const, kind: "evolution-conversion-prepared" as const, projectId: review.projectId, operationId: input.operationId, analysisId: input.analysisId, suggestionId: input.suggestionId, suggestionHash: input.expectedHash, reviewHash: input.reviewHash, manifestHash: selected.manifestHash, basisHash: review.basisHash, createdAt, proposal, proposalHash: evolutionGovernanceHash(proposal) };
            const prepared: EvolutionConversionPrepared = { ...body, preparedHash: evolutionGovernanceHash(body) };
            if (Buffer.byteLength(JSON.stringify(prepared, null, 2)) + 1 > 1100000)
                throw new Error("转换准备记录超过预算");
            if (target(cfg, prepared, budget))
                throw new Error("确定性目标已存在但没有转换准备记录，不能接管");
            await hooks.beforeConversion?.(plan);
            await read.snapshot.verify();
            taskSignal()?.throwIfAborted();
            writeEvolutionPrepared(cfg.output, prepared);
            operation = { prepared, result: null };
            await hooks.fault?.("after-prepared");
        }
        const prepared = operation.prepared;
        await hooks.beforeConversion?.(prepared.proposal.revisions[0]!.plan);
        let actual = target(cfg, prepared, budget);
        if (operation.result)
            return { status: actual ? "converted" : "outcome-unknown", operationId: prepared.operationId, proposalId: prepared.proposal.id, replayed: true };
        if (!actual) {
            const read = await currentSelection(cfg, selected, budget), plan = nativePlan(cfg, read, selected, budget);
            if (maintenancePlanHash(plan) !== prepared.proposal.revisions[0]!.planHash)
                throw new Error("准备后的原生计划变化，不能重新绑定目标");
            await hooks.fault?.("before-proposal");
            await hooks.beforeConversion?.(plan);
            await read.snapshot.verify();
            taskSignal()?.throwIfAborted();
            const current = selection(cfg, input.analysisId, input.suggestionId, budget);
            if (evolutionGovernanceHash(current) !== evolutionGovernanceHash(selected))
                throw new Error("转换期间分析变化");
            verifySavedOperation(cfg, prepared, selected, review, budget);
            saveMaintenanceProposal(cfg, prepared.proposal);
            await hooks.fault?.("after-proposal");
            actual = target(cfg, prepared, budget);
        }
        if (!actual)
            throw new Error("原生提案保存后缺失，结果未知");
        taskSignal()?.throwIfAborted();
        await hooks.fault?.("before-result");
        taskSignal()?.throwIfAborted();
        verifySavedOperation(cfg, prepared, selected, review, budget);
        if (!target(cfg, prepared, budget))
            throw new Error("回执发布前原生提案消失");
        writeEvolutionConverted(cfg.output, prepared);
        await hooks.fault?.("after-result");
        return { status: "converted", operationId: prepared.operationId, proposalId: prepared.proposal.id, planHash: prepared.proposal.revisions[0]!.planHash, replayed: false };
    });
}
/** 只读单建议完整展示。返回历史审核以及实际来源观察，不打开模型或执行转换。 */
export async function inspectEvolutionSuggestion(cfg: ProjectConfig, analysisId: string, suggestionId: string, hooks: {
    beforeVerify?: () => void | Promise<void>;
    accountRead?:(bytes:number)=>void;
    includePreview?:boolean;
} = {}) {
    const budget = new EvolutionGovernanceBudget(hooks.accountRead), selected = selection(cfg, analysisId, suggestionId, budget), review = readEvolutionReview(cfg.output, analysisId, suggestionId, budget);
    if (review)
        assertReview(selected, review, selected.bundle.start.projectId);
    let current = false,preview:null|{plan:ReturnType<typeof nativePlan>;planHash:string}=null;
    const reviewable=selected.nodes.every(node=>node.latest&&node.omittedLinks===0);
    try {
        const read = await readEvolutionInput(cfg, selected.bundle.input!.options, budget.charge);
        await hooks.beforeVerify?.();
        await read.snapshot.verify();
        current = read.input.basisHash === selected.bundle.start.basisHash;
        if(hooks.includePreview&&current&&reviewable&&selected.suggestion.type!=="relation-anomaly"&&maintenanceGovernance(cfg).enabled){const plan=nativePlan(cfg,read,selected,budget);preview={plan,planHash:maintenancePlanHash(plan)};await read.snapshot.verify();}
    }
    catch (error) {
        if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status) || taskSignal()?.aborted)
            throw error; /* 历史保留，异常不授予当前性。 */
        current=false;preview=null;
    }
    if (evolutionGovernanceHash(selection(cfg, analysisId, suggestionId, budget)) !== evolutionGovernanceHash(selected) || evolutionGovernanceHash(readEvolutionReview(cfg.output, analysisId, suggestionId, budget)) !== evolutionGovernanceHash(review))
        throw new Error("查询期间演进审核或分析变化");
    let conversion:null|{operationId:string;status:string;proposalId:string}=null;
    if(hooks.includePreview){const operations=listEvolutionConversions(cfg.output,budget),found=operations.find(row=>row.prepared.analysisId===analysisId&&row.prepared.suggestionId===suggestionId);if(found){if(!review||review.decision!=="accept")throw new Error("转换缺少审核绑定");assertPrepared(found.prepared,selected,review,{analysisId,suggestionId,expectedHash:selected.suggestion.suggestionHash,reviewHash:review.reviewHash,operationId:found.prepared.operationId});const actual=target(cfg,found.prepared,budget);conversion={operationId:found.prepared.operationId,status:found.result?actual?"converted":"outcome-unknown":actual?"target-written-receipt-missing":"prepared",proposalId:found.prepared.proposal.id};preview={plan:found.prepared.proposal.revisions[0]!.plan,planHash:found.prepared.proposal.revisions[0]!.planHash};}}
    return { status: current ? "current" : "stale", analysisId, suggestion: selected.suggestion, review, sources: selected.nodes, reviewable:current&&reviewable,preview,conversion,conversionSupported: selected.suggestion.type !== "relation-anomaly", authority: "suggestion-only-not-native-approval" };
}
/** 只读转换状态。目标丢失不补造；prepared 存在但 result 缺失显示需显式恢复。 */
export async function statusEvolutionConversion(cfg: ProjectConfig, id: string,accountRead?:(bytes:number)=>void) {
    const budget = new EvolutionGovernanceBudget(accountRead);
    let operation: ReturnType<typeof readEvolutionConversion>;
    try {
        operation = readEvolutionConversion(cfg.output, id, budget);
    }
    catch (error) {
        if (error instanceof EvolutionConversionIncompleteError)
            return { status: "incomplete", operationId: id };
        throw error;
    }
    if (!operation)
        return { status: "not-found", operationId: id };
    const { prepared, result } = operation, selected = selection(cfg, prepared.analysisId, prepared.suggestionId, budget), review = readEvolutionReview(cfg.output, prepared.analysisId, prepared.suggestionId, budget);
    if (!review || review.decision !== "accept")
        throw new Error("转换缺少原生审核记录");
    assertReview(selected, review, prepared.projectId);
    assertPrepared(prepared, selected, review, { analysisId: prepared.analysisId, suggestionId: prepared.suggestionId, expectedHash: prepared.suggestionHash, reviewHash: prepared.reviewHash, operationId: id });
    const found = target(cfg, prepared, budget);
    let native: unknown = null;
    if (found) {
        try {
            const read = await readEvolutionInput(cfg, {}, budget.charge);
            accountEvolutionNativeReads(read, budget);
            native = inspectMaintenanceProposal(read.index, cfg, found);
            await read.snapshot.verify();
        }
        catch (error) {
            if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status) || taskSignal()?.aborted)
                throw error;
            native = { status: "unverified", proposal: found };
        }
    }
    verifySavedOperation(cfg, prepared, selected, review, budget);
    if (evolutionGovernanceHash(target(cfg, prepared, budget)) !== evolutionGovernanceHash(found) || evolutionGovernanceHash(readEvolutionConversion(cfg.output, id, budget)) !== evolutionGovernanceHash(operation))
        throw new Error("查询期间转换或原生目标变化");
    return { status: result ? found ? "converted" : "outcome-unknown" : found ? "target-written-receipt-missing" : "prepared", operationId: id, prepared, result, native };
}
