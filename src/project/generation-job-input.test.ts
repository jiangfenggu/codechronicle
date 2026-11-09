/** 纯命令协议反例，不读取项目、不启动工具或模型。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { isGenerationJobAction, parseGenerationJobInput } from "./generation-job-input";

test("生成执行和本地转换接受精确ID，不接受任意正文/地址/路径/控制字段", () => {
    const run = { action: "generation-run", runId: "a".repeat(32), expectedHash: "b".repeat(64) };
    assert.deepEqual(parseGenerationJobInput(run), run);
    const materialize = { action: "generation-materialize", runId: run.runId, inputHash: run.expectedHash, operationId: "c".repeat(32) };
    assert.deepEqual(parseGenerationJobInput(materialize), materialize);
    for (const key of ["prompt", "body", "baseUrl", "root", "output", "config", "authorization", "beforeWrite", "origin", "actor", "Gold"]) {
        assert.throws(() => parseGenerationJobInput({ ...run, [key]: "never accepted" }), /generation-job-input-invalid/);
        assert.throws(() => parseGenerationJobInput({ ...materialize, [key]: "never accepted" }), /generation-job-input-invalid/);
    }
    for (const id of ["../file", "a".repeat(24), "A".repeat(32), "", null, 1]) assert.throws(() => parseGenerationJobInput({ ...run, runId: id }));
    for (const value of [null, [], {}, { ...run, expectedHash: undefined }, { ...materialize, operationId: "../" }, { action: "ask" }]) assert.throws(() => parseGenerationJobInput(value));
});

test("新动作识别是有限白名单；计划复用原生完整解析，不能伪造成功标签", () => {
    assert.equal(isGenerationJobAction("generation-run"), true); assert.equal(isGenerationJobAction("candidate-import"), false);
    assert.equal(isGenerationJobAction("__proto__"), false); assert.equal(isGenerationJobAction({ toString: () => "generation-run" }), false);
    assert.throws(() => parseGenerationJobInput({ action: "candidate-plan", request: { drafts: [], accepted: true } }));
    assert.throws(() => parseGenerationJobInput({ action: "generation-plan", request: { query: "hello", providerHash: "a".repeat(64) } }));
    assert.throws(() => parseGenerationJobInput({ action: "generation-plan", request: "中".repeat(400000) }), /generation-job-input-budget/);
});
