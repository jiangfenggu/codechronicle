/** CONTRACT-1 合成材料验收：严格来源、声明等级、范围、预算、失败留存和只读查询，不调用真实服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { hash } from "./paths";
import { buildContracts, inspectContracts } from "./contract-service";
import { parseContractConfig } from "./contract-config";
import { parseContractJson } from "./contract-json-source";
import { parseStoredContractGraph } from "./contract-validation";
import { contractInput } from "./contract-input";
import { parseContractInput } from "./contract-worker";
import { semanticRangeText } from "./semantic-source";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { runExpect } from "../exec";
import { projectMain } from "./cli";
import { withCancellation } from "../cancellation";
import type { ProjectConfig, ProjectIndex } from "./types";
const openapi = () => ({ openapi: "3.1.0", info: { title: "synthetic inventory", version: "1" }, paths: { "/items/{id}": { get: { operationId: "getItem", responses: { "200": { description: "ok", content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } } } } }, components: { schemas: { Item: { type: "object", required: ["id"], properties: { id: { type: "string" }, parent: { $ref: "#/components/schemas/Item" } } } } } });
const proto = 'syntax = "proto3"; package sample; message Input { string id = 1; } message Output { string name = 1; reserved 2, "old"; } service Inventory { rpc Get (Input) returns (Output); rpc Watch (stream Input) returns (stream Output); }';
interface Fixture {
  base: string;
  cfg: ProjectConfig;
  index: ProjectIndex;
}
async function fixture(action: (f: Fixture) => Promise<void>, texts: Record<string, string> = { "inventory/openapi.json": JSON.stringify(openapi(), null, 2), "inventory/service.proto": proto }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "contract-test-"));
  try {
    const root = path.join(base, "source"), output = path.join(base, "out");
    fs.mkdirSync(root);
    for (const [name, text] of Object.entries(texts)) {
      const full = path.join(root, name);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, text);
    }
    const cfg = parseProjectConfig({ root, output, contracts: { enabled: true, services: [{ id: "inventory", roots: ["root/inventory"], adapters: [] }], specs: Object.keys(texts).filter(name => /\.json$|\.proto$/.test(name)).map(name => ({ fileId: `root/${name}`, serviceId: "inventory", format: name.endsWith(".proto") ? "proto" : "openapi" })) } });
    const index = await buildProjectIndex(cfg);
    await action({ base, cfg, index });
  }
  finally {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith("contract-test-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}
function snapshot(root: string) { return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => { const full = path.join(entry.parentPath, entry.name); return [path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs]; }).sort(); }
test("严格 JSON 保留 Unicode/CRLF 与 JSON Pointer，拒绝重复解码键、注释、尾逗号及预算", () => {
  const text = '{\r\n  "中文🙂/~": {"type":"string"}, "__proto__": 1\r\n}';
  const parsed = parseContractJson(text, 100, 10), node = parsed.byPointer.get("/中文🙂~1~0")!;
  assert.equal(text.slice(node.start, node.end), '{"type":"string"}');
  assert.equal(parsed.root.properties!.get("__proto__")!.value.scalar, 1);
  for (const invalid of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{/*x*/"a":1}', '{"a":1,}', '[1,]', '{a:1}', '01', '1e999', '"\\ud800"', '\ufeff{}', '{}[]'])
    assert.throws(() => parseContractJson(invalid, 100, 10), invalid);
  assert.throws(() => parseContractJson('[[[0]]]', 20, 1), /budget/);
  assert.throws(() => parseContractJson('[1,2]', 2, 10), /budget/);
});
test("契约配置默认关闭，未知字段/路径/身份/adapter 和无界预算在执行前拒绝", () => {
  assert.equal(parseContractConfig(undefined), undefined);
  assert.equal(parseContractConfig({})!.enabled, false);
  for (const raw of [{ enabled: "true" }, { url: "https://bad.invalid" }, { maxFiles: 0 }, { maxSchemaDepth: 1000 }, { services: [{ id: "a", roots: ["../bad"] }] },
    { services: [{ id: "a", roots: ["root"], adapters: ["arbitrary"] }] }, { specs: [{ fileId: "root/a.json", serviceId: "missing", format: "openapi" }] }])
    assert.throws(() => parseContractConfig(raw));
});
test("OpenAPI 和 Proto 产生原文可定位的声明，循环引用有界，冷热构建与 inspect 保持只读", async () => fixture(async (f) => {
  const source = snapshot(f.cfg.root), authority = snapshot(f.cfg.output);
  const first = await buildContracts(f.cfg);
  assert.equal(first.graph.status, "complete");
  assert.equal(first.graph.operations.length, 3);
  assert.ok(first.graph.operations.every(op => op.grade === "declared" && op.direction === "specification"));
  assert.equal(first.graph.operations.find(op => op.signature.method === "Watch")!.signature.responseStream, true);
  assert.ok(first.graph.relations.some(edge => edge.kind === "schema-reference"));
  assert.equal(first.graph.relations.filter(edge => edge.kind === "rpc-request").length, 2);
  for (const node of [...first.graph.operations, ...first.graph.schemas]) {
    const file = f.index.files.find(file => file.id === node.source.fileId)!;
    assert.equal(semanticRangeText(file, node.source), file.text.slice(node.source.start, node.source.end));
  }
  const after = snapshot(f.cfg.output);
  assert.equal((await buildContracts(f.cfg)).reused, true);
  assert.deepEqual(snapshot(f.cfg.output), after);
  assert.equal((await inspectContracts(f.cfg)).status, "current");
  assert.deepEqual(snapshot(f.cfg.output), after);
  assert.deepEqual(snapshot(f.cfg.root), source);
  for (const row of authority)
    assert.ok(after.some(value => JSON.stringify(value) === JSON.stringify(row)));
  const report = inspectProjectStorage(f.cfg);
  assert.equal(report.status, "complete", JSON.stringify(report.blockers));
  assert.ok(report.files.filter(file => file.path.startsWith("contracts/") && file.kind === "file").every(file => file.protected));
}));
test("OpenAPI 3.0/3.1 unsupported schema 保留 partial，不把复杂组合当已验证兼容", async () => fixture(async (f) => {
  const graph = parseContractInput(contractInput(f.index, f.cfg));
  assert.equal(graph.status, "partial");
  assert.ok(graph.coverage[0]!.reasons.some(reason => reason.includes("oneOf")));
}, { "inventory/openapi.json": JSON.stringify({ ...openapi(), openapi: "3.0.3", components: { schemas: { Value: { type: ["string", "null"], oneOf: [{ type: "string" }], nullable: true } } } }) }));
test("跨文件 schema ref 仅允许已声明同服务输入，远程/越界/未选中目标不会读取或发请求", async () => fixture(async (f) => {
  f.cfg.contracts!.specs.find(spec => spec.fileId.endsWith("schema.json"))!.role = "definition";
  const result = await buildContracts(f.cfg);
  assert.ok(result.graph.relations.some(edge => edge.target.fileId.endsWith("schema.json")));
  assert.ok(result.graph.coverage.some(row => row.reasons.includes("remote-or-unsafe-ref")));
  assert.equal(result.graph.status, "partial");
}, { "inventory/openapi.json": JSON.stringify({ openapi: "3.1.0", info: { title: "test", version: "1" }, paths: { "/a": { get: { responses: { "200": { content: { "application/json": { schema: { $ref: "schema.json#/$defs/X" } } } } } } } }, components: { schemas: { Remote: { $ref: "https://example.invalid/private" }, Escape: { $ref: "../../outside.json#/X" } } } }), "inventory/schema.json": JSON.stringify({ $defs: { X: { type: "string" } } }) }));
test("Proto import、嵌套类型、字段 tag 与类型引用保留；缺少 import 不能同名误连", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.status, "complete");
  assert.equal(graph.operations.length, 1);
  assert.equal(graph.relations.filter(edge => edge.kind === "rpc-request").length, 1);
  assert.ok(graph.schemas.some(schema => schema.name === "sample.Outer.Inner.name" && schema.attributes.tag === 1));
}, { "inventory/types.proto": 'syntax="proto3";package sample;message Outer{message Inner{string name=1;} Inner value=1;} message Reply{int32 ok=1;}',
  "inventory/api.proto": 'syntax="proto3";package sample;import "types.proto";service API{rpc Call(Outer.Inner)returns(Reply);}' }));
