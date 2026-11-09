/**
 * 本地工作台的只读查询服务。分页、来源、图和账本在同一文件快照核对后返回。
 * 不调用建库、模型、embedding、场景写报告或维护应用；内存游标签名不写原项目。
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hash, relativePath } from "./paths";
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { WEB_DEFAULTS } from "./web-config";
import { queryCodeGraph, queryContractGraph } from "./query-graph";
import { selectGraphView, type GraphSelection } from "./query-graph-selection";
import { identifyFileLanguage, registeredLanguages } from "../languages/registry";
import { parseKnowledgeLedger, latestKnowledge, knowledgeIsCurrent, knowledgeBaseRevisions } from "./domain-store";
import { parseExperienceLedger, latestExperiences, experienceIsCurrent, experienceValidation } from "./experience-store";
import { parseEventLedger } from "./events";
import { parseMaintenanceProposal } from "./maintenance-store";
import { inspectMaintenanceProposal } from "./memory-maintenance";
import {parseServiceJob} from "./job-store";
import { readGenerationJobNative, type GenerationJobNativeView } from "./generation-job-native";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import type { ProjectConfig, MaintenanceProposal } from "./types";
import type { QueryEnvelope } from "./web-types";
import {queryCachePlans,queryCacheOperations} from "./cache-web-query";
import {queryEvolution} from "./evolution-service";
import {queryEvolutionGovernance} from "./evolution-web-query";
import {queryRelationWeb} from "./relation-web-commands";
import {queryTerms} from "./term-query";
import { WORKFLOW_KEYS, queryWorkflow } from "./workflow-query";
import { queryCommitTriggers } from "./commit-trigger-query";
import {querySemanticMemory} from "./semantic-memory-query";
import { queryStorageOperation, queryStorageOverview, queryStoragePlanViews } from "./storage-web-operation";
/** 公共查询只允许固定路由/键，避免拼写错误被解释为默认全库请求。 */
const KEYS: Record<string, string[]> = { "storage-operation": ["kind", "id"], "storage-plans": ["kind", "action", "id", "limit", "cursor"], ...WORKFLOW_KEYS, "commit-triggers":["id","section","limit","cursor"], "semantic-maintenance":["analysisId","section","limit","cursor"], "terms":["termId","latest","limit","cursor"],"term-candidates":["analysisId","limit","cursor"], "relation-preview":["analysisId","suggestionId","expectedHash","ownerRef","targetRef","action","relation"],"relation-intent":["intentId"],"relation-operation":["operationId"], "evolution-suggestion":["analysisId","id"],"evolution-conversion":["operationId"],project: [], sources: ["scope", "q", "limit", "cursor"], source: ["fileId", "contentHash", "startLine", "lines"],
    graph: ["kind", "scope", "language", "direction", "seed", "depth", "resolution", "limit", "cursor"], contracts: ["scope", "section", "limit", "cursor"],
    memories: ["kind", "id", "mode", "scope", "limit", "cursor"], memory: ["kind", "id", "revision", "limit", "cursor"], maintenance: ["id", "limit", "cursor"], jobs: ["limit", "cursor"], job: ["id"], artifacts: ["limit", "cursor"], artifact: ["id"], storage: [], evolution: ["analysisId","id","relation","section","limit","cursor"],"cache-plans":["id","limit","cursor"],"cache-operations":["id","limit","cursor"] };
