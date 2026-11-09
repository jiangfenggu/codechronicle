/** 5c-3服务接入：临时Git/v3、本机HTTP模型与真实会话；合成输出不计真实生成质量。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { candidateTestFixture, candidateTestSnapshot as snapshot } from "./candidate-test-fixture";
import { startProjectServer } from "./server";
import { parseProjectConfig } from "./config";
import { generationProviderHash } from "./generation-validation";
import { readGeneration, generationDirectory } from "./generation-store";
import { readCandidateBundle } from "./candidate-store";
import { loadKnowledgeLedger } from "./domain-store";
import { ProjectActivity } from "./project-activity";
import { JobCoordinator } from "./job-coordinator";
import { executeJob } from "./service-actions";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { GenerationRequest } from "./generation-types";

async function until<T>(read: () => T | Promise<T>, ready: (value: T) => boolean): Promise<T> {
    const started = Date.now();
    while (Date.now() - started < 90000) { const value = await read(); if (ready(value)) return value; await new Promise(resolve => setTimeout(resolve, 30)); }
    throw new Error("synthetic job timeout");
}
test("5c3Web生成任务原生闭环、独立许可、取消与持久关联", async t => {
    let calls = 0, hold = false, waiting: http.ServerResponse | undefined;
    const reply = (res: http.ServerResponse) => res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify({ entries: [{ kind: "rule", title: "合成服务候选", statement: "最小值为2", evidence: ["F:root/app.ts"], uncertainties: ["未评审真实效果"] }] }) } }], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } }));
    const model = http.createServer((req, res) => { req.resume(); req.on("end", () => { calls++; if (hold) waiting = res; else reply(res); }); });
    await new Promise<void>(r => model.listen(0, "127.0.0.1", r));
    const env = "GENERATION_JOBS_TEST_TOKEN", previous = process.env[env]; process.env[env] = "synthetic-generation-jobs-token-atleast32";
    try {
        await candidateTestFixture(async f => {
            const cfg = f.cfg, service = await startProjectServer(cfg), origin = `http://127.0.0.1:${(service.server.address() as import("node:net").AddressInfo).port}`;
            let cookie = "", csrf = "";
            // any只用于测试HTTP未知结果的逐项assert，生产API仍用unknown与严格parser。
            const send = async (route: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) => {
                const r = await fetch(origin + "/ui-api/v1/" + route, { method, headers: { Origin: origin, ...cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}, ...body === undefined ? {} : { "Content-Type": "application/json" }, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
                return { code: r.status, body: await r.json() as any, cookie: r.headers.get("set-cookie") };
            };
            const login = async () => { const r = await send("session", "POST", { token: process.env[env] }); assert.equal(r.code, 201); cookie = r.cookie!.split(";")[0]!; csrf = r.body.csrfToken; };
            const submit = async (input: unknown, requestId = randomUUID()) => { const r = await send("jobs", "POST", { requestId, input }); assert.equal(r.code, 202, JSON.stringify(r)); return { requestId, ...r.body }; };
            const done = (id: string) => until(() => send(`submissions/${id}`), r => r.code === 200 && !["queued", "running"].includes(r.body.status));
            const { drafts, ...selection } = f.request(); void drafts;
            const request: GenerationRequest = { version: 1, query: "合成Web生成", selection, providerHash: generationProviderHash(cfg), budget: { maxRequests: 1, maxInputBytes: 1000000, maxBodyBytes: 2000000, maxTotalBodyBytes: 2000000, maxResponseBytes: 1000000, maxOutputTextBytes: 100000, maxTokens: 500, timeoutMs: 30000, maxDrafts: 2 } };
            let planned: any, ran: any, materialized: any;
            try {
                await login();
                await t.test("缺CSRF/额外路径先拒绝，计划零请求并绑定稳定runId", async () => {
                    const stateBefore = snapshot(cfg.output), options = await send("generation-options"); assert.equal(options.code, 200); assert.equal(options.body.data.actions.generationRun, false); assert.ok(!JSON.stringify(options.body).includes("baseUrl")); assert.ok(!JSON.stringify(options.body).includes("tokenEnv"));
                    const source = await send(`generation-source?id=${selection.sourceTriggerId}&kind=knowledge`); assert.equal(source.code, 200); assert.equal(source.body.data.sourceAcceptedHash, selection.sourceAcceptedHash); assert.ok(source.body.data.sourceReferences.some((r: {reference: string}) => r.reference === "F:root/app.ts")); assert.deepEqual(snapshot(cfg.output), stateBefore);
                    assert.equal((await send("jobs", "POST", { requestId: randomUUID(), input: { action: "generation-plan", request } }, { "X-CSRF-Token": "wrong" })).code, 403);
                    assert.equal((await send("jobs", "POST", { requestId: randomUUID(), input: { action: "generation-plan", request, root: f.cfg.root } })).code, 400);
                    planned = await submit({ action: "generation-plan", request }); const final = await done(planned.requestId);
                    assert.equal(final.body.status, "complete", JSON.stringify(final)); assert.equal(final.body.authority, "verified"); assert.equal(calls, 0);
                    planned = { ...planned, ...final.body }; assert.equal(planned.binding.runId.length, 32); assert.equal(readGeneration(cfg.output, planned.binding.runId).status, "planned");
                    const preview = await send(`generation-preview?id=${planned.binding.runId}`); assert.equal(preview.code, 200); assert.equal(preview.body.data.inputHash, planned.native.inputHash); assert.equal(preview.body.data.requestCount, 0); assert.ok(preview.body.data.bodyBytes >= preview.body.data.inputBytes); assert.ok(preview.body.data.prompt.includes(request.query)); assert.equal(calls, 0);
                    const receipt = JSON.parse(fs.readFileSync(path.join(cfg.output, "service-submissions", planned.requestId + ".json"), "utf8")); assert.equal(receipt.version, 2); assert.deepEqual(receipt.native, planned.binding); assert.ok(!JSON.stringify(receipt).includes(request.query));
                    const state = snapshot(cfg.output); await submit({ action: "generation-plan", request }, planned.requestId); assert.deepEqual(snapshot(cfg.output), state);
                    assert.equal((await send("jobs", "POST", { requestId: planned.requestId, input: { action: "generation-plan", request: { ...request, query: "changed" } } })).code, 409);
                });
                await t.test("实际run需独立网络许可，同request和新request都不重放已有run", async () => {
                    const input = { action: "generation-run", runId: planned.binding.runId, expectedHash: planned.native.inputHash };
                    assert.equal((await send("jobs", "POST", { requestId: randomUUID(), input })).code, 403); assert.equal(calls, 0);
                    cfg.web!.allowGeneration = true; ran = await submit(input); const final = await done(ran.requestId); assert.equal(final.body.status, "complete", JSON.stringify(final)); assert.equal(final.body.native.requestCount, 1); assert.equal(calls, 1);
                    const state = snapshot(cfg.output); await submit(input, ran.requestId); assert.deepEqual(snapshot(cfg.output), state); assert.equal(calls, 1);
                    const repeated = await submit(input), failed = await done(repeated.requestId); assert.equal(failed.body.status, "failed"); assert.equal(failed.body.native.complete, true); assert.equal(calls, 1);
                });
                await t.test("materialize独立本地执行不请求，candidate仍待独立检查和原生人审", async () => {
                    materialized = await submit({ action: "generation-materialize", runId: planned.binding.runId, inputHash: planned.native.inputHash, operationId: "b".repeat(32) });
                    const final = await done(materialized.requestId); assert.equal(final.body.status, "complete", JSON.stringify(final)); assert.equal(final.body.native.nativeState, "materialized"); assert.equal(calls, 1);
                    assert.equal(readCandidateBundle(cfg.output, "b".repeat(32)).bundle.origin, "model-draft"); assert.equal(loadKnowledgeLedger(cfg).revisions.length, 0);
                    const report = await send(`memory-closure-report?jobIds=${planned.jobId},${ran.jobId},${materialized.jobId}&format=markdown`); assert.equal(report.code, 200, JSON.stringify(report.body)); assert.equal(report.body.data.report.serviceJobs.length, 3); assert.equal(report.body.data.report.generations.length, 1); assert.equal(report.body.data.report.candidates.length, 1); assert.ok(!JSON.stringify(report.body.data.report).includes('"prompt"')); assert.ok(report.body.data.markdown.includes("服务生成任务与原生事实"));
                    assert.equal((await send(`memory-closure-report?jobIds=${ran.jobId},${ran.jobId}`)).code, 400);
                    const human = await submit({ action: "candidate-plan", request: f.request("knowledge", "合成人工服务计划") }); assert.equal((await done(human.requestId)).body.status, "complete"); assert.equal(calls, 1);
                });
                await t.test("排队后会话撤销不写原生计划，受理不恢复执行许可", async () => {
                    const activity = new ProjectActivity(); activity.set("synthetic-governance", new Promise<void>(() => {})); let valid = true;
                    const coordinator = new JobCoordinator(cfg, (input, control) => executeJob(cfg, input, control), {}, activity);
                    try {
                        const accepted = await coordinator.submit(randomUUID(), { action: "candidate-plan", request: f.request("knowledge", "撤销会话计划") }, () => { if (!valid) throw new Error("synthetic session revoked"); });
                        valid = false; activity.delete("synthetic-governance"); await until(() => coordinator.read(accepted.jobId), value => value!.status === "failed");
                        assert.equal(coordinator.inspect(accepted.requestId).native!.performed, false); assert.equal(calls, 1);
                    } finally { coordinator.stop(); await coordinator.drain(); }
                });
                await t.test("撤销任务和网络许可后仍可取消已发送任务，attempt/回执不丢失", async () => {
                    const next = await submit({ action: "generation-plan", request }); const ready = (await done(next.requestId)).body;
                    hold = true; const running = await submit({ action: "generation-run", runId: ready.binding.runId, expectedHash: ready.native.inputHash }); await until(() => calls, n => n === 2);
                    const queued = await submit({ action: "generation-plan", request }); assert.equal(queued.status, "queued");
                    await send("session", "DELETE"); await login(); // 原排队任务仍绑定已退出的旧会话，重新登录不续授许可。
                    cfg.web!.allowTasks = false; cfg.web!.allowGeneration = false;
                    assert.equal((await send(`jobs/${running.jobId}/cancel`, "POST", {})).code, 200);
                    const stopped = await done(running.requestId); assert.equal(stopped.body.status, "interrupted"); assert.equal(stopped.body.native.requestCount, 1); assert.equal(calls, 2);
                    const expired = await done(queued.requestId); assert.equal(expired.body.status, "failed"); assert.equal(expired.body.native.performed, false);
                    cfg.web!.allowTasks = true; cfg.web!.allowGeneration = true; hold = false; waiting?.end(); waiting = undefined;
                });
                await t.test("原生receipt丢失时任务completed降级unknown，查询不补造证明", async () => {
                    const file = path.join(cfg.output, generationDirectory(planned.binding.runId), "request-receipt.json"), bytes = fs.readFileSync(file); fs.unlinkSync(file);
                    try {
                        const state = snapshot(cfg.output), inspected = await send(`submissions/${ran.requestId}`); assert.equal(inspected.body.authority, "unverified"); assert.equal(inspected.body.status, "outcome-unknown");
                        const bearer = await fetch(origin + `/v1/jobs/${ran.jobId}`, { headers: { Authorization: `Bearer ${process.env[env]}` } }); const native = await bearer.json() as any; assert.equal(native.status, "outcome-unknown"); assert.equal(native.authority, "unverified");
                        const ui = await send(`jobs/${ran.jobId}`); assert.equal(ui.body.data.items[0].status, "outcome-unknown");
                        assert.deepEqual(snapshot(cfg.output), state);
                    }
                    finally { fs.writeFileSync(file, bytes); }
                });
                await t.test("新受理与原生材料受备份闭包保护，恢复后只读且不重放", async () => {
                    // 完整备份遵循既有停服窗口；活动.service.lock不能伪装成可备份静态材料。
                    await service.close();
                    const storage = inspectProjectStorage(cfg); assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
                    const config = path.join(f.base, "web-generation.config.json"); fs.writeFileSync(config, JSON.stringify({ ...cfg, web: { ...cfg.web, enabled: false } }));
                    const bp = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "service-backup-plan") }), backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "service-backup") });
                    const rp = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "service-restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "service-restored") });
                    const copy = { ...cfg, output: restored.directory }, reader = new JobCoordinator(copy, async () => { throw new Error("no replay"); });
                    try { const before = snapshot(copy.output); assert.equal(reader.inspect(ran.requestId).native!.complete, true); assert.deepEqual(snapshot(copy.output), before); assert.equal(calls, 2); }
                    finally { reader.stop(); await reader.drain(); }
                });
            } finally { waiting?.end(); await service.close(); }
        }, cfg => Object.assign(cfg, parseProjectConfig({ ...cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: env, allowedActions: ["index", "candidate-plan", "generation-plan", "generation-run", "generation-materialize"], maxJobs: 100 }, web: { enabled: true, allowTasks: true, allowGeneration: false, maxReadBytes: 512000000 }, memoryEvolution: { ...cfg.memoryEvolution, allowGeneration: true, maintenanceGeneration: { modelId: "maintenance" } }, models: { maintenance: { type: "chat-completions", baseUrl: `http://127.0.0.1:${(model.address() as import("node:net").AddressInfo).port}`, model: "synthetic-web-jobs", maxTokens: 1000, maxRetries: 0, timeoutMs: 30000 } } })));
    } finally { waiting?.end(); model.closeAllConnections(); await new Promise<void>(r => model.close(() => r())); if (previous === undefined) delete process.env[env]; else process.env[env] = previous; }
});
