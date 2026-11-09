/** 纯图算法用明确合成边测试集合行为；不把它当语言解析器真实工程验收。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { selectGraphView, type GraphSelection } from "./query-graph-selection";
const nodes = [
    { id: "a", fileId: "root/src/a.ts", language: "typescript" }, { id: "b", fileId: "root/src/b.ts", language: "typescript" },
    { id: "c", fileId: "root/src/c.py", language: "python" }, { id: "d", fileId: "other/d.ts", language: "typescript" },
];
const edges = [
    { from: "a", to: "b", resolution: "static-binding" }, { from: "b", to: "a", resolution: "static-binding" },
    { from: "b", to: "c", resolution: "possible-dispatch" }, { from: "d", to: "a", resolution: "syntax-reference" },
    { from: "a", to: "a", resolution: "static-binding" },
];
const defaults: GraphSelection = { resolution: "static-binding", direction: "both", depth: 1 };
test("语言和范围先收窄双端，等级和探索遗漏分别可解释，输入保持", () => {
    const before = JSON.stringify([nodes, edges]), result = selectGraphView(nodes, edges, { ...defaults, scope: "root/src", language: "typescript" });
    assert.deepEqual(result.nodes.map(row => row.id), ["a", "b"]); assert.equal(result.edges.length, 3);
    assert.deepEqual(result.omissions, { scopeOrLanguageNodes: 2, scopeOrLanguageEdges: 2, resolutionEdges: 0, explorationNodes: 0, explorationEdges: 0 });
    assert.equal(JSON.stringify([nodes, edges]), before);
    assert.throws(() => selectGraphView(nodes, edges, { ...defaults, scope: "root", seed: "d" }), /seed-not-found/);
    assert.throws(() => selectGraphView(nodes, edges, { ...defaults, language: "python", seed: "a" }), /seed-not-found/);
});
test("有向BFS、环与自边不无限扩张，0跳仅种子，可能分派保持原等级", () => {
    const outgoing = selectGraphView(nodes, edges, { ...defaults, seed: "a", direction: "outgoing", resolution: "all", depth: 3 });
    assert.deepEqual(outgoing.nodes.map(row => row.id), ["a", "b", "c"]);
    assert.equal(outgoing.edges.find(row => row.to === "c")!.resolution, "possible-dispatch");
    assert.deepEqual(selectGraphView(nodes, edges, { ...defaults, seed: "c", direction: "incoming", resolution: "all", depth: 3 }).nodes.map(row => row.id), ["a", "b", "c", "d"]);
    assert.deepEqual(selectGraphView(nodes, edges, { ...defaults, seed: "a", depth: 0 }).nodes.map(row => row.id), ["a"]);
    assert.equal(selectGraphView(nodes, edges, { ...defaults, seed: "c", depth: 3 }).nodes.length, 1);
    assert.equal(selectGraphView(nodes, edges, { ...defaults, resolution: "syntax-reference" }).edges.length, 1);
});
test("参数、重复节点与悬空边拒绝，空图和不存在语言不生成关系", () => {
    for (const depth of [-1, 4, 1.5, NaN]) assert.throws(() => selectGraphView(nodes, edges, { ...defaults, depth }));
    assert.throws(() => selectGraphView([...nodes, nodes[0]!], edges, defaults), /invalid-input/);
    assert.throws(() => selectGraphView(nodes, [...edges, { from: "a", to: "unknown", resolution: "static-binding" }], defaults), /invalid-input/);
    assert.equal(selectGraphView(nodes, edges, { ...defaults, language: "go" }).nodes.length, 0);
    assert.equal(selectGraphView([], [], defaults).edges.length, 0);
});