test("未导入的同名 Proto 类型保持 unresolved，缺失与远程 import 保留覆盖缺口", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.status, "partial");
  assert.equal(graph.relations.filter(edge => edge.kind.startsWith("rpc-")).length, 0);
  assert.ok(graph.coverage.find(row => row.fileId.endsWith("api.proto"))!.reasons.includes("proto-type-unresolved"));
}, { "inventory/types.proto": 'syntax="proto3";package sample;message Value{string name=1;}',
  "inventory/api.proto": 'syntax="proto3";package sample;import "https://bad.invalid/a.proto";service API{rpc Call(Value)returns(Value);}' }));
test("服务重叠、规格范围外、截断、缺失、预算遗漏分别报告，不将材料送入解析器", async () => fixture(async (f) => {
  f.cfg.contracts!.services.push({ id: "overlap", roots: ["root/inventory"], adapters: [] });
  assert.ok(contractInput(f.index, f.cfg).coverage.every(row => row.status === "service-ambiguous"));
  f.cfg.contracts!.services.pop();
  f.cfg.contracts!.specs.push({ fileId: "root/missing.json", serviceId: "inventory", format: "openapi", role: "api" });
  f.cfg.contracts!.maxFiles = 1;
  const selected = contractInput(f.index, f.cfg);
  assert.equal(selected.files.length, 1);
  assert.ok(selected.coverage.some(row => row.status === "budget-excluded"));
  assert.ok(selected.coverage.some(row => row.status === "missing"));
  const graph = await buildContracts(f.cfg);
  assert.equal(graph.graph.status, "partial");
}));
test("同方法同路径规范化后的重复身份保留歧义，多方法仍是不同操作", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.operations.length, 3);
  assert.equal(graph.operations.filter(op => op.gaps.includes("duplicate-operation-identity")).length, 2);
}, { "inventory/a.json": JSON.stringify({ openapi: "3.1.0", info: { title: "test", version: "1" }, paths: { "/x/{id}": { get: { responses: { "200": { description: "ok" } } }, post: { responses: { "201": { description: "ok" } } } }, "/x/{name}": { get: { responses: { "200": { description: "ok" } } } } } }) }));
test("来源或配置在运行中改变阻止发布，失败目录保留，预取消不启动解析", async () => fixture(async (f) => {
  await assert.rejects(() => buildContracts(f.cfg, { beforePublish: () => fs.appendFileSync(path.join(f.cfg.root, "inventory/openapi.json"), " ") }), /变化/);
  assert.equal(fs.existsSync(path.join(f.cfg.output, "contracts/last-attempt.json")), false);
  const files = fs.readdirSync(path.join(f.cfg.output, "contracts"), { recursive: true });
  assert.ok(files.some(name => String(name).endsWith("failure.json")));
  const controller = new AbortController();
  controller.abort();
  const before = snapshot(f.cfg.output);
  await assert.rejects(() => withCancellation(controller.signal, () => buildContracts(f.cfg)));
  assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("读取过期或损坏缓存不启动构建；伪造跨服务关系、来源和等级被统一校验拒绝", async () => fixture(async (f) => {
  const built = await buildContracts(f.cfg), input = contractInput(f.index, f.cfg);
  for (const change of [(g: typeof built.graph) => { g.operations[0]!.grade = "static-linked" as "declared"; }, (g: typeof built.graph) => { g.operations[0]!.source.endLine = 999; },
    (g: typeof built.graph) => { g.coverage.pop(); }]) {
    const bad = structuredClone(built.graph);
    change(bad);
    assert.throws(() => parseStoredContractGraph(bad, input));
  }
  fs.appendFileSync(path.join(f.cfg.root, "inventory/openapi.json"), " ");
  const before = snapshot(f.cfg.output);
  assert.equal((await inspectContracts(f.cfg)).status, "stale");
  assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("契约产物和归属可随完整备份保存，普通命令不会修改源码或原身份", async () => fixture(async (f) => {
  await buildContracts(f.cfg);
  const config = path.join(f.base, "project.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const p = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "backup-plan") });
  const b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") });
  assert.equal(inspectProjectBackup(b.directory).status, "complete");
}));
test("契约 CLI 无模型可运行，只读 scope 与参数反例在建库前检查", async () => fixture(async (f) => {
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  for (const args of [["contract-build", "--config", config, "--apply"], ["contract-inspect", "--config", config, "--config", config], ["contract-build"],
    ["contract-inspect", "--config", config, "--scope", "unknown"]])
    await assert.rejects(() => projectMain(args));
  assert.equal(await projectMain(["contract-build", "--config", config]), 0);
  const before = snapshot(f.cfg.output);
  assert.equal(await projectMain(["contract-inspect", "--config", config, "--scope", "inventory"]), 0);
  assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("节点/关系/ref/操作预算截断均保留 coverage，复杂或 malformed 输入不会变成完整声明", async () => fixture(async (f) => {
  for (const patch of [{ maxOperations: 1 }, { maxReferences: 1 }, { maxRelations: 1 }, { maxNodes: 1 }]) {
    const cfg = { ...f.cfg, contracts: { ...f.cfg.contracts!, ...patch } }, graph = parseContractInput(contractInput(f.index, cfg));
    assert.equal(graph.status, "partial");
    assert.ok(graph.coverage.some(row => row.reasons.some(reason => reason.includes("budget"))));
    parseStoredContractGraph(graph, contractInput(f.index, cfg));
  }
}));
test("JSON duplicate、Proto 错误语法和 unsupported proto2 保留 parse-error，不产生伪造操作", async () => fixture(async (f) => {
  const result = await buildContracts(f.cfg);
  assert.equal(result.graph.status, "partial");
  assert.equal(result.graph.operations.length, 0);
  assert.ok(result.graph.coverage.every(row => row.status === "parse-error"));
}, { "inventory/bad.json": '{"openapi":"3.1.0","openapi":"3.0.3"}', "inventory/bad.proto": 'syntax="proto2";message Item{required string id=1;}', "inventory/syntax.proto": 'syntax="proto3";message A{ string broken = ;}' }));
test("输出预算、超时和取消都保留实际失败尝试，inspect 不重放 worker", async () => fixture(async (f) => {
  f.cfg.contracts!.maxOutputBytes = 1024;
  await assert.rejects(() => buildContracts(f.cfg));
  const failed = await inspectContracts(f.cfg);
  assert.ok(failed.attempts!.some(row => row.status === "failed"));
  f.cfg.contracts!.maxOutputBytes = 32000000;
  await assert.rejects(() => buildContracts(f.cfg, { workerTimeoutMs: 1 }));
  assert.ok((await inspectContracts(f.cfg)).attempts!.some(row => row.status === "timeout"));
  const controller = new AbortController();
  await assert.rejects(() => buildContracts(f.cfg, { signal: controller.signal, beforeWorker: () => controller.abort() }));
  const before = snapshot(f.cfg.output), state = await inspectContracts(f.cfg);
  assert.ok(state.attempts!.some(row => row.status === "interrupted"));
  assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("Proto 同名、循环/public import、option 缺口与重复类型名不被简单字符串误连", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.status, "partial");
  assert.ok(graph.coverage.some(row => row.reasons.includes("proto-definition-ambiguous")));
  assert.ok(graph.coverage.some(row => row.reasons.includes("proto-type-ambiguous")));
}, { "inventory/a.proto": 'syntax="proto3";package p;import public "b.proto";message Value{string one=1;}',
  "inventory/b.proto": 'syntax="proto3";package p;import public "a.proto";message Value{string two=1;}',
  "inventory/api.proto": 'syntax="proto3";package p;import "a.proto";option java_package="test";service S{rpc Get(Value)returns(Value);}' }));
test("按服务过滤只返回本服务声明，历史全文备份恢复后仍可 inspect 当前结果", async () => fixture(async (f) => {
  await buildContracts(f.cfg);
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const bp = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "authority-plan") });
  const b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "authority-backup") });
  const rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "restore-plan") });
  const restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
  const result = await inspectContracts({ ...f.cfg, output: restored.directory }, "inventory");
  assert.equal(result.status, "current");
  assert.ok(result.graph!.operations.every(op => op.serviceId === "inventory"));
}));
test("当前缓存篡改、缺负载与链接不由只读检查修补，也不获得 producer 归属", async () => fixture(async (f) => {
  await buildContracts(f.cfg);
  const pointer = JSON.parse(fs.readFileSync(path.join(f.cfg.output, "contracts/last-attempt.json"), "utf8"));
  const manifest = path.join(f.cfg.output, pointer.relative), operationFile = path.join(path.dirname(manifest), "operations.json");
  fs.appendFileSync(operationFile, " ");
  const before = snapshot(f.cfg.output);
  assert.equal((await inspectContracts(f.cfg)).status, "invalid");
  assert.deepEqual(snapshot(f.cfg.output), before);
  assert.equal(inspectProjectStorage(f.cfg).status, "partial");
}));
test("真实 CLI 构建和检查返回 JSON，未配置模型或真实服务也可完成", async () => fixture(async (f) => {
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  for (const command of ["contract-build", "contract-inspect"]) {
    const result = await runExpect(process.execPath, [path.join(__dirname, "cli.js"), command, "--config", config], [0], { timeoutMs: 30000, maxBuffer: 1000000 });
    assert.equal(JSON.parse(result.stdout).graph.status, "complete");
  }
}));
test("缺索引不创建输出；明确 null 配置拒绝，关闭契约保留旧 services 行为", async () => fixture(async (f) => {
  const absent = path.join(f.base, "absent");
  await assert.rejects(() => buildContracts({ ...f.cfg, output: absent }));
  assert.equal(fs.existsSync(absent), false);
  for (const raw of [{ services: null }, { specs: null }, { clients: null }, { channels: null }, { services: [{ id: "x", roots: ["root"], adapters: null }] }])
    assert.throws(() => parseContractConfig(raw));
  const before = snapshot(f.cfg.output), cfg = { ...f.cfg, contracts: undefined, services: [{ from: "a", to: "b", reason: "old behavior" }] };
  assert.equal((await inspectContracts(cfg)).status, "disabled");
  assert.deepEqual(snapshot(f.cfg.output), before);
  assert.equal(cfg.services.length, 1);
}));
test("跨服务同名规格不共享类型，scope 不返回另一个服务的来源或正文", async () => fixture(async (f) => {
  f.cfg.contracts!.services.push({ id: "orders", roots: ["root/orders"], adapters: [] });
  f.cfg.contracts!.specs.find(item => item.fileId === "root/orders/api.proto")!.serviceId = "orders";
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.operations.length, 2);
  assert.equal(new Set(graph.operations.map(op => op.stableId)).size, 2);
  for (const relation of graph.relations) {
    const from = [...graph.operations, ...graph.schemas].find(node => node.id === relation.from)!, to = graph.schemas.find(node => node.id === relation.to)!;
    assert.equal(from.serviceId, to.serviceId);
  }
  const scoped = (await inspectContracts(f.cfg, "orders")).graph!;
  assert.ok(scoped.schemas.every(item => item.source.fileId.startsWith("root/orders/")));
}, { "inventory/api.proto": 'syntax="proto3";package p;message V{string inventory=1;}service API{rpc Get(V)returns(V);}',
  "orders/api.proto": 'syntax="proto3";package p;message V{string order=1;}service API{rpc Get(V)returns(V);}' }));
