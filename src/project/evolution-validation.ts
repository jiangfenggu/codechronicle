/** 演进持久格式验证：严格字段、完整引用、图端点、摘要和覆盖。不用 as 将派生 JSON 变成权威结论。 */
import { hash, relativePath } from "./paths";
import { parseKnowledgeDraft } from "./domain-store";
import { parseExperienceDraft } from "./experience-store";
import { parseEvolutionOptions } from "./evolution-config";
import { evolutionSuggestion } from "./evolution-analysis";
import type { EvolutionAnalysis, EvolutionInput, EvolutionStart, EvolutionManifest, EvolutionNode, EvolutionSuggestion } from "./evolution-types";
export const EVOLUTION_FILES = ["input.json", "timeline.json", "suggestions.json", "coverage.json"] as const;
export const EVOLUTION_NATIVE_FILES = ["knowledge/project-identity.json", "index.json", "storage-compatibility.json", ".restore-in-progress.json", "knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json"] as const;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export function evolutionExact(raw: unknown, fields: string): Record<string, unknown> { if (!object(raw) || Object.keys(raw).sort().join(",") !== fields.split(",").sort().join(","))
    throw new Error("演进对象字段无效"); return raw; }
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(v);
const count = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0 && Number(v) <= 1000000;
const text = (v: unknown) => typeof v === "string" && v.length <= 32000;
const ref = (v: unknown) => typeof v === "string" && /^[KX]:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(v);
export function parseEvolutionStart(raw: unknown): EvolutionStart { const o = evolutionExact(raw, "version,kind,analysisId,projectId,basisHash,createdAt"); if (o.version !== 1 || o.kind !== "evolution-start" || !uuid(o.analysisId) || typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId) || !sha(o.basisHash) || typeof o.createdAt !== "string" || !Number.isFinite(Date.parse(o.createdAt)))
    throw new Error("演进开始记录无效"); return raw as EvolutionStart; }
