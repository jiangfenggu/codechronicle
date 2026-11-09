/**
 * 确定性演进图：完整引用建立因果，时间仅作声明。原生资格函数与维护分组复用，建议不进入上下文。
 * 不访问网络、不写账本/提案，不把相似/失效信号解释为业务矛盾已证明。
 */
import { hash } from "./paths";
import { latestKnowledge, knowledgeIsCurrent, knowledgeBaseRevisions, evidenceFingerprint } from "./domain-store";
import { latestExperiences, experienceIsCurrent } from "./experience-store";
import { maintenanceScope, maintenanceDuplicateKey } from "./memory-maintenance";
import { analyzeMaintenanceGroups } from "./maintenance-analysis";
import type { EvolutionReadInput } from "./evolution-input";
import type { ProjectConfig } from "./types";
import type { EvolutionAnalysis, EvolutionNode, EvolutionEdge, EvolutionSource, EvolutionSuggestion } from "./evolution-types";
const reference = (kind: "knowledge" | "experience", row: {
    id: string;
    revision: number;
}) => `${kind === "knowledge" ? "K" : "X"}:${row.id}:${row.revision}`;
export function evolutionSuggestion(body: Omit<EvolutionSuggestion, "id" | "suggestionHash">): EvolutionSuggestion { const digest = hash(JSON.stringify(body)); return { ...body, id: digest.slice(0, 32), suggestionHash: digest }; }
/** @returns 全部确定性结果；预算失败整体抛错，不伪装成完整的前缀结果。 */
export function analyzeEvolution(read: EvolutionReadInput, cfg: ProjectConfig, analysisId: string, generatedAt: string): EvolutionAnalysis {
    const { index, input, settings } = read, basisHash = input.basisHash, latestK = latestKnowledge(read.knowledge), latestX = latestExperiences(read.experience);
    const latest = new Set([...latestK.map(row => reference("knowledge", row)), ...latestX.map(row => reference("experience", row))]);
    const baseK = new Set(knowledgeBaseRevisions(index, cfg, read.knowledge).map(row => reference("knowledge", row)));
    const selected = [...read.selectedK.map(row => ({ kind: "knowledge" as const, row })), ...read.selectedX.map(row => ({ kind: "experience" as const, row }))];
    const visible = new Set(selected.map(({ kind, row }) => reference(kind, row))), visibleKIds = new Set(read.selectedK.map(row => row.id));
    const latestEntries = selected.filter(({ kind, row }) => latest.has(reference(kind, row)));
    if (latestEntries.length > settings.maxEntries)
        throw new Error("演进最新条目超过预算");
    let omittedLinks = 0, pairs = 0;
    const nodes: EvolutionNode[] = [], edges: EvolutionEdge[] = [], suggestions: EvolutionSuggestion[] = [];
    const edge = (from: string, to: string, kind: EvolutionEdge["kind"]) => { if (visible.has(from) && visible.has(to))
        edges.push({ from, to, kind, basisHash });
    else
        omittedLinks++; };
    const suggestion = (type: EvolutionSuggestion["type"], references: string[], reason: string, counterEvidence: string) => { const value = evolutionSuggestion({ type, references, reason, counterEvidence, confidenceLabel: type === "exact-duplicate" ? "candidate" : "evidence-backed", basisHash, state: "pending-review-not-converted" }); if (!suggestions.some(row => row.id === value.id))
        suggestions.push(value); if (suggestions.length > settings.maxSuggestions)
        throw new Error("演进建议超过预算，未发布结果"); };
    for (const { kind, row } of selected) {
        const ref = reference(kind, row), sources: EvolutionSource[] = row.anchors.map(anchor => { const after = evidenceFingerprint(index, anchor.evidence) ?? null; return { reference: anchor.evidence, before: anchor.fingerprint, after, state: after === null ? "missing" : after === anchor.fingerprint ? "current" : "changed", category: "evidence" }; });
        if ("eventAnchors" in row)
            for (const anchor of row.eventAnchors) {
                const event = read.events.find(event => event.id === anchor.id), after = event ? hash(JSON.stringify(event)) : null;
                sources.push({ reference: anchor.id, before: anchor.fingerprint, after, state: after === null ? "missing" : after === anchor.fingerprint ? "current" : "changed", category: "event" });
                if (event?.artifact) {
                    const actual = read.snapshot.files.get(event.artifact.path)?.sha256 ?? null;
                    sources.push({ reference: event.artifact.path, before: event.artifact.hash, after: actual, state: actual === null ? "missing" : actual === event.artifact.hash ? "current" : "changed", category: "artifact" });
                }
            }
        const current = kind === "knowledge" ? knowledgeIsCurrent(row as typeof read.selectedK[number], index) : experienceIsCurrent(row as typeof read.selectedX[number], index, cfg, read.events, input.projectId, relative => read.snapshot.files.get(relative)?.sha256 ?? null);
        const projected = structuredClone(row) as unknown as Record<string, unknown>;
        let omitted = 0;
        for (const field of ["supersedes", "conflicts", "derivedFrom"]) {
            const values = projected[field];
            if (Array.isArray(values)) {
                const kept = values.filter(value => field === "derivedFrom" ? visible.has(String(value)) : visibleKIds.has(String(value)));
                omitted += values.length - kept.length;
                projected[field] = kept;
            }
        }
        nodes.push({ reference: ref, kind, id: row.id, revision: row.revision, recordHash: hash(JSON.stringify(row)), title: row.title, recordedAt: row.createdAt, latest: latest.has(ref), decision: row.decision, lifecycle: row.lifecycle ?? "active", sourceCurrent: current, baseConditionsMet: kind === "knowledge" ? baseK.has(ref) : null, scenario: "not-evaluated-no-task", repositories: maintenanceScope(kind, row), record: projected, sources, omittedLinks: omitted });
        if (row.revision > 1)
            edge(reference(kind, { id: row.id, revision: row.revision - 1 }), ref, "revision-next");
        for (const from of row.derivedFrom ?? [])
            edge(from, ref, "derived-from");
        if (kind === "knowledge" && latest.has(ref))
            for (const relation of ["supersedes", "conflicts"] as const)
                for (const id of (row as typeof read.selectedK[number])[relation] ?? []) {
                    const target = latestK.find(target => target.id === id);
                    if (++pairs > settings.maxPairs)
                        throw new Error("演进关系比较超过预算");
                    if (!target) {
                        suggestion("relation-anomaly", [ref], "原生关系目标不存在于当前账本。", "核对保留历史与原始人工决定；不自动删除关系。");
                        continue;
                    }
                    edge(ref, reference("knowledge", target), relation);
                    if (visible.has(reference("knowledge", target)) && target.lifecycle === "archived")
                        suggestion("relation-anomaly", [ref, reference("knowledge", target)], "原生关系指向已归档条目。", "归档不必然使关系错误；需人工复核意图。");
                }
    }
    const byRef = new Map(nodes.map(node => [node.reference, node]));
    for (const kind of ["knowledge", "experience"] as const) {
        const entries = latestEntries.filter(item => item.kind === kind).map(item => item.row);
        const analyzed = analyzeMaintenanceGroups(entries, {}, { maxEntries: settings.maxEntries, maxPairs: Math.max(0, settings.maxPairs - pairs), maxProposals: settings.maxSuggestions }, entry => byRef.get(reference(kind, entry))!.sourceCurrent, entry => maintenanceDuplicateKey(kind, entry));
        pairs += analyzed.pairs;
        for (const group of analyzed.groups)
            suggestion(group.action, group.entries.map(row => reference(kind, row)), group.action === "revalidate" ? "原生来源指纹与当前材料不一致，需要复核。" : group.action === "structure-conditions" ? "原生条目尚缺结构化场景规则。" : "原生严格重复规则发现同范围、同正文与同规则的条目。", group.action === "exact-duplicate" ? "仍须核对来源、关系和反例；候选不是合并许可。" : "来源变化或缺规则不证明业务陈述错误，不自动审核或应用。");
    }
    // 检测可见最新 K 替代图的强连通关系，用迭代可达性和共享比较预算，不进行无界递归。
    const supersedes = edges.filter(e => e.kind === "supersedes"), cycles = new Set<string>();
    for (const node of nodes.filter(n => n.kind === "knowledge" && n.latest)) {
        const pending = [node.reference], seen = new Set<string>();
        while (pending.length) {
            const at = pending.pop()!;
            if (seen.has(at))
                continue;
            seen.add(at);
            for (const e of supersedes.filter(e => e.from === at)) {
                if (++pairs > settings.maxPairs)
                    throw new Error("演进循环检查超过预算");
                if (e.to === node.reference) {
                    cycles.add(node.reference);
                    break;
                }
                pending.push(e.to);
            }
            if (cycles.has(node.reference))
                break;
        }
    }
    if (cycles.size)
        suggestion("relation-anomaly", [...cycles].sort(), "可见最新知识的替代关系存在循环。", "根据原始人审和证据显式修订关系；分析不会恢复或抑制条目。");
    const operations = [];
    for (const kind of ["knowledge", "experience"] as const)
        for (const op of (kind === "knowledge" ? read.knowledge : read.experience).appliedOperations ?? []) {
            const refs = op.outputRevisions;
            if (!refs.every(ref => visible.has(ref))) {
                if (refs.some(ref => visible.has(ref)))
                    omittedLinks++;
                continue;
            }
            const id = `O:${kind}:${op.operationId}`;
            operations.push({ id, kind, proposalRef: op.proposalRef, planHash: op.planHash, approvalHash: op.approvalHash, outputRevisions: refs, recordHash: hash(JSON.stringify(op)) });
            for (const ref of refs)
                edges.push({ from: id, to: ref, kind: "operation-output", basisHash });
        }
    return { version: 1, kind: "memory-evolution", analysisId, projectId: input.projectId, basisHash, generatedAt, timeline: { version: 1, nodes, events: read.events.map(event => ({ id: event.id, kind: event.kind, occurredAt: event.occurredAt, summary: event.summary, outcome: event.outcome, evidence: event.evidence, artifact: event.artifact ?? null, recordHash: hash(JSON.stringify(event)) })), operations, edges }, suggestions,
        coverage: { totalRevisions: read.knowledge.revisions.length + read.experience.revisions.length, selectedRevisions: nodes.length, latestEntries: latestEntries.length, scopeOmitted: read.scopeOmitted, windowOmitted: read.windowOmitted, omittedLinks: omittedLinks + nodes.reduce((sum, n) => sum + n.omittedLinks, 0), events: read.events.length, operations: operations.length, pairs, sourceChanges: nodes.reduce((sum, n) => sum + n.sources.filter(s => s.state !== "current").length, 0), limitations: ["未执行任务场景资格；当前性不等于本次可用。", "时间是记录声明，修订/原生回执才提供因果。", "未执行模型、embedding、契约行为矛盾推理或真实信息保留评审。", "建议未审核、未转换、未应用；部分跨范围/窗口关系省略。"] } };
}
