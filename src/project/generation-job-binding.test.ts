/** 原生任务关联的持久协议，不创建项目或执行副作用。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { createGenerationJobBinding, parseGenerationJobBinding, assertGenerationJobBinding } from "./generation-job-binding";
import type { GenerationJobInput } from "./generation-job-input";

test("任务关联精确绑定run/hash/operation，不能用同Web身份替换原生目标", () => {
    const run: GenerationJobInput = { action: "generation-run", runId: "a".repeat(32), expectedHash: "b".repeat(64) };
    const binding = createGenerationJobBinding(run); assert.deepEqual(assertGenerationJobBinding(run, binding), binding);
    for (const changed of [{ ...run, runId: "c".repeat(32) }, { ...run, expectedHash: "c".repeat(64) }]) assert.throws(() => assertGenerationJobBinding(changed, binding), /binding-conflict/);
    const materialize: GenerationJobInput = { action: "generation-materialize", runId: run.runId, inputHash: run.expectedHash, operationId: "d".repeat(32) };
    const second = createGenerationJobBinding(materialize); assert.deepEqual(assertGenerationJobBinding(materialize, second), second);
    assert.throws(() => assertGenerationJobBinding({ ...materialize, operationId: "e".repeat(32) }, second));
    assert.throws(() => assertGenerationJobBinding(run, second));
});

test("持久关联拒绝未知版本/字段/路径/混合类型，返回副本避免排队后外部修改", () => {
    const b = { version: 1, kind: "generation-plan", runId: "a".repeat(32), requestHash: "b".repeat(64) };
    const parsed = parseGenerationJobBinding(b); b.runId = "c".repeat(32); assert.equal("runId" in parsed && parsed.runId, "a".repeat(32));
    for (const value of [null, [], { ...b, version: 2 }, { ...b, source: "../secret" }, { ...b, runId: "../" }, { ...b, kind: "generation-run" }, { ...b, operationId: "d".repeat(32) }, { version: 1, kind: "generation-materialize", runId: b.runId, inputHash: b.requestHash }]) assert.throws(() => parseGenerationJobBinding(value));
});