test("非空 ref $id 作用域不会静默误连；3.0 ref 兄弟结构不作为有效属性", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.status, "partial");
  assert.ok(graph.coverage.some(row => row.reasons.includes("ref-base-id-unsupported")));
  assert.equal(graph.relations.filter(row => row.kind === "schema-reference" && row.source.fileId.endsWith("id.json") && row.source.pointer.includes("/properties/next/")).length, 0);
  assert.ok(graph.relations.some(row => row.kind === "schema-reference" && row.source.fileId.endsWith("id.json") && row.source.pointer.startsWith("/paths/")));
  const sibling = graph.schemas.find(row => row.name === "Alias")!;
  assert.deepEqual(sibling.attributes, {});
}, { "inventory/id.json": JSON.stringify({ ...openapi(), components: { schemas: { Item: { $id: "https://example.invalid/root", properties: { next: { $ref: "#/components/schemas/Item" } } } } } }),
  "inventory/sibling.json": JSON.stringify({ ...openapi(), openapi: "3.0.3", components: { schemas: { Item: { type: "string" }, Alias: { $ref: "#/components/schemas/Item", type: "number" } } } }) }));
test("Proto reserved 写在字段后、非法枚举首值和超精度 JSON 整数保持缺口", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.status, "partial");
  assert.ok(graph.coverage.filter(row => row.format === "proto").every(row => row.status !== "parsed"));
  assert.ok(graph.coverage.find(row => row.format === "openapi")!.reasons.includes("json-integer-precision-unsupported"));
}, { "inventory/reserved.proto": 'syntax="proto3";message V{string old=1; reserved 1;}', "inventory/enum.proto": 'syntax="proto3";enum E{ONE=1;}',
  "inventory/number.json": '{"openapi":"3.1.0","components":{"schemas":{"E":{"enum":[9007199254740993]}}},"paths":{}}' }));
