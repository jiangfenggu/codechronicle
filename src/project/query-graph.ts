/** 只读图投影：复用原生缓存校验器，不调用 graph/index 构建或 Java/Python 解析助手。 */
import { hash } from "./paths";
import { parseStoredCodeGraph } from "./graph";
import { parseStoredSemanticGraph } from "./semantic-storage-validation";
import { semanticInputFingerprint } from "./semantic-service";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { parseSemanticConfig } from "./semantic-config";
import { contractInput } from "./contract-input";
import { parseStoredContractGraph } from "./contract-validation";
import { parseContractManifest } from "./contract-store";
import { QueryError, QuerySnapshot } from "./query-snapshot";
import type { QueryGraphNode, QueryGraphEdge } from "./web-types";
import type { ContractGraph } from "./contract-types";
import { identifyFileLanguage } from "../languages/registry";
/** 所有 pointer/负载进入同一快照绑定；helper 只读摘要检查不启动工具。 */
export function queryCodeGraph(snapshot: QuerySnapshot, kind: "code" | "semantic") {
    const index = snapshot.requireIndex(), cfg = snapshot.cfg;
    const files = new Map(index.files.map(file => [file.id, file]));
    const languageOf = (id: string) => identifyFileLanguage(files.get(id)!.path).id;
    const raw = snapshot.json("graph/code-graph.json", 128000000);
    if (raw === null)
        return { status: "not-built", basis: null, nodes: [], edges: [], coverage: null, unresolved: [] };
    let old;
    try {
        old = parseStoredCodeGraph(raw, index, cfg);
    }
    catch {
        return { status: "invalid-or-stale", basis: null, nodes: [], edges: [], coverage: null, unresolved: [] };
    }
    let nodes: QueryGraphNode[], edges: QueryGraphEdge[], coverage: unknown, unresolved: unknown[], basis: string;
    if (kind === "code") {
        basis = old.basis;
        coverage = { summary: old.coverage, files: old.fileCapabilities };
        unresolved = [];
        nodes = old.nodes.map(node => ({ id: node.id, language: languageOf(node.file), name: node.name, kind: node.kind, fileId: node.file, contentHash: node.hash, startLine: node.startLine, endLine: node.endLine }));
        const byId = new Map(nodes.map(node => [node.id, node]));
        edges = old.edges.map(edge => ({ id: hash(JSON.stringify(edge)), from: edge.from, to: edge.to, kind: edge.kind, resolution: edge.resolution,
            assumptions: [], target: { fileId: byId.get(edge.to)!.fileId, contentHash: byId.get(edge.to)!.contentHash, startLine: byId.get(edge.to)!.startLine, endLine: byId.get(edge.to)!.endLine },
            source: { fileId: edge.file, contentHash: index.files.find(file => file.id === edge.file)!.hash, startLine: edge.line, endLine: edge.line } }));
    }
    else {
        const config = parseSemanticConfig(cfg.semanticAnalysis);
        if (!config?.enabled)
            return { status: "disabled", basis: null, nodes: [], edges: [], coverage: null, unresolved: [] };
        const pointer = snapshot.json("graph/semantic/last-attempt.json", 16000) as {
            inputHash: string;
            relative: string;
            sha256: string;
        } | null;
        if (!pointer)
            return { status: "not-built", basis: null, nodes: [], edges: [], coverage: null, unresolved: [] };
        if (Object.keys(pointer).sort().join(",") !== "inputHash,relative,sha256" || !/^[a-f0-9]{64}\/[a-f0-9-]{36}\/graph\.json$/.test(pointer.relative) || !/^[a-f0-9]{64}$/.test(pointer.sha256))
            throw new QueryError(409, "graph-pointer-invalid");
        if (pointer.inputHash !== semanticInputFingerprint(index, cfg))
            return { status: "stale", basis: null, nodes: [], edges: [], coverage: null, unresolved: [] };
        const bytes = snapshot.read(`graph/semantic/${pointer.relative}`, 128000000);
        if (!bytes || hash(bytes) !== pointer.sha256)
            throw new QueryError(409, "graph-payload-invalid");
        let graph;
        try {
            graph = parseStoredSemanticGraph(JSON.parse(bytes.toString("utf8")), index, cfg, pointer.inputHash, old);
            for (const provider of SEMANTIC_PROVIDERS) {
                const tool = graph.providers.find(tool => tool.providerId === provider.provider.id);
                if (tool) {
                    if (provider.helperHash(config) !== tool.helperHash)
                        throw new Error("tool-changed");
                    snapshot.bind(`semantic:${provider.provider.id}`, tool.helperHash, () => provider.helperHash(config));
                }
            }
        }
        catch {
            throw new QueryError(409, "semantic-graph-invalid-or-stale");
        }
        basis = graph.basisHash;
        coverage = { status: graph.status, files: graph.files, limitations: graph.limitations };
        unresolved = graph.unresolved;
        nodes = graph.nodes.map(node => ({ id: node.id, language: languageOf(node.source.fileId), name: node.name, kind: node.kind, fileId: node.source.fileId, contentHash: node.source.contentHash, startLine: node.source.startLine, endLine: node.source.endLine }));
        edges = graph.edges.map(edge => ({ id: edge.id, from: edge.from, to: edge.to, kind: edge.kind, resolution: edge.resolution,
            assumptions: [...edge.assumptions], target: { fileId: edge.targetAnchor.fileId, contentHash: edge.targetAnchor.contentHash, startLine: edge.targetAnchor.startLine, endLine: edge.targetAnchor.endLine },
            source: { fileId: edge.origin.fileId, contentHash: edge.origin.contentHash, startLine: edge.origin.startLine, endLine: edge.origin.endLine } }));
    }
    return { status: "current", basis, nodes, edges, coverage, unresolved };
}
/** 契约 v1/v2 历史负载只读组装；不调用含重建的应用服务。 */
export function queryContractGraph(snapshot: QuerySnapshot) {
    const cfg = snapshot.cfg, index = snapshot.requireIndex();
    if (!cfg.contracts?.enabled)
        return { status: "disabled", graph: null };
    const input = contractInput(index, cfg), pointer = snapshot.json("contracts/last-attempt.json", 16000) as {
        basisHash: string;
        relative: string;
        sha256: string;
    } | null;
    snapshot.bind("contract-basis", input.basisHash, () => contractInput(index, cfg).basisHash);
    if (!pointer)
        return { status: "not-built", graph: null };
    if (Object.keys(pointer).sort().join(",") !== "basisHash,relative,sha256" || !/^contracts\/[a-f0-9]{64}\/[a-f0-9-]{36}\/manifest\.json$/.test(pointer.relative) || !/^[a-f0-9]{64}$/.test(pointer.sha256))
        throw new QueryError(409, "contract-pointer-invalid");
    if (pointer.basisHash !== input.basisHash)
        return { status: "stale", graph: null };
    const bytes = snapshot.read(pointer.relative, 16000);
    if (!bytes || hash(bytes) !== pointer.sha256)
        throw new QueryError(409, "contract-manifest-changed");
    const manifest = parseContractManifest(JSON.parse(bytes.toString("utf8"))), directory = pointer.relative.slice(0, -"/manifest.json".length);
    const names = snapshot.list(directory, 9);
    if (names.includes("failure.json") || names.length !== manifest.files.length + 2)
        throw new QueryError(409, "contract-attempt-incomplete");
    const start = snapshot.json(`${directory}/start.json`, 16000) as Record<string, unknown> | null;
    if (!start || start.kind !== "contract-attempt" || start.projectId !== manifest.projectId || start.basisHash !== input.basisHash)
        throw new QueryError(409, "contract-attempt-invalid");
    const values: Record<string, unknown> = {};
    for (const file of manifest.files) {
        const body = snapshot.read(`${directory}/${file.path}`, file.bytes);
        if (!body || hash(body) !== file.sha256)
            throw new QueryError(409, "contract-payload-changed");
        values[file.path] = JSON.parse(body.toString("utf8"));
    }
    const context = values["context.json"] as Pick<ContractGraph, "services" | "limitations">;
    const raw = { version: manifest.version, kind: "contract-graph", projectId: manifest.projectId, basisHash: manifest.basisHash, status: manifest.status,
        operations: values["operations.json"], schemas: values["schemas.json"], relations: values["relations.json"], coverage: values["coverage.json"], ...context, ...(manifest.version >= 2 ? { http: values["http.json"] } : {}), ...(manifest.version === 3 ? { messages: values["messages.json"] } : {}) };
    try {
        return { status: "current", graph: parseStoredContractGraph(raw, input, index) };
    }
    catch {
        throw new QueryError(409, "contract-graph-invalid");
    }
}
