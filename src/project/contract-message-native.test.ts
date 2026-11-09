/** 原生索引→唯一Java选择→固定助手→HTTP/消息共用事实→只读重算，尚未发布v3磁盘产物。 */
import { test, before } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { buildJavaHelper } from "./semantic-tools";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { contractInput } from "./contract-input";
import { parseContractInput } from "./contract-worker";
import { buildCombinedJavaContracts, validateCombinedJavaContracts } from "./contract-message";
import { selectJavaContracts } from "./contract-java";
import { hash } from "./paths";
import { buildContracts, inspectContracts } from "./contract-service";
import { loadContractBundle, parseContractArtifact } from "./contract-store";
import { createContractSnapshot, readContractSnapshot } from "./contract-snapshot";
import { compareContractSnapshots } from "./contract-diff-core";
import { QuerySnapshot } from "./query-snapshot";
import { queryContractGraph } from "./query-graph";
import { ProjectQueryService } from "./query-service";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig, ProjectIndex } from "./types";
before(async () => { await buildJavaHelper(); });

async function fixture(run: (config: ProjectConfig, index: ProjectIndex) => Promise<void>) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "message-native-test-"));
    try {
        const root = path.join(directory, "source");
        fs.mkdirSync(path.join(root, "orders"), { recursive: true }); fs.mkdirSync(path.join(root, "stock"));
        fs.writeFileSync(path.join(root, "orders/Publisher.java"), 'package orders; import org.springframework.kafka.core.KafkaTemplate; import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.GetMapping; @RestController class Publisher { KafkaTemplate<String,String> sender; @GetMapping("/health") String health(){return "ok";} void publish(){sender.send("order.created","value");} }');
        fs.writeFileSync(path.join(root, "stock/Listener.java"), 'package stock; import org.springframework.kafka.annotation.KafkaListener; class Listener { @KafkaListener(topics="order.created") void receive(String payload){} }');
        const config = parseProjectConfig({ root, output: path.join(directory, "native"), contracts: { enabled: true,
            services: [{ id: "orders", roots: ["root/orders"], adapters: ["spring-kafka", "spring-web"], environment: "test", basePath: "" }, { id: "stock", roots: ["root/stock"], adapters: ["spring-kafka"], environment: "test" }],
            channels: [{ id: "orders-v1", broker: "main", topic: "order.created", version: "1", repositories: ["root"] }],
            channelBindings: [{ channelId: "orders-v1", serviceId: "orders", direction: "producer", symbol: "orders.Publisher", member: "sender" }, { channelId: "orders-v1", serviceId: "stock", direction: "consumer", symbol: "stock.Listener", member: "receive", parameterTypes: ["String"] }],
        } });
        await run(config, await buildProjectIndex(config));
    } finally {
        assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith("message-native-test-"));
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
const tree = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
const queryItems = (data: unknown): unknown[] => { assert.ok(data && typeof data === "object" && "items" in data && Array.isArray(data.items)); return data.items; };

test("原生混合服务只选择一次Java来源，固定消息action共用声明且缓存可只读重算", () => fixture(async (config, index) => {
    const input = contractInput(index, config), specification = parseContractInput(input);
    const selection = selectJavaContracts(index, input, ["spring-web", "openfeign", "spring-kafka"]);
    assert.equal(selection.groups.flatMap(group => group.files).length, 2);
    const source = tree(config.root), output = tree(config.output);
    const combined = await buildCombinedJavaContracts(index, input, specification);
    assert.equal(combined.http.endpoints.length, 1); assert.equal(combined.messages.relations.length, 1);
    assert.equal(combined.messages.facts.length, 2); assert.equal(combined.http.facts.length, 1);
    assert.deepEqual(validateCombinedJavaContracts(combined, index, input, specification), combined);
    assert.deepEqual(tree(config.root), source); assert.deepEqual(tree(config.output), output);
    const corrupt = structuredClone(combined); corrupt.messages.relations[0]!.channelId = "other";
    assert.throws(() => validateCombinedJavaContracts(corrupt, index, input, specification), /not-reproducible/);
    const tool = structuredClone(combined); tool.messages.facts[0]!.declarations.tool.helperHash = "f".repeat(64);
    assert.throws(() => validateCombinedJavaContracts(tool, index, input, specification), /tool-or-scope/);
}));

