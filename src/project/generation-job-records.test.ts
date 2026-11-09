/** 新任务与受理格式必须互相绑定，不靠TypeScript断言信任磁盘JSON。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { parseServiceJob, parseWebSubmission } from "./job-store";
import { candidateDigest } from "./candidate-validation";
import { parseWebConfig, WEB_DEFAULTS } from "./web-config";
import { parseJobInput } from "./service-actions";
import { parseServerConfig } from "./server-config";

test("普通v1任务保持；新生成动作必须带原生关联和匹配v2受理hash", () => {
    const id = randomUUID(), requestId = randomUUID(), projectId = "synthetic-records", createdAt = new Date().toISOString();
    const old = { id, action: "index", status: "queued", createdAt, submission: { version: 1, projectId, requestId, requestHash: "f".repeat(64) } };
    assert.deepEqual(parseServiceJob(old, id), old);
    const binding = { version: 1, kind: "generation-run", runId: "a".repeat(32), inputHash: "b".repeat(64) };
    const job = { ...old, action: "generation-run", native: { version: 1, projectId, binding }, submission: { ...old.submission, version: 2, nativeHash: candidateDigest(binding) } };
    assert.deepEqual(parseServiceJob(job, id), job);
    for (const broken of [{ ...job, native: undefined }, { ...job, submission: old.submission }, { ...job, submission: { ...job.submission, nativeHash: "e".repeat(64) } }, { ...job, native: { ...job.native, projectId: "other" } }, { ...job, native: { ...job.native, binding: { ...binding, kind: "generation-materialize" } } }, { ...old, native: job.native }]) assert.throws(() => parseServiceJob(broken, id));
    const receipt = { version: 2, kind: "web-job-submission", projectId, requestId, requestHash: "f".repeat(64), jobId: id, action: "generation-run", acceptedAt: createdAt, native: binding };
    assert.deepEqual(parseWebSubmission(receipt, projectId, requestId), receipt);
    for (const broken of [{ ...receipt, version: 1 }, { ...receipt, native: undefined }, { ...receipt, action: "index" }, { ...receipt, version: 3 }, { ...receipt, prompt: "never persisted" }]) assert.throws(() => parseWebSubmission(broken, projectId, requestId));
});

test("生成动作显式加入服务白名单，Web网络开关默认关闭且字段类型严格", () => {
    const config = parseServerConfig({ tokenEnv: "SYNTHETIC_TOKEN" }); assert.ok(!config.allowedActions.includes("generation-run"));
    assert.equal(WEB_DEFAULTS.allowGeneration, false); assert.equal(parseWebConfig({ allowTasks: true })!.allowGeneration, false); assert.throws(() => parseWebConfig({ allowGeneration: "true" }));
    const input = { action: "generation-run", runId: "a".repeat(32), expectedHash: "b".repeat(64) }; assert.deepEqual(parseJobInput(input), input);
    assert.throws(() => parseJobInput({ ...input, scenario: {} })); assert.throws(() => parseJobInput({ ...input, shell: "not allowed" }));
});