const number = (value: string | undefined, fallback: number, min: number, max: number) => {
    if (value === undefined)
        return fallback;
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max)
        throw new QueryError(400, "query-number-invalid");
    return Number(value);
};
const scopeMatches = (id: string, scope: string | undefined) => !scope || id === scope || id.startsWith(scope + "/");
export class ProjectQueryService {
    private readonly cursorKey = randomBytes(32);
    constructor(readonly cfg: ProjectConfig) { }
    /** HMAC 相当于服务端签名：客户端可携带游标，但不能自行修改 offset 或资料摘要。 */
    private cursor(snapshot: string, filter: string, offset: number): string {
        const body = Buffer.from(JSON.stringify({ v: 1, snapshot, filter, offset })).toString("base64url");
        return body + "." + createHmac("sha256", this.cursorKey).update(body).digest("base64url");
    }
    /** 游标只在当前服务实例有效；快照、过滤器和页大小都绑定，不能把旧 offset 用到新资料。 */
    private offset(cursor: string | undefined, snapshot: string, filter: string): number {
        if (cursor === undefined)
            return 0;
        try {
            if (cursor.length > 2048)
                throw new Error();
            const [body, signature, ...extra] = cursor.split(".");
            if (!body || !signature || extra.length)
                throw new Error();
            const expected = createHmac("sha256", this.cursorKey).update(body).digest(), actual = Buffer.from(signature, "base64url");
            if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
                throw new Error();
            const value = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
            if (Object.keys(value).sort().join(",") !== "filter,offset,snapshot,v" || value.v !== 1 || !Number.isSafeInteger(value.offset) || Number(value.offset) < 0)
                throw new Error();
            if (value.snapshot !== snapshot || value.filter !== filter)
                throw new QueryError(409, "cursor-snapshot-changed");
            return Number(value.offset);
        }
        catch (error) {
            throw error instanceof QueryError ? error : new QueryError(400, "cursor-invalid");
        }
    }
    /**
     * 查询固定资源并在响应前重新核对所有输入。
     * @param route 固定枚举路由，外层 HTTP 不可传任意本地路径。
     * @param params 已解码且不重复的查询键。
     * @param hooks 仅测试时注入读后变更，不进入 HTTP 请求。
     * @returns 绑定快照、当前性、分页和覆盖的 DTO；实际 JSON 字节受配置限制。
     */
    async query(route: string, params: Record<string, string> = {}, hooks: {
        beforeVerify?: () => void | Promise<void>;
    } = {}): Promise<QueryEnvelope> {
        if (!Object.hasOwn(KEYS, route))
            throw new QueryError(404, "query-not-found");
        if (Object.keys(params).some(key => !KEYS[route]!.includes(key)) || Object.values(params).some(value => typeof value !== "string" || value.length > 32000 || /[\x00-\x1f]/.test(value)))
            throw new QueryError(400, "query-fields-invalid");
        const snapshot = new QuerySnapshot(this.cfg);
        await snapshot.initialize();
        const limit = route === "graph" ? Math.min(number(params.limit, 80, 1, 200), this.cfg.web?.maxGraphNodes ?? 200) : number(params.limit, 50, 1, 200);
        if (params.scope !== undefined) {
            try {
                relativePath(params.scope);
            }
            catch {
                throw new QueryError(400, "scope-invalid");
            }
        }
        const result = await this.select(snapshot, route, params);
        const snapshotId = snapshot.id(), filter = hash(JSON.stringify([route, Object.entries(params).filter(([key]) => key !== "cursor").sort(([a], [b]) => a < b ? -1 : 1)]));
        const offset = this.offset(params.cursor, snapshotId, filter), total = result.items?.length ?? 1;
        if (offset > total)
            throw new QueryError(400, "cursor-offset-invalid");
        let page = result.items?.slice(offset, offset + limit);
        if (route === "maintenance" && page) {
            // 列表先分页再生成原生完整预览；所有可能依据在 select 中已经绑定，页间摘要保持一致。
            page = page.map(raw => {
                const proposal = raw as MaintenanceProposal, plan = proposal.revisions.at(-1)!.plan;
                const recordBytes = ["knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json", "knowledge/project-identity.json"].reduce((sum, name) => sum + (snapshot.files.get(name)?.bytes ?? 0), 0);
                const sourceBytes = snapshot.index!.files.reduce((sum, file) => sum + file.bytes, 0), artifactBytes = [...snapshot.files.values()].filter(file => !file.relative.startsWith("knowledge/") && file.relative !== "index.json").reduce((sum, file) => sum + file.bytes, 0);
                // 原生预览按来源反复核验；这是保守预留，不是 I/O 实测统计。来源检查/依赖检查分别预留。
                const reserve = recordBytes * 3 + (sourceBytes + artifactBytes + 4096) * 6 * (plan.sources.length + 2);
                snapshot.accountNativeReads(reserve);
                const preview = inspectMaintenanceProposal(snapshot.index!, this.cfg, proposal);
                // 原生预览读取的有效性/关系也复核一次，不能另写一套 Web “当前资格”算法。
                snapshot.bind(`maintenance-view:${proposal.id}`, hash(JSON.stringify(preview)), () => {
                    snapshot.accountNativeReads(reserve);
                    return hash(JSON.stringify(inspectMaintenanceProposal(snapshot.index!, this.cfg, proposal)));
                });
                return preview;
            });
        }
        let data: Record<string, unknown> = result.items ? { ...result.data, items: page } : result.data;
        if (route === "graph" && page) {
            const shown = new Set((page as {
                id: string;
            }[]).map(node => node.id)), allEdges = result.data.edges as {
                from: string;
                to: string;
            }[];
            const edges = allEdges.filter(edge => shown.has(edge.from) && shown.has(edge.to)).slice(0, this.cfg.web?.maxGraphEdges ?? 500);
            data = { ...result.data, nodes: page, edges, omittedNodes: total - page.length, omittedEdges: allEdges.length - edges.length };
        }
        const returned = page?.length ?? 1, nextCursor = result.items && offset + returned < total ? this.cursor(snapshotId, filter, offset + returned) : null;
        const envelope: QueryEnvelope = { version: 1, snapshotId, generatedAt: snapshot.index?.generatedAt ?? null, freshness: snapshot.freshness,
            coverage: { indexedFiles: snapshot.index?.files.length ?? 0, sourceOmissions: snapshot.index?.omissions.length ?? 0, total, returned, omitted: Math.max(0, total - returned) }, nextCursor, data };
        const max = this.cfg.web?.maxQueryBytes ?? WEB_DEFAULTS.maxQueryBytes;
        if (Buffer.byteLength(JSON.stringify(envelope)) > max)
            throw new QueryError(413, "query-response-budget");
        await hooks.beforeVerify?.();
        await snapshot.verify();
        return envelope;
    }
    /** 固定路由的只读投影。数组保留原生顺序，分页统一在 query 中执行，避免资源间规则漂移。 */
    private async select(s: QuerySnapshot, route: string, p: Record<string, string>): Promise<{
        data: Record<string, unknown>;
        items?: unknown[];
    }> {
        if (Object.hasOwn(WORKFLOW_KEYS, route)) return queryWorkflow(s, route, p);
        if (route === "project")
            return { data: { projectId: s.projectId, status: s.freshness, indexedAt: s.index?.generatedAt ?? null,
                    repositories: s.index?.repositories.map(repo => ({ id: repo.id, git: repo.git, head: repo.head })) ?? [],
                    capabilities: { semantic: this.cfg.semanticAnalysis?.enabled === true, contracts: this.cfg.contracts?.enabled === true,tasks:this.cfg.web?.allowTasks===true,writeActions:this.cfg.web?.allowTasks?"explicit-tasks-only":"disabled" } } };
        if (route === "storage") return queryStorageOverview(s);
        if (route === "storage-operation") return queryStorageOperation(s, p.kind, p.id);
        if (route === "storage-plans") return queryStoragePlanViews(s, { kind: p.kind, action: p.action, id: p.id });
        if(route==="evolution")return queryEvolution(s,p);
        if(route==="evolution-suggestion"||route==="evolution-conversion")return queryEvolutionGovernance(s,route,p);
        if(["relation-preview","relation-intent","relation-operation"].includes(route))return queryRelationWeb(s,route,p);
        if(["terms","term-candidates"].includes(route))return queryTerms(s,route,p);
        if(route==="commit-triggers")return queryCommitTriggers(s,p);
        if(route==="semantic-maintenance")return querySemanticMemory(s,p);
        if (route === "jobs" || route === "job")
            return this.jobs(s, p, route === "job");
        if(route==="cache-plans"||route==="cache-operations"){if(!s.projectId)throw new QueryError(409,"project-identity-required");return route==="cache-plans"?queryCachePlans(s,p.id):queryCacheOperations(s,p.id);}
        const index = s.requireIndex();
        if (route === "sources") {
            const search = p.q?.toLowerCase();
            const files = index.files.filter(file => scopeMatches(file.id, p.scope) && (!search || file.id.toLowerCase().includes(search) || file.symbols.some(symbol => symbol.name.toLowerCase().includes(search))));
            return { data: { status: "current" }, items: files.map(file => ({ fileId: file.id, contentHash: file.hash, repository: file.repo, path: file.path, language: file.language, kind: file.kind, bytes: file.bytes, truncated: file.truncated, symbols: file.symbols })) };
        }
        if (route === "source") {
            if (!p.fileId || !/^[a-f0-9]{64}$/.test(p.contentHash ?? ""))
                throw new QueryError(400, "source-binding-required");
            const file = index.files.find(file => file.id === p.fileId);
            if (!file)
                throw new QueryError(404, "source-not-found");
            if (file.hash !== p.contentHash)
                throw new QueryError(409, "source-hash-changed");
            const start = number(p.startLine, 1, 1, 10000000), count = number(p.lines, 80, 1, 300), lines = file.text.split(/\r\n|\r|\n/);
            if (start > lines.length)
                throw new QueryError(400, "source-line-range");
            const text = lines.slice(start - 1, start - 1 + count).join("\n");
            if (Buffer.byteLength(text) > 64000)
                throw new QueryError(413, "source-snippet-budget");
            return { data: { fileId: file.id, contentHash: file.hash, startLine: start, endLine: Math.min(lines.length, start + count - 1), totalLines: lines.length, text, truncated: file.truncated } };
        }
        if (route === "graph") {
            const kind = p.kind ?? "code";
            if (!["code", "semantic"].includes(kind))
                throw new QueryError(400, "graph-kind-invalid");
            const value = queryCodeGraph(s, kind as "code" | "semantic"), depth = number(p.depth, 1, 0, 3);
            if (p.resolution !== undefined && !["static-binding", "syntax-reference", "possible-dispatch", "all"].includes(p.resolution))
                throw new QueryError(400, "graph-resolution-invalid");
            if (p.direction !== undefined && !["both", "incoming", "outgoing"].includes(p.direction))
                throw new QueryError(400, "graph-direction-invalid");
            if (p.language !== undefined && !registeredLanguages().some(row => row.id === p.language))
                throw new QueryError(400, "graph-language-invalid");
            const fileLanguages = new Map(index.files.map(file => [file.id, identifyFileLanguage(file.path).id]));
            const fileMatches = (fileId: string) => scopeMatches(fileId, p.scope) && (!p.language || fileLanguages.get(fileId) === p.language);
            let selected;
            try { selected = selectGraphView(value.nodes, value.edges, { scope: p.scope, language: p.language,
                resolution: (p.resolution ?? "static-binding") as GraphSelection["resolution"],
                direction: (p.direction ?? "both") as GraphSelection["direction"], seed: p.seed, depth }); }
            catch (error) { throw new QueryError((error as Error).message === "graph-seed-not-found" ? 404 : 409, (error as Error).message === "graph-seed-not-found" ? "graph-seed-not-found" : "graph-selection-invalid"); }
            const { nodes, edges } = selected, allowed = new Set(nodes.map(node => node.id));
            const totalNodes = nodes.length, totalEdges = edges.length;
            const rawCoverage = value.coverage as {
                files?: {
                    fileId: string;
                    status: string;
                }[];
                status?: string;
                summary?: unknown;
                limitations?: unknown;
            } | null;
            const covered = (rawCoverage?.files ?? []).filter(row => fileMatches(row.fileId)), statuses: Record<string, number> = {};
            for (const row of covered)
                statuses[row.status] = (statuses[row.status] ?? 0) + 1;
            // 未解析调用也是范围内信息：同时收窄来源和候选 ID，不能从候选字段泄漏范围外节点。
            const unresolved = value.unresolved.filter(raw => { const row = raw as {
                origin?: {
                    fileId?: string;
                };
            }; return !!row.origin?.fileId && fileMatches(row.origin.fileId); })
                .map(raw => { const row = raw as {
                candidateIds: string[];
            }; return { ...row, candidateIds: row.candidateIds.filter(id => allowed.has(id)) }; });
            return { data: { status: value.status, graphBasis: value.basis, edges, totalNodes, totalEdges, omissions: selected.omissions,
                    languages: registeredLanguages().filter(language => (rawCoverage?.files ?? []).some(row => scopeMatches(row.fileId, p.scope) && fileLanguages.get(row.fileId) === language.id)),
                    coverage: { status: rawCoverage?.status ?? "saved-code-graph", files: covered.length, statuses, limitations: rawCoverage?.limitations ?? [] }, unresolved: unresolved.slice(0, 200), unresolvedOmitted: Math.max(0, unresolved.length - 200) }, items: nodes };
        }
        if (route === "contracts") {
            const result = queryContractGraph(s);
            if (!result.graph)
                return { data: { status: result.status }, items: [] };
            const graph = result.graph, section = p.section ?? "operations";
            if (p.scope && !graph.services.some(service => service.id === p.scope))
                throw new QueryError(404, "contract-service-not-found");
            const endpoints = graph.http?.endpoints.filter(row => !p.scope || row.serviceId === p.scope) ?? [], httpIds = new Set(endpoints.map(row => row.id));
            const messageEndpoints = graph.messages?.endpoints.filter(row => !p.scope || row.serviceId === p.scope) ?? [], messageIds = new Set(messageEndpoints.map(row => row.id));
            const nodes = [...graph.operations, ...graph.schemas].filter(row => !p.scope || row.serviceId === p.scope), ids = new Set(nodes.map(row => row.id));
            const sections: Record<string, unknown[]> = {
                "message-endpoints": messageEndpoints,
                "message-relations": graph.messages?.relations.filter(row => messageIds.has(row.producer) && messageIds.has(row.consumer)).map(row => ({ ...row, producerEndpoint: messageEndpoints.find(endpoint => endpoint.id === row.producer)!, consumerEndpoint: messageEndpoints.find(endpoint => endpoint.id === row.consumer)! })) ?? [],
                "message-coverage": graph.messages?.coverage.filter(row => !p.scope || row.serviceId === p.scope) ?? [],
                "message-unresolved": graph.messages?.unresolved.filter(row => messageIds.has(row.endpoint)).map(row => ({ ...row, candidates: row.candidates.filter(id => messageIds.has(id)), omittedCandidates: p.scope ? null : row.omittedCandidates })) ?? [],
                services: graph.services.filter(row => !p.scope || row.id === p.scope), operations: graph.operations.filter(row => ids.has(row.id)), schemas: graph.schemas.filter(row => ids.has(row.id)),
                relations: graph.relations.filter(row => ids.has(row.from) && ids.has(row.to)), coverage: graph.coverage.filter(row => !p.scope || row.serviceId === p.scope), endpoints,
                // 展示双边来源必须来自同一份已验证图，不能让前端再跨快照拼接两个 endpoint。
                "http-relations": graph.http?.relations.filter(row => httpIds.has(row.client) && httpIds.has(row.provider))
                    .map(row=>({...row,clientEndpoint:endpoints.find(endpoint=>endpoint.id===row.client)!,providerEndpoint:endpoints.find(endpoint=>endpoint.id===row.provider)!})) ?? [], "http-coverage": graph.http?.coverage.filter(row => !p.scope || row.serviceId === p.scope) ?? [],
                unresolved: graph.http?.unresolved.filter(row => httpIds.has(row.client)).map(row => ({ ...row, candidates: row.candidates.filter(id => httpIds.has(id)) })) ?? [] };
            if (!Object.hasOwn(sections, section))
                throw new QueryError(400, "contract-section-invalid");
            const httpLimitations = (graph.http?.limitations ?? []).filter(value => !p.scope || !value.startsWith("client-symbol-not-bound:") || value.startsWith(`client-symbol-not-bound:${p.scope}:`));
            const messageLimitations = (graph.messages?.limitations ?? []).filter(value => !p.scope || !value.startsWith("channel-not-observed:") && (!value.startsWith("channel-binding-not-observed:") || value.split(":")[2] === p.scope));
            const messageCoverage = { omittedEndpoints: p.scope ? null : graph.messages?.omittedEndpoints ?? 0, omittedRelations: p.scope ? null : graph.messages?.omittedRelations ?? 0 };
            const scopeOmittedRelations = p.scope ? (graph.http?.relations.length ?? 0) - (sections["http-relations"]?.length ?? 0) : 0;
            return { data: { status: result.status, graphStatus: graph.status, graphBasis: graph.basisHash, version: graph.version, section, limitations: graph.limitations, httpLimitations, messageLimitations, messageCoverage, scopeOmittedRelations }, items: sections[section]! };
        }
        if (route === "memories" || route === "memory")
            return this.memories(s, p, route === "memory");
        if (route === "maintenance") {
            const names = s.list("knowledge/maintenance/proposals", 1000);
            if (names.some(name => !/^[a-f0-9]{32}\.json$/.test(name)))
                throw new QueryError(409, "maintenance-storage-invalid");
            if (p.id !== undefined && !/^[a-f0-9]{32}$/.test(p.id))
                throw new QueryError(400, "maintenance-id-invalid");
            const proposals = names.map(name => parseMaintenanceProposal(s.json(`knowledge/maintenance/proposals/${name}`, 1000000), s.projectId!));
            if (p.id && !proposals.some(row => row.id === p.id))
                throw new QueryError(404, "maintenance-not-found");
            // 原生预览会读取 K/X/事件，先把这些资料及依据纳入快照，之后统一复核。
            s.read("knowledge/domain.json", 8000000);
            s.read("knowledge/experiences.json", 8000000);
            this.events(s);
            return { data: { status: "current", writeActions: false }, items: proposals.filter(row => !p.id || row.id === p.id) };
        }
        if (route === "artifacts" || route === "artifact")
            return this.artifacts(s, p, route === "artifact");
        throw new QueryError(404, "query-not-found");
    }
    /** 事件指向的产物先纳入快照，原生经验有效性继续由原函数判断，不另写资格算法。 */
    private events(s: QuerySnapshot) {
        const events = parseEventLedger(s.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, s.projectId!);
        const seen = new Set<string>();
        for (const event of events)
            if (event.artifact && !seen.has(event.artifact.path)) {
                seen.add(event.artifact.path);
                s.read(event.artifact.path, 16000000);
            }
        return events;
    }
    /** K/X 共用原生解析与基础当前性；缺少实际任务时不能把 accepted 或来源有效解释成场景匹配。 */
    private memories(s: QuerySnapshot, p: Record<string, string>, one: boolean) {
        if (!["knowledge", "experience"].includes(p.kind ?? ""))
            throw new QueryError(400, "memory-kind-required");
        if (p.mode !== undefined && !["latest", "history"].includes(p.mode))
            throw new QueryError(400, "memory-mode-invalid");
        if (one && (!/^[a-f0-9]{24}$/.test(p.id ?? "") || p.revision !== undefined && !/^[1-9][0-9]*$/.test(p.revision)))
            throw new QueryError(400, "memory-reference-invalid");
        if (!one && p.id !== undefined && !/^[a-f0-9]{24}$/.test(p.id))
            throw new QueryError(400, "memory-reference-invalid");
        const index = s.requireIndex(), knowledge = p.kind === "knowledge";
        if (p.scope !== undefined && !index.repositories.some(repo => repo.id === p.scope))
            throw new QueryError(404, "memory-repository-not-found");
        const ledger = knowledge ? parseKnowledgeLedger(s.json("knowledge/domain.json", 8000000) ?? { version: 1, revisions: [] }, s.projectId!) : parseExperienceLedger(s.json("knowledge/experiences.json", 8000000) ?? { version: 1, revisions: [] }, s.projectId!);
        const events = knowledge ? [] : this.events(s);
        const latest = knowledge ? latestKnowledge(ledger as ReturnType<typeof parseKnowledgeLedger>) : latestExperiences(ledger as ReturnType<typeof parseExperienceLedger>);
        const latestRefs = new Set(latest.map(row => `${row.id}:${row.revision}`));
        // 关系抑制必须复用原生规则：过期的新规则仍可能抑制旧规则，不能在 UI 自行复活。
        const baseKnowledge = knowledge ? new Set(knowledgeBaseRevisions(index, this.cfg, ledger as ReturnType<typeof parseKnowledgeLedger>).map(row => `${row.id}:${row.revision}`)) : null;
        // 精确 ID 在分页前筛选，避免候选排在第二页时深链接失效；不改变原有 history 接口。
        // 不带 id 的列表仍返回原集合；mode=latest 的深链接只会选中服务端当前最新修订。
        const entries = (one || p.mode === "history" ? ledger.revisions : latest).filter(row => (p.id === undefined || row.id === p.id) && (!one || p.revision === undefined || row.revision === Number(p.revision)))
            .filter(row => !p.scope || (knowledge ? row.evidence.every(ref => ref.startsWith(`F:${p.scope}/`) || ref.startsWith(`C:${p.scope}:`)) : (row as ReturnType<typeof latestExperiences>[number]).repositories.every(repo => repo === p.scope)));
        if ((one || p.id !== undefined) && !entries.length)
            throw new QueryError(404, "memory-not-found");
        const rows = entries.map(row => ({ record: row, recordHash: hash(JSON.stringify(row)), latest: latestRefs.has(`${row.id}:${row.revision}`),
            sourceCurrent: knowledge ? knowledgeIsCurrent(row as ReturnType<typeof latestKnowledge>[number], index) : experienceIsCurrent(row as ReturnType<typeof latestExperiences>[number], index, this.cfg, events, s.projectId!, relative => s.files.get(relative)?.sha256 ?? null),
            baseConditionsMet: knowledge ? baseKnowledge!.has(`${row.id}:${row.revision}`) : null,
            validation: knowledge ? null : experienceValidation(row as ReturnType<typeof latestExperiences>[number], events), scenario: "not-evaluated-no-task", lifecycle: row.lifecycle ?? "active" }));
        return { data: { kind: p.kind, mode: one ? "history" : p.mode ?? "latest", scenario: "not-evaluated-no-task" }, items: rows };
    }
    /** 直接读已保存任务。禁止经普通 job executor 查询，因为它可能先建库、取锁或调用模型。 */
    private jobs(s: QuerySnapshot, p: Record<string, string>, one: boolean) {
        if (one && !/^[a-f0-9-]{36}$/.test(p.id ?? ""))
            throw new QueryError(400, "job-id-invalid");
        const names = s.list("service-jobs", (this.cfg.server?.maxJobs ?? 1000) + 4).filter(name => !name.startsWith("."));
        if (names.some(name => !/^[a-f0-9-]{36}\.json$/.test(name)))
            throw new QueryError(409, "job-storage-invalid");
        const selected = one ? names.filter(name => name === p.id + ".json") : names;
        if (one && !selected.length)
            throw new QueryError(404, "job-not-found");
        const rows = selected.map(name => {
            const job = parseServiceJob(s.json(`service-jobs/${name}`, (this.cfg.server?.maxResultBytes ?? 4000000) + 16000),name.slice(0,-5));
            let native: GenerationJobNativeView | null = null, verified = false;
            if (job.native) {
                if (job.native.projectId !== s.projectId) throw new QueryError(409, "job-native-project-mismatch");
                const read = () => readGenerationJobNative(this.cfg.output, s.projectId!, job.native!.binding, new EvolutionGovernanceBudget(bytes => s.accountNativeReads(bytes)));
                // 原生材料缺失仍可显示任务历史；预算错误不能吞成一个成功的unknown响应。
                try { native = read(); verified = true; }
                catch (error) { if (error instanceof QueryError) throw error; if (error instanceof EvolutionGovernanceBudgetError) throw new QueryError(413, "generation-job-read-budget"); }
                if (native) s.bind(`job-native:${job.id}`, hash(JSON.stringify(native)), () => hash(JSON.stringify(read())));
            }
            const status = job.native && job.status === "complete" && (!verified || !native?.complete) ? "outcome-unknown" : job.status;
            // 新生成任务展示原生状态投影，不把任务result中的任意自述当权威模型结果。
            // 旧任务继续只在详情显示已保存result，业务文本只能按数据展示。
            return { id: job.id, action: job.action, status, createdAt: job.createdAt, finishedAt: job.finishedAt ?? null, hasResult: Object.hasOwn(job, "result"), error: job.error ? "task-failed-see-local-record" : null,
                cancelRequested:!!job.control,cancelReason:job.control?.reason??null,
                ...(job.native ? { native, binding: job.native.binding, authority: verified ? "verified" : "unverified" } : {}),
                ...(one ? { result: job.native ? native : job.status === "complete" ? job.result ?? null : null, renderAs: "data-only" } : {}) };
        });
        return { data: { status: "current" }, items: rows };
    }
    /** 下载 ID 由项目、登记路径和摘要推导，HTTP 不接受任意 path，正文作为不可信文本包装。 */
    private artifacts(s: QuerySnapshot, p: Record<string, string>, one: boolean) {
        const events = this.events(s), rows = new Map<string, {
            id: string;
            path: string;
            sha256: string;
        }>();
        for (const event of events)
            if (event.artifact && /^(?:runs|audits|reviews|knowledge\/extractions)\/[a-f0-9-]{24,36}\/[^/]+\.(?:json|md|txt|patch)$/.test(event.artifact.path)) {
                const id = hash(JSON.stringify([s.projectId, event.artifact.path, event.artifact.hash]));
                rows.set(id, { id, path: event.artifact.path, sha256: event.artifact.hash });
            }
        if (!one)
            return { data: { status: "current", selection: "native-event-artifacts" }, items: [...rows.values()].map(row => ({ id: row.id, name: row.path.split("/").at(-1), sha256: row.sha256 })) };
        if (!/^[a-f0-9]{64}$/.test(p.id ?? ""))
            throw new QueryError(400, "artifact-id-invalid");
        const row = rows.get(p.id!);
        if (!row)
            throw new QueryError(404, "artifact-not-registered");
        const bytes = s.read(row.path, Math.min(this.cfg.web?.maxQueryBytes ?? 2000000, 2000000));
        if (!bytes || hash(bytes) !== row.sha256)
            throw new QueryError(409, "artifact-changed");
        let content: string;
        try {
            content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        }
        catch {
            throw new QueryError(415, "artifact-not-text");
        }
        return { data: { id: row.id, name: row.path.split("/").at(-1), contentType: "text/plain", content, sha256: row.sha256, renderAs: "text-only" } };
    }
}
