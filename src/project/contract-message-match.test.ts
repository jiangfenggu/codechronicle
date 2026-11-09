/** 合成双服务输入由真实JDK响应构造，再验证显式通道资格；不伪造成功端点。 */
import { test, before } from "node:test";
import * as assert from "node:assert/strict";
import { parseContractConfig } from "./contract-config";
import { validateJavaMessageFacts } from "./contract-message-facts";
import { matchJavaMessages } from "./contract-message-match";
import type { ContractMessageGraph } from "./contract-message-types";

import { initializeMessageTestFixtures, messageTestFixture } from "./contract-message-test-fixture";
before(initializeMessageTestFixtures);
function facts(name: string, serviceId: string) {
    const value = messageTestFixture(name);
    return validateJavaMessageFacts(value.raw, value.files, serviceId, "root", value.tool, value.maxNodes, value.maxDepth);
}
function setup() {
    const raw = { enabled: true, services: [
        { id: "orders", roots: ["root/orders"], adapters: ["spring-kafka"], environment: "test" },
        { id: "stock", roots: ["root/stock"], adapters: ["spring-kafka"], environment: "test" },
    ], channels: [{ id: "main-v1", broker: "main", topic: "order.created", version: "1", repositories: ["root"] }], channelBindings: [
        { channelId: "main-v1", serviceId: "orders", direction: "producer", symbol: "orders.Publisher", member: "sender" },
        { channelId: "main-v1", serviceId: "stock", direction: "consumer", symbol: "stock.Listener", member: "receive", parameterTypes: ["String"] },
    ] };
    const input = [facts("producer", "orders"), facts("consumer", "stock")];
    const coverage: ContractMessageGraph["coverage"] = input.flatMap(facts => facts.declarations.files.map(file => ({ fileId: file.fileId, contentHash: file.contentHash, serviceId: facts.declarations.serviceId, status: "parsed" as const, reasons: [] })));
    return { raw, input, coverage };
}
test("显式双端绑定结合实际发送/监听原文产生有假设的静态消息关系", () => {
    const { raw, input, coverage } = setup(), result = matchJavaMessages(parseContractConfig(raw)!, input, coverage);
    assert.equal(result.endpoints.length, 2); assert.equal(result.relations.length, 1); assert.equal(result.unresolved.length, 0);
    assert.equal(result.relations[0]!.grade, "static-linked"); assert.equal(result.relations[0]!.channelId, "main-v1");
    assert.ok(result.relations[0]!.assumptions.includes("classpath-runtime-and-payload-schema-not-verified"));
    assert.equal(result.endpoints.find(e => e.direction === "consumer")!.consumerGroup, "stock");
    assert.ok(result.endpoints.every(e => e.eligible && e.evidence.length >= 3));
});
test("消息允许一对多消费，关系预算保留准确遗漏数", () => {
    const { raw, input, coverage } = setup(); input[1] = facts("consumers", "stock"); coverage[1]!.contentHash = input[1]!.declarations.files[0]!.contentHash;
    raw.channelBindings.push({ ...raw.channelBindings[1]!, member: "audit" });
    const config = parseContractConfig(raw)!, complete = matchJavaMessages(config, input, coverage);
    assert.equal(complete.relations.length, 2); assert.equal(complete.unresolved.length, 0);
    const limited = matchJavaMessages({ ...config, maxRelations: 1 }, input, coverage);
    assert.equal(limited.relations.length, 1); assert.equal(limited.omittedRelations, 1);
    assert.ok(limited.unresolved.some(row => row.reason === "message-relation-budget"));
});
test("局部topic遮蔽及伪装框架类型/注解不能通过显式通道配置获得关联", () => {
    for (const [fixture, side, service] of [["shadow-topic", 0, "orders"], ["field-topic", 0, "orders"], ["spoof-template", 0, "orders"], ["spoof-listener", 1, "stock"], ["duplicate-listener", 1, "stock"]] as const) {
        const { raw, input, coverage } = setup(); input[side] = facts(fixture, service);
        coverage[side]!.contentHash = input[side]!.declarations.files[0]!.contentHash;
        const result = matchJavaMessages(parseContractConfig(raw)!, input, coverage);
        assert.equal(result.relations.length, 0, fixture); assert.ok(result.endpoints.some(endpoint => !endpoint.eligible), fixture);
        if (fixture === "shadow-topic") assert.ok(result.endpoints.some(endpoint => endpoint.gaps.includes("topic-local-binding-unresolved")));
        if (fixture === "field-topic") assert.ok(result.endpoints.some(endpoint => endpoint.gaps.includes("topic-receiver-field-unresolved")));
    }
});
test("同topic但broker/版本/环境不同不得关联，缺绑定和跨仓库也不放行", () => {
    for (const change of ["broker", "version", "environment", "unbound", "repository"] as const) {
        const { raw, input, coverage } = setup();
        if (change === "broker" || change === "version") {
            raw.channels.push({ ...raw.channels[0]!, id: "other", [change]: "other" }); raw.channelBindings[1]!.channelId = "other";
        } else if (change === "environment") raw.services[1]!.environment = "production";
        else if (change === "unbound") raw.channelBindings = [];
        else raw.channels[0]!.repositories = ["another"];
        const result = matchJavaMessages(parseContractConfig(raw)!, input, coverage);
        assert.equal(result.relations.length, 0, change); assert.ok(result.unresolved.length > 0, change);
    }
});
test("服务根不符直接拒绝，未完整覆盖不得把静态端点放入双边关系", () => {
    const { raw, input, coverage } = setup();
    raw.services[0]!.roots = ["root/different"];
    assert.throws(() => matchJavaMessages(parseContractConfig(raw)!, input, coverage), /service-range/);
    const current = setup(); current.coverage[1]!.status = "partial"; current.coverage[1]!.reasons = ["source-omitted"];
    const result = matchJavaMessages(parseContractConfig(current.raw)!, current.input, current.coverage);
    assert.equal(result.relations.length, 0); assert.ok(result.unresolved.some(r => r.reason === "message-service-coverage-incomplete"));
});
test("同端点映射多个同topic通道保持歧义，重复绑定在配置入口拒绝", () => {
    const { raw, input, coverage } = setup(); raw.channels.push({ ...raw.channels[0]!, id: "other", broker: "other" });
    raw.channelBindings.push({ ...raw.channelBindings[0]!, channelId: "other" });
    const result = matchJavaMessages(parseContractConfig(raw)!, input, coverage);
    assert.equal(result.relations.length, 0); assert.ok(result.endpoints.some(e => e.gaps.includes("channel-binding-ambiguous")));
    raw.channelBindings.push(structuredClone(raw.channelBindings[0]!)); assert.throws(() => parseContractConfig(raw), /duplicate/);
});
test("配置字段按生产/消费区分，旧配置不获得隐式通道绑定", () => {
    const { raw } = setup();
    const invalid = structuredClone(raw) as any; invalid.channelBindings[0].parameterTypes = [];
    assert.throws(() => parseContractConfig(invalid), /fields/);
    delete invalid.channelBindings[0].parameterTypes; delete invalid.channelBindings[1].parameterTypes;
    assert.throws(() => parseContractConfig(invalid), /fields/);
    const { channelBindings: unused, ...old } = raw; void unused;
    assert.equal(parseContractConfig(old)!.channelBindings, undefined);
});
test("端点容量和取消生效，输入事实和覆盖不被匹配器改写", () => {
    const { raw, input, coverage } = setup(), before = JSON.stringify({ input, coverage });
    const config = parseContractConfig(raw)!, result = matchJavaMessages({ ...config, maxOperations: 1 }, input, coverage);
    assert.equal(result.endpoints.length, 1); assert.equal(result.omittedEndpoints, 1); assert.equal(result.relations.length, 0);
    assert.equal(JSON.stringify({ input, coverage }), before);
    const controller = new AbortController(); controller.abort(); assert.throws(() => matchJavaMessages(config, input, coverage, controller.signal));
});
