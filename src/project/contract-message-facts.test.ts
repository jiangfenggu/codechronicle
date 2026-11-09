/** 使用实际固定Java action响应测试Node边界；原文、完整帧及助手版本均来自独立开发验收。 */
import { test, before } from "node:test";
import * as assert from "node:assert/strict";
import { validateJavaMessageFacts, validateStoredJavaMessageFacts } from "./contract-message-facts";
import { validateJavaContractFacts } from "./contract-java-facts";

import { initializeMessageTestFixtures, messageTestFixture } from "./contract-message-test-fixture";
before(initializeMessageTestFixtures);
const fixture = messageTestFixture;
function validate(f: ReturnType<typeof fixture>, raw: unknown = f.raw, maxNodes = f.maxNodes) {
    return validateJavaMessageFacts(raw, f.files, "orders", "root", f.tool, maxNodes, f.maxDepth);
}

test("实际消息帧验证后保留声明、完整Unicode锚点和字段来源", () => {
    const f = fixture(), value = validate(f);
    assert.equal(value.calls.length, 1); assert.equal(value.calls[0]!.reason, null);
    assert.equal(value.calls[0]!.source.contentHash, f.files[0]!.hash);
    assert.equal(value.calls[0]!.arguments[1]!.value, "中文🙂");
    assert.deepEqual(value.declarations, validateJavaContractFacts(f.raw.declarations, f.files, "orders", "root", f.tool, f.maxNodes, f.maxDepth));
});
test("消息缓存原文重建拒绝错误hash/行列/额外字段，真实局部topic缺口往返保持", () => {
    for (const name of ["messages", "shadow-topic", "unsupported-context"]) {
        const f = fixture(name), value = validate(f), before = JSON.stringify(value);
        assert.deepEqual(validateStoredJavaMessageFacts(value, f.files, f.maxNodes, f.maxDepth), value);
        assert.equal(JSON.stringify(value), before);
    }
    const f = fixture(), value = validate(f);
    for (const change of [(v: typeof value) => { v.calls[0]!.source.contentHash = "f".repeat(64); },
        (v: typeof value) => { v.calls[0]!.source.startColumn++; },
        (v: typeof value) => { Object.assign(v.calls[0]!, { extra: true }); }]) {
        const corrupt = structuredClone(value); change(corrupt);
        assert.throws(() => validateStoredJavaMessageFacts(corrupt, f.files, f.maxNodes, f.maxDepth));
    }
});
test("消息未知字段/来源/类型/重复/伪字段绑定不能跨越原生核验", () => {
    const f = fixture();
    const rejects = (change: (raw: any) => void) => { const raw = structuredClone(f.raw); change(raw); assert.throws(() => validate(f, raw)); };
    rejects(raw => { raw.extra = true; });
    rejects(raw => { raw.calls[0].fileId = "other/Source0.java"; });
    rejects(raw => { raw.calls[0].ownerType = "Other"; });
    rejects(raw => { raw.calls[0].ownerMethod.start++; });
    rejects(raw => { raw.calls[0].receiverSource.end = raw.calls[0].end + 1; });
    rejects(raw => { raw.calls[0].bindingSource = raw.calls[0].receiverSource; });
    rejects(raw => { raw.calls[0].bindingType.name = "org.springframework.kafka.core.KafkaTemplate"; });
    rejects(raw => { raw.calls[0].reason = "receiver-field-missing"; raw.calls[0].bindingSource = null; });
    rejects(raw => { raw.calls[0].arguments.reverse(); });
    rejects(raw => { raw.calls[0].arguments[0].children = [raw.calls[0].arguments[1]]; });
    rejects(raw => { raw.calls.push(structuredClone(raw.calls[0])); });
    rejects(raw => { raw.visits = 0; });
    rejects(raw => { raw.visits = f.maxNodes * 8 + 2; });
});
test("声明与消息共用整批输出节点预算，不能各自领取完整额度", () => {
    const f = fixture(); let declarationNodes = 0;
    validateJavaContractFacts(f.raw.declarations, f.files, "orders", "root", f.tool, 2000, 64, () => { declarationNodes++; });
    assert.ok(declarationNodes > 0);
    // 已有声明恰好可通过的额度，不足以再接收消息来源；该失败必须来自共享额度。
    assert.throws(() => validate(f, f.raw, declarationNodes), /message-facts-shared-node-budget/);
});
test("解析失败/预算排除与未支持上下文保留完整覆盖，不能返回假成功调用", () => {
    for (const name of ["parse-error", "shared-budget"]) { const value = validate(fixture(name)); assert.equal(value.calls.length, 0); assert.ok(value.declarations.files.every(f => f.status !== "parsed")); }
    const value = validate(fixture("unsupported-context"));
    assert.equal(value.omissions.length, 3); assert.equal(value.calls.length, 0);
    assert.ok(value.omissions.every(row => row.source.contentHash === value.declarations.files[0]!.contentHash));
});
