/** 浏览器只读 DTO。这里只描述数据，不引入 Node/fs 或原生执行器；unknown 必须在边界收窄。 */
export interface Envelope<T = Record<string, unknown>> {
    version: 1;
    snapshotId: string;
    generatedAt: string | null;
    freshness: "current" | "stale" | "not-built";
    coverage: {
        indexedFiles: number;
        sourceOmissions: number;
        total: number;
        returned: number;
        omitted: number;
    };
    nextCursor: string | null;
    data: T;
}
export interface Session {
    csrfToken: string;
    actor: "local-operator";
    expiresAt: number;
    absoluteExpiresAt: number;
}
/** 命令结果与原生提交分开表达；未知状态不提供可自动重试的授权。 */
export interface CommandView {
    version:1;requestId:string;commandHash:string|null;commandType:string|null;
    status:"accepted"|"running"|"completed"|"rejected"|"outcome-unknown";
    authority:"committed"|"not-committed"|"unverified";code:string;
    output:{kind:string;id:string;revision:number;recordHash:string;projection:"complete"|"pending"}|null;
      maintenance?:{type:"maintenance-review"|"maintenance-apply";kind:string;id:string;revision:number;planHash:string;approvalHash:string|null;recordHash:string;decision?:string;operationId?:string;operationHash?:string;outputRevisions?:string[];projection?:"complete"|"pending"|"unknown"}|null;
      journalStatus?:string;
}
export interface Source {
    fileId: string;
    contentHash: string;
    startLine?: number;
    endLine?: number;
}
export interface GraphNode extends Source {
    id: string;
    language: string;
    name: string;
    kind: string;
}
export interface GraphEdge {
    id: string;
    from: string;
    to: string;
    kind: string;
    resolution: string;
    source: Source;
    target: Source;
    assumptions: string[];
}
export interface GraphData {
    status: string;
    graphBasis: string | null;
    languages: { id: string; name: string }[];
    omissions: Record<string, number>;
    nodes: GraphNode[];
    edges: GraphEdge[];
    totalNodes: number;
    totalEdges: number;
    omittedNodes: number;
    omittedEdges: number;
    unresolved: unknown[];
    coverage: Record<string, unknown>;
}
export interface LayoutNode {
    id: string;
    x: number;
    y: number;
}
export interface Layout {
    nodes: LayoutNode[];
    width: number;
    height: number;
}
export type Page = "storage" | "overview" | "sources" | "graph" | "contracts" | "memories" | "maintenance" | "jobs" | "artifacts" | "cache" | "evolution" | "terms" | "semantic-memory" | "commit-triggers" | "workflow";
export interface SourceSelection extends Source {
    label?: string;
}