test("混合HTTP与消息共享剩余操作预算，工具失败覆盖和取消不伪造静态关系", () => fixture(async (config, index) => {
    const input = contractInput(index, config), specification = parseContractInput(input);
    const limitedInput = { ...input, config: { ...input.config, maxOperations: 1 } };
    const limited = await buildCombinedJavaContracts(index, limitedInput, specification);
    assert.equal(limited.http.endpoints.length, 1); assert.equal(limited.messages.endpoints.length, 0);
    assert.equal(limited.messages.omittedEndpoints, 2); assert.equal(limited.messages.relations.length, 0);
    assert.deepEqual(validateCombinedJavaContracts(limited, index, limitedInput, specification), limited);
    const missing = { ...input, config: { ...input.config, java: { javaExe: "missing-message-jdk-tool", languageLevel: "17" as const } } };
    const failed = await buildCombinedJavaContracts(index, missing, specification);
    assert.equal(failed.messages.relations.length, 0); assert.ok(failed.messages.coverage.every(row => row.status === "tool-unavailable"));
    assert.deepEqual(validateCombinedJavaContracts(failed, index, missing, specification), failed);
    const controller = new AbortController(); controller.abort(); await assert.rejects(() => buildCombinedJavaContracts(index, input, specification, controller.signal));
}));

test("v3原生产物固定清单、冷热缓存、只读scope/查询和独立消息来源快照", () => fixture(async (config) => {
    const built = await buildContracts(config); assert.equal(built.graph.version, 3); assert.equal(built.graph.status, "complete");
    assert.equal(built.graph.messages!.relations.length, 1); assert.equal(built.reused, false);
    const native = tree(config.output), source = tree(config.root);
    assert.equal((await buildContracts(config)).reused, true); assert.deepEqual(tree(config.output), native);
    const pointer = JSON.parse(fs.readFileSync(path.join(config.output, "contracts/last-attempt.json"), "utf8"));
    const bundle = loadContractBundle(config.output, pointer.relative, pointer.sha256);
    assert.equal(bundle.manifest.version, 3); assert.equal(bundle.manifest.files.length, 7); assert.equal(bundle.manifest.files.at(-1)!.path, "messages.json");
    const scoped = (await inspectContracts(config, "stock")).graph!.messages!;
    assert.equal(scoped.relations.length, 0); assert.ok(scoped.facts.every(f => f.declarations.serviceId === "stock"));
    assert.ok(!JSON.stringify(scoped).includes("orders.Publisher")); assert.equal(scoped.omittedRelations, null);
    const snapshot = new QuerySnapshot(config); await snapshot.initialize();
    assert.equal(queryContractGraph(snapshot).graph!.messages!.relations.length, 1); await snapshot.verify();
    const query = new ProjectQueryService(config);
    const relations = await query.query("contracts", { section: "message-relations" });
    assert.equal(queryItems(relations.data).length, 1); assert.ok(JSON.stringify(queryItems(relations.data)).includes("producerEndpoint"));
    const selected = await query.query("contracts", { section: "message-endpoints", scope: "stock" });
    assert.equal(queryItems(selected.data).length, 1); assert.ok(!JSON.stringify(queryItems(selected.data)).includes("orders.Publisher"));
    assert.equal(queryItems((await query.query("contracts", { section: "message-relations", scope: "stock" })).data).length, 0);
    const sealed = await createContractSnapshot(config, path.join(path.dirname(config.output), "sealed"));
    assert.equal(sealed.snapshot.tools.length, 1); assert.ok(sealed.snapshot.files.filter(file => file.text !== null).some(file => file.path === "stock/Listener.java"));
    assert.equal(readContractSnapshot(sealed.directory).snapshot.graph.messages!.relations.length, 1);
    assert.equal(compareContractSnapshots(sealed.snapshot, sealed.snapshot).status, "partial");
    assert.deepEqual(tree(config.output), native); assert.deepEqual(tree(config.root), source);
}));

