/** 用真实固定OpenAPI/Proto解析器生成前后图；不手写“兼容”图或调用任何业务端点。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { ContractCollector } from "./contract-core";
import { parseOpenApiContracts } from "./contract-providers/openapi";
import { parseProtoContracts } from "./contract-providers/proto";
import { parseContractConfig } from "./contract-config";
import { compareContractSnapshots, CONTRACT_DIFF_DEFAULTS } from "./contract-diff-core";
import { hash } from "./paths";
import { semanticRangeText } from "./semantic-source";
import type { SourceFile } from "./types";
import type { ContractComparisonSide } from "./contract-diff-types";

function side(text: string, format: "openapi" | "proto" = "openapi") {
    const file: SourceFile = { id: `root/service.${format === "openapi" ? "json" : "proto"}`, repo: "root", path: `service.${format === "openapi" ? "json" : "proto"}`, text, hash: hash(text), bytes: Buffer.byteLength(text), language: format, kind: "config", truncated: false, symbols: [], imports: [] };
    const config = parseContractConfig({ enabled: true, services: [{ id: "inventory", roots: ["root"], adapters: [] }], specs: [{ fileId: file.id, serviceId: "inventory", format }] })!;
    const c = new ContractCollector({ projectId: "synthetic-diff", basisHash: hash(text), config, files: [{ spec: config.specs[0]!, source: file }], coverage: [{ fileId: file.id, serviceId: "inventory", format, contentHash: file.hash, status: "parsed", reasons: [] }], services: [{ id: "inventory", indexedFiles: 1, ambiguousFiles: 0, missingRoots: [], unsupportedAdapters: [] }] });
    (format === "openapi" ? parseOpenApiContracts : parseProtoContracts)(c);
    const value: ContractComparisonSide = { snapshotHash: hash("snapshot:" + text), projectId: "synthetic-diff", protocolHash: hash("fixed-protocol"), scopeHash: hash(JSON.stringify(config)), toolHash: hash("fixed-tool"), dialects: { [file.id]: format === "proto" ? "proto3" : (JSON.parse(text) as { openapi: string }).openapi }, graph: c.finish() };
    return { value, file };
}
function api(schema: unknown, direction: "request" | "response", version = "3.1.0", components?: unknown) {
    const op = direction === "request" ? { requestBody: { required: true, content: { "application/json": { schema } } }, responses: { "204": { description: "ok" } } } : { responses: { "200": { description: "ok", content: { "application/json": { schema } } } } };
    return JSON.stringify({ openapi: version, info: { title: "合成契约🙂", version: "1" }, paths: { "/items": { post: op } }, ...components ? { components } : {} }, null, 2);
}
function diff(a: unknown, b: unknown, direction: "request" | "response") { return compareContractSnapshots(side(api(a, direction)).value, side(api(b, direction)).value); }
const outcome = (report: ReturnType<typeof compareContractSnapshots>, rule: string) => report.findings.find(f => f.ruleId === rule)?.result;

test("请求与响应的类型/enum方向相反，integer是number子集", () => {
    assert.equal(outcome(diff({ type: "number" }, { type: "integer" }, "request"), "type-allowed-set"), "potentially-breaking");
    assert.equal(outcome(diff({ type: "number" }, { type: "integer" }, "response"), "type-allowed-set"), "compatible");
    assert.equal(outcome(diff({ type: "integer" }, { type: "number" }, "response"), "type-allowed-set"), "potentially-breaking");
    assert.equal(outcome(diff({ type: "string", enum: ["a", "b"] }, { type: "string", enum: ["a"] }, "request"), "enum-allowed-set"), "potentially-breaking");
    assert.equal(outcome(diff({ type: "string", enum: ["a"] }, { type: "string", enum: ["a", "b"] }, "response"), "enum-allowed-set"), "potentially-breaking");
    assert.equal(outcome(diff({ type: "string", enum: ["a"] }, { type: "string" }, "request"), "enum-allowed-set"), "compatible");
});
test("required与额外字段按方向逐规则报告，字段删除不伪造具体消费者", () => {
    const a = { type: "object", properties: { id: { type: "string" }, name: { type: "string" } }, required: ["id"] };
    const b = { ...a, required: ["id", "name"] };
    assert.equal(outcome(diff(a, b, "request"), "object-required-set"), "potentially-breaking");
    assert.equal(outcome(diff(a, b, "response"), "object-required-set"), "compatible");
    assert.equal(outcome(diff(b, a, "response"), "object-required-set"), "potentially-breaking");
    const removed = diff(a, { ...a, properties: { id: { type: "string" } } }, "response");
    assert.equal(outcome(removed, "schema-child-removed"), "potentially-breaking"); assert.ok(removed.findings.every(f => !Object.hasOwn(f, "consumer")));
    assert.equal(outcome(diff(a, { ...a, additionalProperties: false }, "request"), "additional-properties"), "potentially-breaking");
});
test("nullable3.0/3.1、数组items和纯ref递归到真实原文锚点", () => {
    const a = side(api({ type: "string", nullable: true }, "request", "3.0.3")), b = side(api({ type: "string", nullable: false }, "request", "3.0.3"));
    const report = compareContractSnapshots(a.value, b.value); assert.equal(outcome(report, "type-allowed-set"), "potentially-breaking");
    for (const f of report.findings) { assert.equal(f.before!.contentHash, a.file.hash); assert.ok(semanticRangeText(a.file, f.before!).includes('"type"')); assert.equal(f.after!.contentHash, b.file.hash); }
    assert.equal(outcome(diff({ type: ["string", "null"] }, { type: "string" }, "request"), "type-allowed-set"), "potentially-breaking");
    const arr = diff({ type: "array", items: { type: "number" } }, { type: "array", items: { type: "integer" } }, "request"); assert.ok(arr.findings.some(f => f.path.endsWith("/items") && f.result === "potentially-breaking"));
    const ref = (type: string) => side(api({ $ref: "#/components/schemas/Item" }, "request", "3.1.0", { schemas: { Item: { type } } })).value;
    assert.equal(outcome(compareContractSnapshots(ref("number"), ref("integer")), "type-allowed-set"), "potentially-breaking");
});
test("循环/复杂schema保持未知或不可比，不把减少连边当兼容", () => {
    const cyclic = side(api({ $ref: "#/components/schemas/Item" }, "response", "3.1.0", { schemas: { Item: { type: "object", properties: { next: { $ref: "#/components/schemas/Item" } } } } })).value;
    assert.equal(outcome(compareContractSnapshots(cyclic, cyclic), "schema-cycle"), "unknown");
    const complex = side(api({ oneOf: [{ type: "string" }, { type: "integer" }] }, "request")).value;
    const report = compareContractSnapshots(complex, complex); assert.equal(report.operations[0]!.status, "compared"); assert.ok(report.findings.some(f => f.result === "unknown")); assert.equal(report.status, "partial");
});
test("项目/范围/规则/工具不一致直接不可比；版本和重复操作分别阻断", () => {
    const a = side(api({ type: "string" }, "request")).value;
    for (const key of ["projectId", "scopeHash", "protocolHash", "toolHash"] as const) { const report = compareContractSnapshots(a, { ...a, [key]: "different" }); assert.equal(report.status, "incomparable"); assert.ok(report.reasons.includes(key + "-mismatch")); assert.equal(report.findings.length, 0); }
    assert.equal(compareContractSnapshots(a, side(api({ type: "string" }, "request", "3.0.3")).value).operations[0]!.status, "incomparable");
    const duplicate = structuredClone(a); duplicate.graph.operations.push(structuredClone(duplicate.graph.operations[0]!)); assert.equal(compareContractSnapshots(a, duplicate).operations[0]!.status, "incomparable");
});
test("API发布版本升级仍比较结构，不能把它当OpenAPI方言变化隐藏破坏", () => {
    const a = side(api({ type: "number" }, "request")).value;
    const text = JSON.parse(api({ type: "integer" }, "request")); text.info.version = "2";
    const report = compareContractSnapshots(a, side(JSON.stringify(text)).value);
    assert.equal(report.operations[0]!.status, "compared"); assert.equal(outcome(report, "api-version-label-changed"), "unknown");
    assert.equal(outcome(report, "type-allowed-set"), "potentially-breaking");
});
test("只有完整相对覆盖可判操作删除，格式化位置变化不构成结构变化", () => {
    const text = api({ type: "string" }, "request"), a = side(text).value;
    const reformatted = side(JSON.stringify(JSON.parse(text))).value; assert.equal(compareContractSnapshots(a, reformatted).operations[0]!.status, "unchanged");
    const deleted = side(JSON.stringify({ openapi: "3.1.0", info: { title: "synthetic", version: "1" }, paths: {} })).value;
    assert.equal(compareContractSnapshots(a, deleted).operations[0]!.status, "removed");
    const partial = structuredClone(deleted); partial.graph.coverage[0]!.status = "budget-excluded"; partial.graph.coverage[0]!.reasons = ["budget"]; partial.graph.status = "partial";
    const report = compareContractSnapshots(a, partial); assert.equal(report.operations[0]!.status, "incomparable"); assert.equal(report.findings.length, 0);
});
function proto(fields: string, output = "string answer = 1;", stream = false) { return `syntax = "proto3"; package sample; message Input { ${fields} } message Output { ${output} } service Inventory { rpc Get (Input) returns (${stream ? "stream " : ""}Output); }`; }
test("新增和删除也核对方言及对侧服务覆盖，不把解析规则变化当接口增删", () => {
    const present = side(api({ type: "string" }, "request", "3.0.3")).value;
    const empty = (version: string) => side(JSON.stringify({ openapi: version, info: { title: "synthetic", version: "1" }, paths: {} })).value;
    for (const [before, after] of [[present, empty("3.1.0")], [empty("3.1.0"), present]]) {
        const result = compareContractSnapshots(before!, after!);
        assert.equal(result.operations[0]!.status, "incomparable");
        assert.ok(result.operations[0]!.reasons.includes("schema-dialect-or-provider-changed"));
        assert.equal(result.findings.length, 0);
    }
    const deleted = empty("3.0.3");
    assert.equal(compareContractSnapshots(present, deleted).operations[0]!.status, "removed");
    assert.equal(compareContractSnapshots(deleted, present).operations[0]!.status, "added");
    for (const gap of ["missing-root", "ambiguous-files"] as const) {
        const partial = structuredClone(deleted);
        if (gap === "missing-root") partial.graph.services[0]!.missingRoots = ["root/not-indexed"];
        else partial.graph.services[0]!.ambiguousFiles = 1;
        for (const [before, after] of [[present, partial], [partial, present]]) {
            const result = compareContractSnapshots(before!, after!);
            assert.equal(result.operations[0]!.status, "incomparable");
            assert.ok(result.operations[0]!.reasons.includes("opposite-coverage-incomplete"));
            assert.equal(result.findings.length, 0);
        }
    }
});
test("Proto tag/type/容器/stream变化分别报告，名称reserved不能伪装编号保护", () => {
    const a = side(proto("string id = 1;"), "proto").value;
    for (const fields of ["int32 id = 1;", "repeated string id = 1;", "string reused = 1;"]) assert.ok(compareContractSnapshots(a, side(proto(fields), "proto").value).findings.some(f => f.result === "potentially-breaking"));
    assert.equal(outcome(compareContractSnapshots(a, side(proto('reserved "id";'), "proto").value), "proto-removed-tag-reserved"), "unknown");
    assert.equal(outcome(compareContractSnapshots(a, side(proto("reserved 1;"), "proto").value), "proto-removed-tag-reserved"), "compatible");
    assert.equal(outcome(compareContractSnapshots(a, side(proto("string id = 1;", "string answer = 1;", true), "proto").value), "rpc-signature-changed"), "potentially-breaking");
});
test("Proto嵌套消息与枚举沿真实field-type关系递归，响应扩枚举有风险", () => {
    const doc = (extra: string) => `syntax = "proto3"; package sample; enum State { UNKNOWN = 0; OK = 1; ${extra} } message Input {} message Child { State status = 1; } message Output { Child value = 1; } service Api { rpc Get (Input) returns (Output); }`;
    const report = compareContractSnapshots(side(doc(""), "proto").value, side(doc("NEW = 2;"), "proto").value); assert.equal(outcome(report, "proto-enum-numbers"), "potentially-breaking");
});
test("比较深度/次数/findings有界且遗漏可见，取消不被吞掉，输入图不改写", () => {
    const a = side(api({ type: "object", properties: { a: { type: "number" }, b: { type: "number" } } }, "request")).value, b = side(api({ type: "object", required: ["a"], properties: { a: { type: "integer" }, b: { type: "integer" } } }, "request")).value;
    const before = JSON.stringify([a, b]); const result = compareContractSnapshots(a, b, { ...CONTRACT_DIFF_DEFAULTS, maxFindings: 1 }); assert.equal(result.findings.length, 1); assert.ok(result.coverage.omittedFindings > 0); assert.equal(result.status, "partial"); assert.equal(JSON.stringify([a, b]), before);
    const depth = compareContractSnapshots(a, b, { ...CONTRACT_DIFF_DEFAULTS, maxComparisons: 1 }); assert.ok(depth.findings.some(f => f.ruleId === "schema-comparison-budget")); assert.equal(depth.coverage.comparisons, 1);
    const c = new AbortController(); c.abort(); assert.throws(() => compareContractSnapshots(a, b, CONTRACT_DIFF_DEFAULTS, c.signal)); assert.throws(() => compareContractSnapshots(a, b, { ...CONTRACT_DIFF_DEFAULTS, maxDepth: 100 }));
});
test("结构化additionalProperties不能当作无限制，操作预算逐项保留未比较身份", () => {
    const constrained = diff({ type: "object", additionalProperties: { type: "integer" } }, { type: "object", additionalProperties: false }, "response");
    assert.ok(!constrained.findings.some(f => f.ruleId === "additional-properties" && f.result === "compatible")); assert.ok(constrained.findings.some(f => f.result === "unknown" || f.result === "potentially-breaking"));
    const doc = JSON.parse(api({ type: "string" }, "request")); doc.paths["/second"] = structuredClone(doc.paths["/items"]);
    const a = side(JSON.stringify(doc)).value, report = compareContractSnapshots(a, a, { ...CONTRACT_DIFF_DEFAULTS, maxOperations: 1 });
    assert.equal(report.coverage.omittedOperations, 1); assert.equal(report.operations.length, 2); assert.equal(report.operations[1]!.status, "budget-excluded"); assert.equal(report.status, "partial");
});
test("共享schema对子缓存仍为每个调用位置生成正确锚点和路径，不缓存循环结论", () => {
    const doc = (type: string) => side(api({ type: "object", properties: { first: { $ref: "#/components/schemas/Item" }, second: { $ref: "#/components/schemas/Item" } } }, "request", "3.1.0", { schemas: { Item: { type: "object", properties: { value: { type } } } } })).value;
    const report = compareContractSnapshots(doc("number"), doc("integer"));
    const changed = report.findings.filter(f => f.ruleId === "type-allowed-set"); assert.equal(changed.length, 2);
    assert.ok(changed[0]!.path.includes("/properties/first/properties/value")); assert.ok(changed[1]!.path.includes("/properties/second/properties/value"));
    assert.equal(changed[0]!.before!.pointer, changed[1]!.before!.pointer); assert.notEqual(changed[0]!.id, changed[1]!.id);
    assert.equal(report.coverage.comparisons, 7); // 第2次引用复用Item规则，不再展开其子字段。
});
test("schema缓存不能让深层分支继承浅层的剩余深度预算", () => {
    const doc = (type: string) => side(api({ type: "object", properties: { first: { $ref: "#/components/schemas/Item" }, nested: { type: "object", properties: { second: { $ref: "#/components/schemas/Item" } } } } }, "request", "3.1.0", { schemas: { Item: { type: "object", properties: { value: { type } } } } })).value;
    const report = compareContractSnapshots(doc("number"), doc("integer"), { ...CONTRACT_DIFF_DEFAULTS, maxDepth: 3 });
    assert.ok(report.findings.some(f => f.path.includes("/first/") && f.ruleId === "type-allowed-set"));
    assert.ok(report.findings.some(f => f.path.includes("/nested/") && f.ruleId === "schema-comparison-budget"));
    assert.ok(!report.findings.some(f => f.path.includes("/nested/") && f.ruleId === "type-allowed-set"));
});