export function parseEvolutionInput(raw: unknown): EvolutionInput {
    const o = evolutionExact(raw, "version,projectId,protocolHash,configurationHash,basisHash,options,files");
    parseEvolutionOptions(o.options);
    if (o.version !== 1 || typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId) || !sha(o.protocolHash) || !sha(o.configurationHash) || !sha(o.basisHash) || !Array.isArray(o.files) || o.files.length > 50000)
        throw new Error("演进输入无效");
    const seen = new Set<string>();
    for (const item of o.files) {
        const file = evolutionExact(item, "relative,sha256,bytes");
        if (typeof file.relative !== "string" || seen.has(file.relative) || file.sha256 !== null && !sha(file.sha256) || !Number.isSafeInteger(file.bytes) || Number(file.bytes) < 0 || Number(file.bytes) > 64000000 || file.sha256 === null && file.bytes !== 0)
            throw new Error("演进输入文件无效");
        relativePath(file.relative);
        seen.add(file.relative);
    }
    if (EVOLUTION_NATIVE_FILES.some(name => !seen.has(name)))
        throw new Error("演进缺少原生核心输入");
    const { basisHash, ...body } = o;
    if (hash(JSON.stringify(body)) !== basisHash)
        throw new Error("演进输入基线摘要无效");
    return raw as EvolutionInput;
}
export function parseEvolutionManifest(raw: unknown): EvolutionManifest {
    const o = evolutionExact(raw, "version,kind,analysisId,projectId,basisHash,files");
    if (o.version !== 1 || o.kind !== "evolution-manifest" || !uuid(o.analysisId) || !sha(o.basisHash) || !Array.isArray(o.files) || o.files.length !== 4)
        throw new Error("演进清单无效");
    for (const [i, item] of o.files.entries()) {
        const f = evolutionExact(item, "path,sha256,bytes");
        if (f.path !== EVOLUTION_FILES[i] || !sha(f.sha256) || !Number.isSafeInteger(f.bytes) || Number(f.bytes) < 1 || Number(f.bytes) > 32000000)
            throw new Error("演进负载清单无效");
    }
    return raw as EvolutionManifest;
}
export function parseEvolutionAnalysis(raw: unknown, input: EvolutionInput): EvolutionAnalysis {
    const o = evolutionExact(raw, "version,kind,analysisId,projectId,basisHash,generatedAt,timeline,suggestions,coverage");
    if (o.version !== 1 || o.kind !== "memory-evolution" || !uuid(o.analysisId) || o.projectId !== input.projectId || o.basisHash !== input.basisHash || !text(o.generatedAt))
        throw new Error("演进结果身份无效");
    const timeline = evolutionExact(o.timeline, "version,nodes,events,operations,edges");
    if (timeline.version !== 1 || !Array.isArray(timeline.nodes) || timeline.nodes.length > 10000 || !Array.isArray(timeline.events) || timeline.events.length > 50000 || !Array.isArray(timeline.operations) || timeline.operations.length > 1000 || !Array.isArray(timeline.edges) || timeline.edges.length > 200000 || !Array.isArray(o.suggestions) || o.suggestions.length > 100)
        throw new Error("演进结果预算无效");
    const nodes = new Map<string, EvolutionNode>();
    for (const rawNode of timeline.nodes) {
        const n = evolutionExact(rawNode, "reference,kind,id,revision,recordHash,title,recordedAt,latest,decision,lifecycle,sourceCurrent,baseConditionsMet,scenario,repositories,record,sources,omittedLinks");
        if (!ref(n.reference) || nodes.has(String(n.reference)) || !sha(n.recordHash) || !text(n.title) || !text(n.recordedAt) || typeof n.latest !== "boolean" || !["accepted", "candidate", "rejected"].includes(String(n.decision)) || !["active", "archived"].includes(String(n.lifecycle)) || typeof n.sourceCurrent !== "boolean" || n.baseConditionsMet !== null && typeof n.baseConditionsMet !== "boolean" || n.scenario !== "not-evaluated-no-task" || !Array.isArray(n.repositories) || n.repositories.some(repo => typeof repo !== "string" || input.options.scope && repo !== input.options.scope) || !object(n.record) || !Array.isArray(n.sources) || n.sources.length > 4000 || !count(n.omittedLinks))
            throw new Error("演进节点无效");
        if (n.kind === "knowledge")
            parseKnowledgeDraft(n.record);
        else if (n.kind === "experience")
            parseExperienceDraft(n.record);
        else
            throw new Error("演进节点种类无效");
        if (n.reference !== `${n.kind === "knowledge" ? "K" : "X"}:${n.id}:${n.revision}` || n.record.id !== n.id || n.record.revision !== n.revision || n.record.decision !== n.decision || n.record.title !== n.title)
            throw new Error("演进修订引用无效");
        if (n.record.createdAt !== n.recordedAt || (n.record.lifecycle ?? "active") !== n.lifecycle || n.omittedLinks === 0 && hash(JSON.stringify(n.record)) !== n.recordHash)
            throw new Error("演进原记录摘要不符");
        if (input.options.scope && (!Array.isArray(n.record.evidence) || n.record.evidence.some(ref => typeof ref !== "string" || !(ref.startsWith(`F:${input.options.scope}/`) || ref.startsWith(`C:${input.options.scope}:`)))))
            throw new Error("演进正文来源范围越界");
        if (n.baseConditionsMet === true && (n.kind !== "knowledge" || !n.latest || n.decision !== "accepted" || n.lifecycle !== "active" || !n.sourceCurrent))
            throw new Error("演进基础状态矛盾");
        for (const rawSource of n.sources) {
            const s = evolutionExact(rawSource, "reference,before,after,state,category");
            if (!text(s.reference) || !sha(s.before) || s.after !== null && !sha(s.after) || !["evidence", "event", "artifact"].includes(String(s.category)) || s.state !== (s.after === null ? "missing" : s.before === s.after ? "current" : "changed"))
                throw new Error("演进来源差异无效");
        }
        nodes.set(String(n.reference), rawNode as EvolutionNode);
    }
    // 一次建立索引，避免每个修订都重新扫描全图（Java 对照：Map/Set 的查找）。
    const visibleLatest = new Map<string, number>(), knowledgeIds = new Set<string>();
    for (const n of nodes.values()) {
        const key = `${n.kind}:${n.id}`;
        visibleLatest.set(key, Math.max(visibleLatest.get(key) ?? 0, n.revision));
        if (n.kind === "knowledge") knowledgeIds.add(n.id);
    }
    for (const n of nodes.values()) {
        if (n.kind === "experience" && n.baseConditionsMet !== null)
            throw new Error("经验不能自报知识基础资格");
        if (n.latest && visibleLatest.get(`${n.kind}:${n.id}`) !== n.revision)
            throw new Error("演进历史不能伪装最新");
        const anchors = n.record.anchors as {
            evidence: string;
            fingerprint: string;
        }[];
        if (anchors.some(anchor => !n.sources.some(source => source.category === "evidence" && source.reference === anchor.evidence && source.before === anchor.fingerprint)))
            throw new Error("演进缺少原生来源锚点");
        for (const field of ["supersedes", "conflicts", "derivedFrom"]) {
            const values = n.record[field];
            if (Array.isArray(values) && values.some(value => typeof value !== "string" || (field === "derivedFrom" ? !nodes.has(value) : !knowledgeIds.has(value))))
                throw new Error("演进投影含范围外关联");
        }
        if (n.sourceCurrent && n.sources.some(s => s.state !== "current"))
            throw new Error("演进来源状态矛盾");
    }
    const all = new Set(nodes.keys());
    for (const rawOp of timeline.operations) {
        const op = evolutionExact(rawOp, "id,kind,proposalRef,planHash,approvalHash,outputRevisions,recordHash");
        if (typeof op.id !== "string" || !/^O:(knowledge|experience):[a-f0-9]{32}$/.test(op.id) || all.has(op.id) || !sha(op.planHash) || !sha(op.approvalHash) || !sha(op.recordHash) || typeof op.proposalRef !== "string" || !/^M:[a-f0-9]{32}:[1-9][0-9]*$/.test(op.proposalRef) || !Array.isArray(op.outputRevisions) || !op.outputRevisions.length || op.outputRevisions.some(ref => !nodes.has(ref)))
            throw new Error("演进回执无效");
        all.add(op.id);
    }
    for (const rawEvent of timeline.events) {
        const e = evolutionExact(rawEvent, "id,kind,occurredAt,summary,outcome,evidence,artifact,recordHash");
        if (typeof e.id !== "string" || !/^E:[a-f0-9]{32}$/.test(e.id) || all.has(e.id) || !sha(e.recordHash) || !text(e.occurredAt) || !text(e.summary) || !text(e.outcome) || !Array.isArray(e.evidence) || e.evidence.some(ref => typeof ref !== "string" || input.options.scope && !(ref.startsWith(`F:${input.options.scope}/`) || ref.startsWith(`C:${input.options.scope}:`))))
            throw new Error("演进事件无效");
        if (e.artifact !== null) {
            const a = evolutionExact(e.artifact, "path,hash");
            if (typeof a.path !== "string" || !sha(a.hash))
                throw new Error("演进事件产物无效");
            relativePath(a.path);
        }
        all.add(e.id);
    }
    const operations = new Map(timeline.operations.map(raw => {const op = raw as {id:string;outputRevisions:string[]};return [op.id,op];}));
    const seenEdges = new Set<string>();
    for (const rawEdge of timeline.edges) {
        const e = evolutionExact(rawEdge, "from,to,kind,basisHash");
        if (!all.has(String(e.from)) || !nodes.has(String(e.to)) || !["revision-next", "derived-from", "supersedes", "conflicts", "operation-output"].includes(String(e.kind)) || e.basisHash !== input.basisHash)
            throw new Error("演进边断链");
        if (e.kind === "revision-next") {
            const from = nodes.get(String(e.from)), to = nodes.get(String(e.to));
            if (!from || !to || from.id !== to.id || from.kind !== to.kind || to.revision !== from.revision + 1)
                throw new Error("演进修订因果无效");
        }
        const from = nodes.get(String(e.from)), to = nodes.get(String(e.to))!, key = `${e.kind}:${e.from}:${e.to}`;
        if (seenEdges.has(key)) throw new Error("演进重复关系边");
        seenEdges.add(key);
        if (e.kind === "operation-output" && !operations.get(String(e.from))?.outputRevisions.includes(String(e.to)))
            throw new Error("演进回执边缺少输出依据");
        if (e.kind === "derived-from" && (!Array.isArray(to.record.derivedFrom) || !to.record.derivedFrom.includes(e.from)))
            throw new Error("演进派生边缺少原修订依据");
        if ((e.kind === "supersedes" || e.kind === "conflicts") && (!from?.latest || !to.latest || from.kind !== "knowledge" || to.kind !== "knowledge" || !Array.isArray(from.record[e.kind]) || !(from.record[e.kind] as unknown[]).includes(to.id)))
            throw new Error("演进关系边缺少最新原生依据");
    }
    const allowedInputs = new Set<string>(EVOLUTION_NATIVE_FILES);
    for (const event of timeline.events) {
        const e = event as {
            artifact: {
                path: string;
            } | null;
        };
        if (e.artifact)
            allowedInputs.add(e.artifact.path);
    }
    if (input.files.some(file => !allowedInputs.has(file.relative)))
        throw new Error("演进输入超出核心与事件产物闭包");
    const suggestionIds = new Set<string>();
    for (const value of o.suggestions) {
        const s = evolutionExact(value, "id,type,references,reason,counterEvidence,confidenceLabel,suggestionHash,basisHash,state");
        if (!Array.isArray(s.references) || !s.references.length || s.references.some(ref => !nodes.has(ref)) || !text(s.reason) || !text(s.counterEvidence) || !["revalidate", "exact-duplicate", "structure-conditions", "relation-anomaly"].includes(String(s.type)) || s.confidenceLabel !== (s.type === "exact-duplicate" ? "candidate" : "evidence-backed") || s.basisHash !== input.basisHash || s.state !== "pending-review-not-converted" || suggestionIds.has(String(s.id)))
            throw new Error("演进建议无效");
        const { id, suggestionHash, ...body } = s;
        if (JSON.stringify(evolutionSuggestion(body as unknown as Omit<EvolutionSuggestion, "id" | "suggestionHash">)) !== JSON.stringify({ ...body, id, suggestionHash }))
            throw new Error("演进建议摘要无效");
        suggestionIds.add(String(s.id));
    }
    const c = evolutionExact(o.coverage, "totalRevisions,selectedRevisions,latestEntries,scopeOmitted,windowOmitted,omittedLinks,events,operations,pairs,sourceChanges,limitations");
    for (const [key, v] of Object.entries(c))
        if (key !== "limitations" && !count(v))
            throw new Error("演进覆盖无效");
    if (c.selectedRevisions !== nodes.size || c.latestEntries !== [...nodes.values()].filter(n=>n.latest).length || c.sourceChanges !== [...nodes.values()].reduce((sum,n)=>sum+n.sources.filter(s=>s.state!=="current").length,0) || c.events !== timeline.events.length || c.operations !== timeline.operations.length || Number(c.selectedRevisions) + Number(c.scopeOmitted) + Number(c.windowOmitted) !== c.totalRevisions || !Array.isArray(c.limitations) || c.limitations.some(v => !text(v)))
        throw new Error("演进覆盖不一致");
    return raw as EvolutionAnalysis;
}
