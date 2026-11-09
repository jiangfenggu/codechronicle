/** 原生Web控制接缝：临时Git/v3与本机HTTP，权限撤销不得隐去已发请求或重放。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { candidateTestFixture, candidateTestSnapshot as snapshot } from "./candidate-test-fixture";
import { parseProjectConfig } from "./config";
import { planGeneration, runGeneration } from "./generation-service";
import { readGeneration, generationDirectory } from "./generation-store";
import { generationProviderHash } from "./generation-validation";
import { loadKnowledgeLedger } from "./domain-store";
import { materializeGeneration } from "./generation-materialize";
import { planCandidates } from "./candidate-service";
import { readCandidateBundle } from "./candidate-store";
import { readGenerationJobNative } from "./generation-job-native";
import { createGenerationJobBinding } from "./generation-job-binding";
import { projectIdentity } from "./identity";
import { executeGenerationJob } from "./generation-job-executor";
import type { GenerationRequest } from "./generation-types";

test("5c3稳定计划身份、实际发送许可与撤销后的原始回执", async t => {
    let calls = 0, afterRequest: (() => void) | undefined;
    const server = http.createServer((req, res) => {
        req.resume(); req.on("end", () => { calls++; afterRequest?.(); res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ entries: [{ kind: "rule", title: "合成Web生成", statement: "最小值2，仅测试", evidence: ["F:root/app.ts"], uncertainties: ["未测业务"] }] }) } }], usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 } })); });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      await candidateTestFixture(async f => {
        const { drafts, ...selection } = f.request(); void drafts;
        const request: GenerationRequest = { version: 1, query: "合成计划控制验收", selection, providerHash: generationProviderHash(f.cfg), budget: { maxRequests: 1, maxInputBytes: 1000000, maxBodyBytes: 2000000, maxTotalBodyBytes: 2000000, maxResponseBytes: 1000000, maxOutputTextBytes: 100000, maxTokens: 500, timeoutMs: 5000, maxDrafts: 2 } };
        await t.test("非法内部ID、低预算、写前拒绝均无新计划和网络", async () => {
            const before = snapshot(f.cfg.output);
            await assert.rejects(() => planGeneration(f.cfg, request, { planId: "../escape" }));
            await assert.rejects(() => planGeneration(f.cfg, request, { accountRead: () => { throw new Error("budget rejected"); } }));
            await assert.rejects(() => planGeneration(f.cfg, request, { beforeWrite: () => { throw new Error("write permission revoked"); } }));
            assert.deepEqual(snapshot(f.cfg.output), before); assert.equal(calls, 0);
        });
        await t.test("受理绑定的ID确实用于原生计划，同意图只读，改输入或缺start不补写", async () => {
            const planId = "a".repeat(32), p = await planGeneration(f.cfg, request, { planId }); assert.equal(p.runId, planId);
            const before = snapshot(f.cfg.output), again = await planGeneration(f.cfg, request, { planId });
            assert.equal(again.inputHash, p.inputHash); assert.equal(again.bodyBytes, p.bodyBytes); assert.deepEqual(snapshot(f.cfg.output), before);
            await assert.rejects(() => planGeneration(f.cfg, { ...request, query: "changed" }, { planId }));
            const start = path.join(f.cfg.output, generationDirectory(planId), "start.json"), bytes = fs.readFileSync(start); fs.unlinkSync(start);
            try { const incomplete = snapshot(f.cfg.output); await assert.rejects(() => planGeneration(f.cfg, request, { planId })); assert.deepEqual(snapshot(f.cfg.output), incomplete); }
            finally { fs.writeFileSync(start, bytes); }
            assert.equal(calls, 0);
        });
        await t.test("真正发送前许可拒绝保留失败run，attempt为零且同run不能重放", async () => {
            const p = await planGeneration(f.cfg, request);
            await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash, { beforeRequest: () => { throw new Error("network permission revoked"); } }));
            const run = readGeneration(f.cfg.output, p.runId); assert.equal(run.status, "failed"); assert.equal(run.requestCount, 0); assert.equal(calls, 0);
            await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash)); assert.equal(calls, 0);
        });
        await t.test("发送后撤权仍记录HTTP用量与文本，但不能发布成功或导入知识", async () => {
            let allowed = true; const p = await planGeneration(f.cfg, request); afterRequest = () => { allowed = false; };
            await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash, { beforeWrite: () => { if (!allowed) throw new Error("session signed out"); } }));
            afterRequest = undefined;
            const run = readGeneration(f.cfg.output, p.runId); assert.equal(calls, 1); assert.equal(run.status, "failed"); assert.equal(run.requestCount, 1); assert.equal(run.receipt!.usage.totalTokens, 7); assert.ok(run.output);
            assert.equal(run.hashes.result, undefined); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
            await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash)); assert.equal(calls, 1);
        });
        let successful: Awaited<ReturnType<typeof planGeneration>>;
        await t.test("省略控制保持CLI单次run契约，低读取预算在run阶段前阻断", async () => {
            const p = await planGeneration(f.cfg, request);
            await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash, { accountRead: () => { throw new Error("budget"); } }));
            assert.equal(readGeneration(f.cfg.output, p.runId).status, "planned");
            const result = await runGeneration(f.cfg, p.runId, p.inputHash); assert.equal(result.status, "complete"); assert.equal(calls, 2);
            successful = p;
        });
        await t.test("materialize读取预算/写前授权拒绝不产生候选，发布后失联恢复保持model来源", async () => {
            const p = successful!, op = "b".repeat(32), before = snapshot(f.cfg.output);
            await assert.rejects(() => materializeGeneration(f.cfg, p.runId, p.inputHash, op, { accountRead: () => { throw new Error("budget"); } }));
            await assert.rejects(() => materializeGeneration(f.cfg, p.runId, p.inputHash, op, { beforeWrite: () => { throw new Error("no permission"); } }));
            assert.deepEqual(snapshot(f.cfg.output), before); assert.equal(calls, 2);
            let revoked = false;
            await assert.rejects(() => materializeGeneration(f.cfg, p.runId, p.inputHash, op, { point: phase => { if (phase === "after-bundle") revoked = true; }, beforeWrite: () => { if (revoked) throw new Error("revoked after bundle"); } }));
            assert.equal(readCandidateBundle(f.cfg.output, op).bundle.origin, "model-draft");
            const recovered = await materializeGeneration(f.cfg, p.runId, p.inputHash, op, { accountRead: () => {} });
            assert.equal(recovered.bundleId, op); assert.equal(calls, 2); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
        });
        await t.test("人工计划使用稳定身份，预算/写前许可阻断，改正文不能覆盖旧计划", async () => {
            const input = f.request("knowledge", "合成人类计划"), planId = "c".repeat(32), before = snapshot(f.cfg.output);
            await assert.rejects(() => planCandidates(f.cfg, input, { planId, accountRead: () => { throw new Error("budget"); } }));
            await assert.rejects(() => planCandidates(f.cfg, input, { planId, beforeWrite: () => { throw new Error("permission"); } }));
            assert.deepEqual(snapshot(f.cfg.output), before);
            const command = { action: "candidate-plan" as const, request: input }, binding = { ...createGenerationJobBinding(command), bundleId: planId };
            const adapted = await executeGenerationJob(f.cfg, command, binding, { accountRead: () => {} });
            assert.ok("bundleId" in adapted); const p = adapted; assert.equal(p.bundleId, planId);
            const saved = snapshot(f.cfg.output); assert.equal((await planCandidates(f.cfg, input, { planId })).planHash, p.planHash); assert.deepEqual(snapshot(f.cfg.output), saved);
            await assert.rejects(() => planCandidates(f.cfg, f.request("knowledge", "更换正文"), { planId })); assert.equal(calls, 2);
        });
        await t.test("原生查询分别证明计划/run/转换，缺失证明不信任Web完成标签且无补写", async () => {
            const p = successful!, projectId = projectIdentity(f.cfg), binding = createGenerationJobBinding({ action: "generation-run", runId: p.runId, expectedHash: p.inputHash });
            const before = snapshot(f.cfg.output), observed = readGenerationJobNative(f.cfg.output, projectId, binding);
            assert.equal(observed.complete, true); assert.equal(observed.requestCount, 1); assert.equal(observed.missingReceipt, false);
            assert.deepEqual(snapshot(f.cfg.output), before); assert.equal(calls, 2);
            assert.throws(() => readGenerationJobNative(f.cfg.output, "wrong-project", binding));
            const materializeBinding = createGenerationJobBinding({ action: "generation-materialize", runId: p.runId, inputHash: p.inputHash, operationId: "b".repeat(32) });
            const converted = readGenerationJobNative(f.cfg.output, projectId, materializeBinding); assert.equal(converted.nativeState, "materialized"); assert.equal(converted.materializationResultRecorded, true);
            const resultFile = path.join(f.cfg.output, generationDirectory(p.runId), "materializations", "b".repeat(32), "result.json"), resultBytes = fs.readFileSync(resultFile); fs.unlinkSync(resultFile);
            try { const partial = snapshot(f.cfg.output), view = readGenerationJobNative(f.cfg.output, projectId, materializeBinding); assert.equal(view.complete, true); assert.equal(view.nativeState, "bundle-saved-result-missing"); assert.equal(view.materializationResultRecorded, false); assert.deepEqual(snapshot(f.cfg.output), partial); }
            finally { fs.writeFileSync(resultFile, resultBytes); }
            const receipt = path.join(f.cfg.output, generationDirectory(p.runId), "request-receipt.json"), bytes = fs.readFileSync(receipt); fs.unlinkSync(receipt);
            try { const missing = snapshot(f.cfg.output); assert.throws(() => readGenerationJobNative(f.cfg.output, projectId, binding)); assert.deepEqual(snapshot(f.cfg.output), missing); }
            finally { fs.writeFileSync(receipt, bytes); }
        });
      }, cfg => { Object.assign(cfg, parseProjectConfig({ ...cfg, memoryEvolution: { ...cfg.memoryEvolution, allowGeneration: true, maintenanceGeneration: { modelId: "maintenance" } }, models: { maintenance: { type: "chat-completions", baseUrl: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`, model: "synthetic-web-controls", maxTokens: 1000, maxRetries: 0, timeoutMs: 5000 } } })); });
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
