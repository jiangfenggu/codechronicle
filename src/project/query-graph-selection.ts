/**
 * 已校验图的纯过滤与有界BFS，不读取文件、不运行解析或生成模型，也不授予语义可信等级。
 * 学习提示：Map负责按ID找节点，Set负责访问去重，frontier表示当前这一层，visited表示已发现全集。
 */
export interface SelectableGraphNode { id: string; fileId: string; language: string }
export interface SelectableGraphEdge { from: string; to: string; resolution: string }
export interface GraphSelection {
    scope?: string;
    language?: string;
    resolution: "static-binding" | "syntax-reference" | "possible-dispatch" | "all";
    direction: "incoming" | "outgoing" | "both";
    seed?: string;
    depth: number;
}
const within = (file: string, scope?: string) => !scope || file === scope || file.startsWith(scope + "/");

/** 泛型N/E保留调用者的完整来源字段；返回元素是原引用，但函数从不修改输入节点或边。 */
export function selectGraphView<N extends SelectableGraphNode, E extends SelectableGraphEdge>(allNodes: readonly N[], allEdges: readonly E[], filter: GraphSelection) {
    if (!Number.isSafeInteger(filter.depth) || filter.depth < 0 || filter.depth > 3 || !["incoming", "outgoing", "both"].includes(filter.direction) || !["static-binding", "syntax-reference", "possible-dispatch", "all"].includes(filter.resolution)) throw new Error("graph-selection-invalid");
    const ids = new Set(allNodes.map(node => node.id));
    if (ids.size !== allNodes.length || allEdges.some(edge => !ids.has(edge.from) || !ids.has(edge.to))) throw new Error("graph-selection-invalid-input");
    const eligible = allNodes.filter(node => within(node.fileId, filter.scope) && (!filter.language || node.language === filter.language));
    const allowed = new Set(eligible.map(node => node.id));
    const scopeEdges = allEdges.filter(edge => allowed.has(edge.from) && allowed.has(edge.to));
    const ranked = scopeEdges.filter(edge => filter.resolution === "all" || edge.resolution === filter.resolution);
    let nodes = eligible, edges = ranked;
    if (filter.seed) {
        if (!allowed.has(filter.seed)) throw new Error("graph-seed-not-found");
        // 邻接表只建立一次，避免每层反复扫描全量边。方向先明确，反向浏览不改写原边方向。
        const adjacency = new Map<string, Set<string>>();
        const add = (from: string, to: string) => { const row = adjacency.get(from) ?? new Set<string>(); row.add(to); adjacency.set(from, row); };
        for (const edge of ranked) {
            if (filter.direction !== "incoming") add(edge.from, edge.to);
            if (filter.direction !== "outgoing") add(edge.to, edge.from);
        }
        const visited = new Set([filter.seed]); let frontier = [filter.seed];
        for (let level = 0; level < filter.depth && frontier.length; level++) {
            const next: string[] = [];
            for (const from of frontier) for (const to of adjacency.get(from) ?? []) if (!visited.has(to)) { visited.add(to); next.push(to); }
            frontier = next;
        }
        nodes = eligible.filter(node => visited.has(node.id));
        edges = ranked.filter(edge => visited.has(edge.from) && visited.has(edge.to));
    }
    return { nodes, edges, omissions: { scopeOrLanguageNodes: allNodes.length - eligible.length,
        scopeOrLanguageEdges: allEdges.length - scopeEdges.length, resolutionEdges: scopeEdges.length - ranked.length,
        explorationNodes: eligible.length - nodes.length, explorationEdges: ranked.length - edges.length } };
}