test("v3随完整备份恢复，混合历史v1/v2不被原地改写", () => fixture(async (config) => {
    const base = path.dirname(config.output), file = path.join(base, "project.json");
    const specification = { ...config, contracts: { ...config.contracts!, services: config.contracts!.services.map(s => ({ ...s, adapters: [] })), channelBindings: [] } };
    assert.equal((await buildContracts(specification)).graph.version, 1);
    const http = { ...config, contracts: { ...config.contracts!, services: config.contracts!.services.map(s => ({ ...s, adapters: s.adapters.filter(a => a !== "spring-kafka") })), channelBindings: [] } };
    assert.equal((await buildContracts(http)).graph.version, 2);
    await buildContracts(config); fs.writeFileSync(file, JSON.stringify(config));
    const versions = fs.readdirSync(path.join(config.output, "storage/artifacts")).map(name => parseContractArtifact(JSON.parse(fs.readFileSync(path.join(config.output, "storage/artifacts", name), "utf8"))).version);
    assert.deepEqual(versions.sort(), [1, 2, 3]);
    const native = tree(config.output);
    const plan = planProjectBackup({ config: file, kind: "full-output", output: path.join(base, "backup-plan") });
    const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, "backup") });
    assert.equal(inspectProjectBackup(backup.directory).status, "complete");
    assert.deepEqual(tree(config.output), native);
    const restore = planProjectRestore({ backup: backup.directory, output: path.join(base, "restore-plan") });
    const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(base, "restored") });
    assert.equal(restored.status, "complete");
    const observed = await inspectContracts({ ...config, output: path.join(base, "restored") });
    assert.equal(observed.status, "current"); assert.equal(observed.graph!.messages!.relations.length, 1);
}));

test("v3发布后取消保留完整失败负载，原指针不重放，后续独立尝试可恢复并备份", () => fixture(async (config) => {
    const controller = new AbortController();
    await assert.rejects(() => buildContracts(config, { signal: controller.signal, afterSave: () => controller.abort() }));
    assert.equal(fs.existsSync(path.join(config.output, "contracts/latest.json")), false);
    const failed = (await inspectContracts(config)).attempts!;
    assert.equal(failed.length, 1); assert.equal(failed[0]!.status, "interrupted");
    const input = contractInput(await buildProjectIndex(config), config);
    const manifest = `contracts/${input.basisHash}/${failed[0]!.id}/manifest.json`;
    const bundle = loadContractBundle(config.output, manifest); assert.equal(bundle.failed, true); assert.equal(bundle.graph.version, 3);
    const built = await buildContracts(config); assert.equal(built.reused, false); assert.equal(built.graph.messages!.relations.length, 1);
    assert.equal((await inspectContracts(config)).attempts!.length, 2);
    const base = path.dirname(config.output), file = path.join(base, "failure-backup-config.json"); fs.writeFileSync(file, JSON.stringify(config));
    const plan = planProjectBackup({ config: file, kind: "full-output", output: path.join(base, "failure-backup-plan") });
    const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(base, "failure-backup") });
    assert.equal(inspectProjectBackup(backup.directory).status, "complete");
    const unchanged = tree(config.output), source = path.join(config.root, "orders/Publisher.java"); fs.appendFileSync(source, "\n// source changed\n");
    assert.equal((await inspectContracts(config)).status, "stale"); assert.deepEqual(tree(config.output), unchanged);
}));