test("完整负载写入后取消保留失败尝试与保护闭包，新尝试可构建且完整备份仍可用", async () => fixture(async (f) => {
  const controller = new AbortController();
  await assert.rejects(() => buildContracts(f.cfg, { signal: controller.signal, afterSave: () => controller.abort() }));
  const state = await inspectContracts(f.cfg);
  assert.equal(state.status, "not-built");
  assert.ok(state.attempts!.some(row => row.status === "interrupted"));
  assert.equal(inspectProjectStorage(f.cfg).status, "complete");
  const done = await buildContracts(f.cfg);
  assert.equal(done.graph.status, "complete");
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const p = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "failed-attempt-plan") });
  const b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "failed-attempt-backup") });
  assert.equal(inspectProjectBackup(b.directory).status, "complete");
}));
test("指针引用的负载缺失为 invalid，缓存硬链接拒绝而不补建", async () => fixture(async (f) => {
  await buildContracts(f.cfg);
  const pointer = JSON.parse(fs.readFileSync(path.join(f.cfg.output, "contracts/last-attempt.json"), "utf8"));
  const payload = path.join(f.cfg.output, path.dirname(pointer.relative), "operations.json"), kept = path.join(f.base, "saved-operations.json");
  fs.renameSync(payload, kept);
  assert.equal((await inspectContracts(f.cfg)).status, "invalid");
  fs.renameSync(kept, payload);
  fs.linkSync(payload, path.join(f.base, "hardlinked.json"));
  assert.equal((await inspectContracts(f.cfg)).status, "invalid");
}));
test("HTTP bindings 保留路径/query/body、状态和媒体类型，不混淆同名 schema 的使用方向", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph, op = graph.operations[0]!;
  assert.equal(graph.status, "complete");
  assert.ok(op.bindings.some(row => row.location === "path" && row.name === "id" && row.required === true));
  assert.ok(op.bindings.some(row => row.location === "query" && row.name === "q" && row.required === false));
  assert.ok(op.bindings.some(row => row.location === "request-body" && row.mediaType === "application/json" && row.required === true));
  assert.ok(op.bindings.some(row => row.location === "response" && row.status === "204" && row.schemaId === null));
  assert.ok(op.bindings.some(row => row.location === "response" && row.status === "200" && row.mediaType === "application/json" && row.schemaId !== null));
}, { "inventory/openapi.json": JSON.stringify({ openapi: "3.1.0", info: { title: "binding-test", version: "1" }, paths: { "/x/{id}": { parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }], post: { parameters: [{ name: "q", in: "query", schema: { type: "string" } }], requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } }, responses: { "200": { content: { "application/json": { schema: { type: "string" } } } }, "204": { description: "empty" } } } } } }) }));
test("未声明规格和仅配置框架适配器的服务不会被报告完整覆盖", async () => fixture(async (f) => {
  f.cfg.contracts!.specs = [];
  const result = await buildContracts(f.cfg);
  assert.equal(result.graph.status, "partial");
  assert.ok(result.graph.limitations.includes("declared-services-without-specifications"));
  f.cfg.contracts!.services[0]!.adapters = ["spring-web"];
  const javaResult=(await buildContracts(f.cfg)).graph;
  assert.equal(javaResult.version,2);assert.ok(javaResult.http!.coverage.some(row=>row.status==="missing"));
}));
