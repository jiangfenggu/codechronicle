/** 语义建议独立人审与严格转换。只能再次通过原生exact-duplicate整组规则，不能把余弦当等价证明。 */
import * as fs from "node:fs";
import { safeJoin, withProjectLock } from "./paths";
import { projectIdentity } from "./identity";
import { writeEvolution } from "./evolution-store";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory as list, readEvolutionGovernanceJson } from "./evolution-governance-store";
import { evolutionExact } from "./evolution-validation";
import { evolutionGovernanceHash as digest, governanceId } from "./evolution-governance-validation";
import { readSemanticMemory } from "./semantic-memory-store";
import { captureSemanticMemory } from "./semantic-memory-input";
import { parseEvolutionConfig } from "./evolution-config";
import { semSha, semUuid } from "./semantic-memory-validation";
import { buildMaintenancePlanForReferences, inspectMaintenanceProposal } from "./memory-maintenance";
import { maintenancePlanHash, parseMaintenanceProposal, saveMaintenanceProposal } from "./maintenance-store";
import { readMaintenanceConversionTarget } from "./maintenance-conversion-target";
import { accountEvolutionNativeReads } from "./evolution-governance";
import { taskSignal } from "../cancellation";
import { QueryError } from "./query-snapshot";
import { latestKnowledge } from "./domain-store";
import { latestExperiences } from "./experience-store";
import { EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import type { ProjectConfig, MaintenanceProposal } from "./types";
import type { SemanticReviewInput, SemanticReview, SemanticConvertInput } from "./semantic-memory-types";
export interface SemanticReviewHooks {
    beforeCommit?: () => void | Promise<void>;
    fault?: (p: "after-prepared" | "after-proposal" | "before-result") => void | Promise<void>;
}
const pair = (v: unknown): v is [
    string,
    string
] => Array.isArray(v) && v.length === 2 && v.every(r => typeof r === "string" && /^[KX]:[a-f0-9]{24}:[1-9][0-9]*$/.test(r)) && v[0] < v[1];
function selectInput(o: Record<string, unknown>) {
    if (!semUuid(o.analysisId) || !pair(o.references) || !semSha(o.expectedHash) || !governanceId(o.operationId))
        throw new Error("语义人审需要完整有序引用、分析与摘要");
}
export const semanticReviewPath = (analysisId: string, references: [
    string,
    string
]) => {
    if (!semUuid(analysisId) || !pair(references))
        throw new Error("语义审核选择无效");
    return `knowledge/semantic-memory-reviews/${analysisId}/${digest(references).slice(0, 32)}.json`;
};
export const semanticConversionDirectory = (id: string) => {
    if (!governanceId(id))
        throw new Error("语义转换ID无效");
    return `evolution/semantic-conversions/${id}`;
};
export function semanticSuggestionHash(inputHash: string, suggestion: unknown) { return digest(["semantic-suggestion-v1", inputHash, suggestion]); }
function select(cfg: ProjectConfig, id: string, references: [
    string,
    string
], budget: EvolutionGovernanceBudget) {
    const saved = readSemanticMemory(cfg.output, id, budget);
    if (saved.status !== "complete" || saved.input.projectId !== projectIdentity(cfg))
        throw new Error("语义审核需要完整同项目分析");
    const suggestion = saved.observation!.suggestions.find(s => digest(s.references) === digest(references));
    if (!suggestion)
        throw new Error("语义建议不存在");
    return { saved, suggestion, suggestionHash: semanticSuggestionHash(saved.input.inputHash, suggestion) };
}
export function parseSemanticReview(raw: unknown): SemanticReview {
    const o = evolutionExact(raw, "version,kind,projectId,analysisId,references,suggestionHash,inputHash,decision,note,operationId,createdAt,reviewHash");
    selectInput({ ...o, expectedHash: o.suggestionHash });
    if (o.version !== 1 || o.kind !== "semantic-memory-review" || typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId) || !semSha(o.inputHash) || !["accept", "reject"].includes(String(o.decision)) || typeof o.note !== "string" || !o.note.trim() || o.note.length > 4000 || /[\x00\x7f]/.test(o.note) || typeof o.createdAt !== "string" || !Number.isFinite(Date.parse(o.createdAt)))
        throw new Error("语义审核记录无效");
    const { reviewHash, ...body } = o;
    if (reviewHash !== digest(body))
        throw new Error("语义审核摘要不符");
    return raw as SemanticReview;
}
function readReview(cfg: ProjectConfig, id: string, references: [
    string,
    string
], budget: EvolutionGovernanceBudget) {
    const path = semanticReviewPath(id, references), raw = readEvolutionGovernanceJson(cfg.output, path, budget, 1000000);
    if (raw === null)
        return null;
    const review = parseSemanticReview(raw);
    if (semanticReviewPath(review.analysisId, review.references) !== path || review.projectId !== projectIdentity(cfg))
        throw new Error("语义审核路径/身份不符");
    return review;
}
function verifyReview(selected: ReturnType<typeof select>, review: SemanticReview) {
    if (review.inputHash !== selected.saved.input.inputHash || review.suggestionHash !== selected.suggestionHash || digest(review.references) !== digest(selected.suggestion.references))
        throw new Error("语义审核依据绑定不符");
}
function enabled(cfg: ProjectConfig) {
    if (!parseEvolutionConfig(cfg.memoryEvolution)?.enabled)
        throw new Error("语义建议写入需要开启本地演进");
    taskSignal()?.throwIfAborted();
}
function listReviews(cfg: ProjectConfig, budget: EvolutionGovernanceBudget) {
    const records: SemanticReview[] = [];
    for (const id of list(cfg.output, "knowledge/semantic-memory-reviews", budget, "directory", 1000)) {
        if (!semUuid(id))
            throw new Error("语义审核目录无效");
        for (const name of list(cfg.output, `knowledge/semantic-memory-reviews/${id}`, budget, "file", 5000)) {
            if (records.length >= 1000 || !/^[a-f0-9]{32}\.json$/.test(name))
                throw new Error("语义审核历史容量无效");
            const raw = readEvolutionGovernanceJson(cfg.output, `knowledge/semantic-memory-reviews/${id}/${name}`, budget, 1000000), r = parseSemanticReview(raw);
            if (r.projectId !== projectIdentity(cfg) || semanticReviewPath(r.analysisId, r.references) !== `knowledge/semantic-memory-reviews/${id}/${name}`)
                throw new Error("语义审核历史身份不符");
            records.push(r);
        }
    }
    if (new Set(records.map(r => r.operationId)).size !== records.length)
        throw new Error("语义审核请求重复");
    return records;
}
export async function reviewSemanticSuggestion(cfg: ProjectConfig, raw: SemanticReviewInput, hooks: SemanticReviewHooks = {}) {
    const o = evolutionExact(raw, "analysisId,references,expectedHash,decision,note,operationId");
    selectInput(o);
    if (!["accept", "reject"].includes(String(o.decision)) || typeof o.note !== "string" || !o.note.trim() || o.note.length > 4000)
        throw new Error("语义审核理由/决定无效");
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(), selected = select(cfg, raw.analysisId, raw.references, budget);
        if (raw.expectedHash !== selected.suggestionHash)
            throw new Error("所见语义建议摘要不符");
        const all = listReviews(cfg, budget), existing = readReview(cfg, raw.analysisId, raw.references, budget), same = all.find(r => r.operationId === raw.operationId);
        if (same && (!existing || same.reviewHash !== existing.reviewHash))
            throw new Error("语义审核ID已用于其他建议");
        if (existing) {
            verifyReview(selected, existing);
            if (existing.operationId !== raw.operationId || existing.note !== raw.note || existing.decision !== raw.decision)
                throw new Error("语义建议已经决定");
            return { status: "reviewed", replayed: true, review: existing };
        }
        if (all.length >= 1000)
            throw new Error("语义审核达到容量");
        const input = selected.saved.input, current = await captureSemanticMemory(cfg, input.request, input.analysisId, input.createdAt, budget.charge);
        if (current.input.inputHash !== input.inputHash)
            throw new Error("语义建议来源过期");
        const body = { version: 1 as const, kind: "semantic-memory-review" as const, projectId: input.projectId, analysisId: raw.analysisId, references: raw.references, suggestionHash: raw.expectedHash, inputHash: input.inputHash, decision: raw.decision, note: raw.note, operationId: raw.operationId, createdAt: new Date().toISOString() }, review: SemanticReview = { ...body, reviewHash: digest(body) };
        parseSemanticReview(review);
        await hooks.beforeCommit?.();
        await current.verify();
        if (digest(select(cfg, raw.analysisId, raw.references, budget).saved.files) !== digest(selected.saved.files))
            throw new Error("语义依据发布前变化");
        taskSignal()?.throwIfAborted();
        fs.mkdirSync(safeJoin(cfg.output, `knowledge/semantic-memory-reviews/${raw.analysisId}`), { recursive: true });
        writeEvolution(cfg.output, semanticReviewPath(raw.analysisId, raw.references), review, 1000000);
        return { status: "reviewed", replayed: false, review };
    });
}
interface Prepared {
    version: 1;
    kind: "semantic-memory-prepared";
    projectId: string;
    operationId: string;
    review: SemanticReview;
    proposal: MaintenanceProposal;
    preparedHash: string;
}
export function readSemanticConversion(cfg: ProjectConfig, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = semanticConversionDirectory(id), names = list(cfg.output, dir, budget, "file", 2);
    if (names.some(n => !["prepared.json", "result.json"].includes(n)))
        throw new Error("语义转换文件无效");
    const raw = readEvolutionGovernanceJson(cfg.output, `${dir}/prepared.json`, budget, 1100000);
    if (!raw) {
        if (names.length || fs.existsSync(safeJoin(cfg.output, dir)))
            throw new Error("语义转换未准备完整");
        return null;
    }
    const p = evolutionExact(raw, "version,kind,projectId,operationId,review,proposal,preparedHash"), review = parseSemanticReview(p.review), selected = select(cfg, review.analysisId, review.references, budget);
    verifyReview(selected, review);
    const native = readReview(cfg, review.analysisId, review.references, budget);
    if (!native || digest(native) !== digest(review) || review.decision !== "accept" || p.version !== 1 || p.kind !== "semantic-memory-prepared" || p.projectId !== review.projectId || p.operationId !== id)
        throw new Error("语义转换审核不符");
    const proposal = parseMaintenanceProposal(p.proposal, review.projectId), initial = proposal.revisions[0]!;
    if (proposal.id !== digest(["semantic-conversion-v1", review.projectId, review.analysisId, review.suggestionHash]).slice(0, 32) || proposal.revisions.length !== 1 || proposal.reviews.length || initial.plan.action !== "exact-duplicate" || digest(initial.plan.sources.map(s => s.reference).sort()) !== digest(review.references) || initial.plan.sources.some(s => digest(s.record) !== selected.saved.input.candidates.find(c => c.reference === s.reference)?.recordHash))
        throw new Error("语义转换初始目标不符");
    const { preparedHash, ...body } = p;
    if (digest(body) !== preparedHash)
        throw new Error("语义准备摘要不符");
    const result = readEvolutionGovernanceJson(cfg.output, `${dir}/result.json`, budget, 16000);
    if (result) {
        const r = evolutionExact(result, "version,kind,operationId,preparedHash,proposalId,planHash,status");
        if (r.version !== 1 || r.kind !== "semantic-memory-converted" || r.operationId !== id || r.preparedHash !== preparedHash || r.proposalId !== proposal.id || r.planHash !== initial.planHash || r.status !== "converted")
            throw new Error("语义转换结果无效");
    }
    return { prepared: raw as Prepared, result };
}
export async function convertSemanticSuggestion(cfg: ProjectConfig, raw: SemanticConvertInput, hooks: SemanticReviewHooks = {}) {
    const o = evolutionExact(raw, "analysisId,references,expectedHash,reviewHash,operationId");
    selectInput(o);
    if (!semSha(raw.reviewHash))
        throw new Error("语义转换需审核摘要");
    enabled(cfg);
    return withProjectLock(cfg.output, async () => {
        const budget = new EvolutionGovernanceBudget(), selected = select(cfg, raw.analysisId, raw.references, budget), review = readReview(cfg, raw.analysisId, raw.references, budget);
        if (!review || review.decision !== "accept" || review.reviewHash !== raw.reviewHash || raw.expectedHash !== selected.suggestionHash)
            throw new Error("语义转换缺已接受独立决定");
        verifyReview(selected, review);
        const ids = list(cfg.output, "evolution/semantic-conversions", budget, "directory", 1000), operations = ids.map(id => readSemanticConversion(cfg, id, budget)!), sameId = operations.find(r => r.prepared.operationId === raw.operationId), sameSuggestion = operations.find(r => r.prepared.review.suggestionHash === raw.expectedHash);
        let op = sameId ?? sameSuggestion;
        if (op) {
            if (op.prepared.review.reviewHash !== raw.reviewHash || op.prepared.review.suggestionHash !== raw.expectedHash || sameId && sameSuggestion && sameId !== sameSuggestion)
                throw new Error("语义转换ID冲突");
            if (op.prepared.operationId !== raw.operationId && !op.result)
                throw new Error("使用原操作ID恢复语义转换");
        }
        const plan = async () => {
            const input = selected.saved.input, current = await captureSemanticMemory(cfg, input.request, input.analysisId, input.createdAt, budget.charge);
            if (current.input.inputHash !== input.inputHash)
                throw new Error("语义来源已变化");
            accountEvolutionNativeReads(current.read, budget);
            const first = input.candidates.find(c => c.reference === raw.references[0])!, entries = first.kind === "knowledge" ? latestKnowledge(current.read.knowledge) : latestExperiences(current.read.experience), ordered = entries.map(r => `${first.kind === "knowledge" ? "K" : "X"}:${r.id}:${r.revision}`).filter(ref => raw.references.includes(ref));
            const native = buildMaintenancePlanForReferences(current.read.index, cfg, { kind: first.kind, action: "exact-duplicate", references: ordered });
            return { current, native };
        };
        if (!op) {
            if (ids.length >= 1000)
                throw new Error("语义转换容量耗尽");
            const { current, native } = await plan(), proposal: MaintenanceProposal = { version: 1, id: digest(["semantic-conversion-v1", review.projectId, review.analysisId, review.suggestionHash]).slice(0, 32), projectId: review.projectId, revisions: [{ revision: 1, createdAt: new Date().toISOString(), plan: native, planHash: maintenancePlanHash(native) }], reviews: [] };
            parseMaintenanceProposal(proposal, review.projectId);
            if (readMaintenanceConversionTarget(cfg, proposal, budget.charge))
                throw new Error("旧目标没有准备记录，不能接管");
            const body = { version: 1 as const, kind: "semantic-memory-prepared" as const, projectId: review.projectId, operationId: raw.operationId, review, proposal }, prepared: Prepared = { ...body, preparedHash: digest(body) };
            if (Buffer.byteLength(JSON.stringify(prepared, null, 2)) > 1100000)
                throw new Error("语义准备超限");
            await hooks.beforeCommit?.();
            await current.verify();
            taskSignal()?.throwIfAborted();
            fs.mkdirSync(safeJoin(cfg.output, semanticConversionDirectory(raw.operationId)), { recursive: true });
            writeEvolution(cfg.output, `${semanticConversionDirectory(raw.operationId)}/prepared.json`, prepared, 1100000);
            op = { prepared, result: null };
            await hooks.fault?.("after-prepared");
        }
        const p = op.prepared, verify = () => {
            const live = readSemanticConversion(cfg, p.operationId, budget);
            if (digest(live) !== digest(op) || digest(select(cfg, raw.analysisId, raw.references, budget).saved.files) !== digest(selected.saved.files))
                throw new Error("语义转换记录/依据变化");
        };
        let target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
        if (op.result)
            return { status: target ? "converted" : "outcome-unknown", operationId: p.operationId, proposalId: p.proposal.id, replayed: true };
        if (!target) {
            const { current, native } = await plan();
            if (maintenancePlanHash(native) !== p.proposal.revisions[0]!.planHash)
                throw new Error("语义转换原生计划变化");
            await hooks.beforeCommit?.();
            await current.verify();
            verify();
            taskSignal()?.throwIfAborted();
            saveMaintenanceProposal(cfg, p.proposal);
            await hooks.fault?.("after-proposal");
            target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
        }
        if (!target)
            throw new Error("语义目标缺失，结果未知");
        await hooks.fault?.("before-result");
        verify();
        taskSignal()?.throwIfAborted();
        if (!readMaintenanceConversionTarget(cfg, p.proposal, budget.charge))
            throw new Error("语义目标发布前消失");
        writeEvolution(cfg.output, `${semanticConversionDirectory(p.operationId)}/result.json`, { version: 1, kind: "semantic-memory-converted", operationId: p.operationId, preparedHash: p.preparedHash, proposalId: p.proposal.id, planHash: p.proposal.revisions[0]!.planHash, status: "converted" }, 16000);
        return { status: "converted", operationId: p.operationId, proposalId: p.proposal.id, replayed: false };
    });
}
export async function inspectSemanticDecision(cfg: ProjectConfig, id: string, references: [
    string,
    string
]) {
    semanticReviewPath(id, references);
    const budget = new EvolutionGovernanceBudget(), selected = select(cfg, id, references, budget), review = readReview(cfg, id, references, budget);
    if (review)
        verifyReview(selected, review);
    if (digest(select(cfg, id, references, budget).saved.files) !== digest(selected.saved.files) || digest(readReview(cfg, id, references, budget)) !== digest(review))
        throw new Error("语义审核只读查询期间变化");
    return { status: "observed", suggestion: selected.suggestion, suggestionHash: selected.suggestionHash, sources: selected.saved.input.candidates.filter(c => references.includes(c.reference)), review, conversionRequirement: "native-exact-duplicate-entire-group-and-separate-approval" };
}
export async function statusSemanticConversion(cfg: ProjectConfig, id: string) {
    const budget = new EvolutionGovernanceBudget(), op = readSemanticConversion(cfg, id, budget);
    if (!op)
        return { status: "not-found", operationId: id };
    const p = op.prepared, target = readMaintenanceConversionTarget(cfg, p.proposal, budget.charge);
    let native: unknown = null;
    if (target)
        try {
            const selected = select(cfg, p.review.analysisId, p.review.references, budget), input = selected.saved.input, current = await captureSemanticMemory(cfg, input.request, input.analysisId, input.createdAt, budget.charge);
            accountEvolutionNativeReads(current.read, budget);
            native = inspectMaintenanceProposal(current.read.index, cfg, target);
            await current.verify();
        }
        catch (error) {
            if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && [413, 503].includes(error.status))
                throw error;
            native = { status: "unverified", proposal: target };
        }
    if (digest(readSemanticConversion(cfg, id, budget)) !== digest(op) || digest(readMaintenanceConversionTarget(cfg, p.proposal, budget.charge)) !== digest(target))
        throw new Error("语义转换查询期间变化");
    return { status: op.result ? target ? "converted" : "outcome-unknown" : target ? "target-written-receipt-missing" : "prepared", operationId: id, prepared: p, result: op.result, native };
}
