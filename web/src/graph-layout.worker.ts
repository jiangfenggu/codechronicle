/** 图布局只处理服务器已裁剪的 ID/边，不读取文件或调用网络。确定性分层，环落入后层，最多 200 节点。 */
import type { Layout } from "./types";
self.onmessage = (event: MessageEvent<{
    ids: string[];
    edges: {
        from: string;
        to: string;
    }[];
}>) => {
    const { ids, edges } = event.data;
    if (!Array.isArray(ids) || ids.length > 200 || edges.length > 500)
        return;
    const allowed = new Set(ids), degrees = new Map(ids.map(id => [id, 0])), levels = new Map<string, number>();
    for (const edge of edges)
        if (allowed.has(edge.from) && allowed.has(edge.to) && edge.from !== edge.to)
            degrees.set(edge.to, (degrees.get(edge.to) ?? 0) + 1);
    let frontier = ids.filter(id => degrees.get(id) === 0), level = 0;
    while (frontier.length && level < 10) {
        const next: string[] = [];
        for (const id of frontier) {
            if (levels.has(id))
                continue;
            levels.set(id, level);
            for (const edge of edges)
                if (edge.from === id && allowed.has(edge.to)) {
                    degrees.set(edge.to, (degrees.get(edge.to) ?? 0) - 1);
                    if (degrees.get(edge.to) === 0)
                        next.push(edge.to);
                }
        }
        frontier = next;
        level++;
    }
    for (const id of ids)
        if (!levels.has(id))
            levels.set(id, level);
    const columns = new Map<number, number>(), nodes = ids.map(id => { const column = levels.get(id)!, row = columns.get(column) ?? 0; columns.set(column, row + 1); return { id, x: 24 + column * 230, y: 24 + row * 86 }; });
    const result: Layout = { nodes, width: Math.max(720, (Math.max(0, ...levels.values()) + 1) * 230 + 30), height: Math.max(420, Math.max(0, ...columns.values()) * 86 + 30) };
    self.postMessage(result);
};
