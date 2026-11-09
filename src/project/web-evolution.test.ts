/** MEMORY-2b 本地 HTTP/原生文件验收；合成材料、故障阶段与真实备份，不调用模型或任务执行器。 */
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, bindEvidence, loadKnowledgeLedger } from "./domain-store";
import { parseScenarioRule } from "./scenario-rules";
import { planEvolution, inspectEvolution } from "./evolution-service";
import { inspectEvolutionSuggestion, statusEvolutionConversion } from "./evolution-governance";
import { WebGovernance } from "./web-governance";
import { ProjectQueryService } from "./query-service";
import { listMaintenanceProposals } from "./maintenance-store";
import { EvolutionWebStore } from "./evolution-web-store";
import { projectIdentity } from "./identity";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { startProjectServer } from "./server";
import { hash } from "./paths";
import type { ProjectConfig } from "./types";
import type { EvolutionWebInput } from "./evolution-web-types";
interface Fixture {
    cfg: ProjectConfig;
    base: string;
    review: EvolutionWebInput;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-evolution-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const minimum=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_EVOLUTION_TOKEN" }, web: { enabled: true, allowReview: true }, memoryEvolution: { enabled: true }, memoryGovernance: { maintenance: { enabled: true } } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: ["a", "b"].map(id => ({ id: id.repeat(24), revision: 1, kind: "rule", title: "合成金额 " + id, statement: "金额大于0。", evidence, anchors: bindEvidence(index, evidence), uncertainties: ["合成材料"], decision: "accepted", origin: "human", rationale: "原生测试材料，不是独立人审效果", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active", scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) })) });
        const built = await planEvolution(cfg), suggestion = (await inspectEvolution(cfg)).analysis!.suggestions[0]!;
        await action({ cfg, base, review: { requestId: randomUUID(), analysisId: built.analysisId, suggestionId: suggestion.id, expectedHash: suggestion.suggestionHash, operationId: "1".repeat(32), decision: "accept", note: "明确合成建议审核" } });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-evolution-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(r => r.isFile()).map(r => { const file = path.join(r.parentPath, r.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function conversion(f: Fixture, g = new WebGovernance(f.cfg)): Promise<EvolutionWebInput> { await g.evolution("evolution-review", f.review); const value = await inspectEvolutionSuggestion(f.cfg, f.review.analysisId, f.review.suggestionId, { includePreview: true }); return { requestId: randomUUID(), analysisId: f.review.analysisId, suggestionId: f.review.suggestionId, expectedHash: f.review.expectedHash, operationId: "2".repeat(32), reviewHash: value.review!.reviewHash, planHash: value.preview!.planHash }; }
test("完整只读建议/原生计划不写文件，响应前变化拒绝，预算包含嵌套读取", () => fixture(async (f) => {
    const q = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output), params = { analysisId: f.review.analysisId, id: f.review.suggestionId };
    const view = await q.query("evolution-suggestion", params);
    const data = view.data as Record<string, unknown>;
    assert.ok(data.preview);
    assert.equal(data.reviewable, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => q.query("evolution-suggestion", { ...params, path: "../" }));
    await assert.rejects(() => q.query("evolution-suggestion", params, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, "knowledge/domain.json"), " ") }));
    await assert.rejects(() => new ProjectQueryService({ ...f.cfg, web: { ...f.cfg.web!, maxReadBytes: 50000 } }).query("evolution-suggestion", params));
}));
test("Web接受与转换独立、同请求不重放、更换内容冲突，原K账本不变", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), ledger = loadKnowledgeLedger(f.cfg), review = await g.evolution("evolution-review", f.review);
    assert.equal(review.authority, "committed");
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    const before = snapshot(f.cfg.output);
    assert.equal((await g.evolution("evolution-review", f.review)).status, "completed");
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => g.evolution("evolution-review", { ...f.review, note: "changed" }));
    const input = await conversion(f, g), converted = await g.evolution("evolution-convert", input);
    assert.equal(converted.outcome!.nativeState, "converted");
    assert.equal(listMaintenanceProposals(f.cfg)[0]!.reviews.length, 0);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
    const after = snapshot(f.cfg.output);
    assert.equal(new WebGovernance(f.cfg).inspectEvolution(input.requestId).authority, "committed");
    assert.deepEqual(snapshot(f.cfg.output), after);
}));
test("审核原生成功但Web终态丢失可只读核对，重启和同ID不重放", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-result")
            throw new Error("lost"); } });
    await assert.rejects(() => g.evolution("evolution-review", f.review));
    const reader = new WebGovernance(f.cfg), before = snapshot(f.cfg.output), result = reader.inspectEvolution(f.review.requestId);
    assert.equal(result.status, "completed");
    assert.equal(result.journalStatus, "outcome-unknown");
    assert.equal((await reader.evolution("evolution-review", f.review)).authority, "committed");
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("转换写目标后中断只读未知；新Web请求保留原operationId显式恢复", () => fixture(async (f) => {
    const input = await conversion(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "after-commit")
            throw new Error("lost receipt"); } });
    const lost = await g.evolution("evolution-convert", input);
    assert.equal(lost.outcome!.nativeState, "target-written-receipt-missing");
    const before = snapshot(f.cfg.output), reader = new WebGovernance(f.cfg);
    assert.equal((await reader.evolution("evolution-convert", input)).status, "outcome-unknown");
    assert.deepEqual(snapshot(f.cfg.output), before);
    const recovered = await reader.evolution("evolution-convert", { ...input, requestId: randomUUID() });
    assert.equal(recovered.outcome!.nativeState, "converted");
    assert.equal(listMaintenanceProposals(f.cfg).length, 1);
}));
test("accepted/running中断无原生决定，停机/权限/旧预览拒绝", () => fixture(async (f) => {
    for (const point of ["accepted", "running"]) {
        const input = { ...f.review, requestId: randomUUID() }, g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === point)
                throw new Error("stop"); } });
        await assert.rejects(() => g.evolution("evolution-review", input));
        const reader = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
        assert.equal(reader.inspectEvolution(input.requestId).status, "outcome-unknown");
        await reader.evolution("evolution-review", input);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    let stopped: WebGovernance;
    stopped = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-commit")
            stopped.stop(); } });
    const result = await stopped.evolution("evolution-review", { ...f.review, requestId: randomUUID() });
    assert.equal(result.authority, "not-committed");
    await stopped.drain();
    const g = new WebGovernance(f.cfg), input = await conversion(f, g);
    await assert.rejects(() => g.evolution("evolution-convert", { ...input, planHash: "0".repeat(64) }));
    f.cfg.web!.allowReview = false;
    await assert.rejects(() => g.evolution("evolution-convert", input));
    assert.equal(g.inspectEvolution(f.review.requestId).authority, "committed");
}));
test("演进与K人审共享活动槽，await预览期间不能启动第二个治理", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), running = g.evolution("evolution-review", f.review), row = loadKnowledgeLedger(f.cfg).revisions[0]!;
    // 等待命令实际受理而不是猜测延时；随后原生before-commit会很快完成，因此并发结果允许一方明确冲突。
    const second = g.review({ requestId: randomUUID(), kind: "knowledge", id: row.id, revision: row.revision, recordHash: hash(JSON.stringify(row)), decision: "reject", note: "合成竞争" });
    const results = await Promise.allSettled([running, second]);
    assert.ok(results.some(result => result.status === "rejected"));
    await g.drain();
}));
test("命令链损坏/硬链接/伪actor与坏ID拒绝，查结果不补写", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg);
    for (const raw of [{ ...f.review, actor: "admin" }, { ...f.review, requestId: "bad" }, { ...f.review, operationId: randomUUID() }, { ...f.review, note: "中".repeat(4001) }])
        await assert.rejects(() => g.evolution("evolution-review", raw));
    await g.evolution("evolution-review", f.review);
    const file = path.join(f.cfg.output, "service-evolution-commands", f.review.requestId, "result.json"), original = fs.readFileSync(file);
    fs.linkSync(file, path.join(f.base, "alias"));
    assert.throws(() => g.inspectEvolution(f.review.requestId));
    fs.unlinkSync(path.join(f.base, "alias"));
    fs.appendFileSync(file, " ");
    assert.throws(() => g.inspectEvolution(f.review.requestId));
    fs.writeFileSync(file, original);
}));
test("Web日志与原生审核/转换受保护，备份恢复只读核对且不重放", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), input = await conversion(f, g);
    await g.evolution("evolution-convert", input);
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.files.some(file => file.path.startsWith("service-evolution-commands/") && file.protected));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), r = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const reader = new WebGovernance({ ...f.cfg, output: r.directory }), before = snapshot(r.directory);
    assert.equal(reader.inspectEvolution(input.requestId).status, "completed");
    assert.deepEqual(snapshot(r.directory), before);
}));
test("真实HTTP强制会话/Origin/CSRF/严格请求，GET不调用executor或产生写入", () => fixture(async (f) => {
    const old = process.env.CC_EVOLUTION_TOKEN, token = "synthetic-evolution-token-at-least-32-chars";
    process.env.CC_EVOLUTION_TOKEN = token;
    let calls = 0;
    const service = await startProjectServer(f.cfg, async () => { calls++; return null; }), port = (service.server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    let cookie = "", csrf = "";
    const send = (route: string, value?: unknown, headers: Record<string, string> = {}, raw?: string) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const text = raw ?? (value === undefined ? undefined : JSON.stringify(value)), req = http.request({ host: "127.0.0.1", port, path: "/ui-api/v1/" + route, method: text === undefined ? "GET" : "POST", headers: { Origin: origin, ...cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}, ...text ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}, ...headers } }, res => { const chunks: Buffer[] = []; res.on("data", chunk => chunks.push(chunk)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); }); req.on("error", reject); req.end(text); });
    try {
        assert.equal((await send("evolution-suggestion?analysisId=" + f.review.analysisId + "&id=" + f.review.suggestionId)).status, 401);
        const login = await send("session", { token });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        assert.equal((await send("commands/evolution-review", f.review, { "X-CSRF-Token": "wrong" })).status, 403);
        assert.equal((await send("commands/evolution-review", f.review, { Origin: "http://invalid.local" })).status, 403);
        assert.equal((await send("commands/evolution-review", { ...f.review, actor: "admin" })).status, 400);
        assert.equal((await send("commands/evolution-review", {}, {}, '{"requestId":"a","requestId":"b"}')).status, 400);
        assert.equal((await send("commands/evolution-review", f.review)).body.authority, "committed");
        const before = snapshot(f.cfg.output);
        assert.equal((await send(`evolution-commands/${f.review.requestId}`)).body.status, "completed");
        assert.equal((await send(`evolution-suggestion?analysisId=${f.review.analysisId}&id=${f.review.suggestionId}`)).status, 200);
        assert.deepEqual(snapshot(f.cfg.output), before);
        assert.equal(calls, 0);
    }
    finally {
        await service.close();
        if (old === undefined)
            delete process.env.CC_EVOLUTION_TOKEN;
        else
            process.env.CC_EVOLUTION_TOKEN = old;
    }
}));
test("目标丢失后Web结果转未知，原生和日志查询都不自动补造", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), input = await conversion(f, g), result = await g.evolution("evolution-convert", input), file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${result.outcome!.proposalId}.json`);
    fs.unlinkSync(file);
    const before = snapshot(f.cfg.output);
    assert.equal(g.inspectEvolution(input.requestId).status, "outcome-unknown");
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "outcome-unknown");
    assert.deepEqual(snapshot(f.cfg.output), before);
    const chain = new EvolutionWebStore(f.cfg.output, projectIdentity(f.cfg)).read(input.requestId);
    assert.equal(chain!.result!.status, "completed");
}));
test("建议驳回保存原生决定并禁止转换，原生审核被篡改后Web不报成功", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), input = { ...f.review, decision: "reject" };
    assert.equal((await g.evolution("evolution-review", input)).authority, "committed");
    const view = await inspectEvolutionSuggestion(f.cfg, f.review.analysisId, f.review.suggestionId, { includePreview: true });
    assert.equal(view.review!.decision, "reject");
    await assert.rejects(() => g.evolution("evolution-convert", { requestId: randomUUID(), analysisId: f.review.analysisId, suggestionId: f.review.suggestionId, expectedHash: f.review.expectedHash, reviewHash: view.review!.reviewHash, planHash: view.preview!.planHash, operationId: "2".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    const file = path.join(f.cfg.output, `knowledge/evolution-reviews/${f.review.analysisId}/${f.review.suggestionId}.json`);
    fs.appendFileSync(file, "broken");
    assert.equal(new WebGovernance(f.cfg).inspectEvolution(input.requestId).authority, "unverified");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, false);
}));
test("查看后账本漂移或锁内来源变化拒绝，日志错误不制造第二份审核", () => fixture(async (f) => {
    const before = loadKnowledgeLedger(f.cfg), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-commit")
            fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift"); } });
    const r = await g.evolution("evolution-review", f.review);
    assert.notEqual(r.authority, "committed");
    assert.deepEqual(loadKnowledgeLedger(f.cfg), before);
    assert.equal((await inspectEvolutionSuggestion(f.cfg, f.review.analysisId, f.review.suggestionId)).review, null);
    await assert.rejects(() => new WebGovernance(f.cfg).evolution("evolution-review", { ...f.review, requestId: randomUUID() }));
}));
test("转换预览记录变化、未知路径和转换身份错绑不能越过只读查询", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), input = await conversion(f, g);
    await g.evolution("evolution-convert", input);
    const q = new ProjectQueryService(f.cfg), params = { analysisId: f.review.analysisId, id: f.review.suggestionId };
    const target = listMaintenanceProposals(f.cfg)[0]!, file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${target.id}.json`);
    await assert.rejects(() => q.query("evolution-suggestion", params, { beforeVerify: () => fs.unlinkSync(file) }));
    await assert.rejects(() => q.query("evolution-conversion", { operationId: "../" }));
    await assert.rejects(() => g.evolution("evolution-convert", { ...input, requestId: randomUUID(), operationId: "3".repeat(32) }));
}));
test("部分日志与坏阶段链明确未知/损坏，大小上限与关闭服务不写新命令", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), id = randomUUID(), folder = path.join(f.cfg.output, "service-evolution-commands", id);
    fs.mkdirSync(folder, { recursive: true });
    assert.equal(g.inspectEvolution(id).status, "outcome-unknown");
    await assert.rejects(() => g.evolution("evolution-review", { ...f.review, requestId: id }));
    await g.evolution("evolution-review", f.review);
    const resultFile = path.join(f.cfg.output, "service-evolution-commands", f.review.requestId, "result.json"), original = fs.readFileSync(resultFile), value = JSON.parse(original.toString());
    value.previousHash = "0".repeat(64);
    fs.writeFileSync(resultFile, JSON.stringify(value));
    assert.throws(() => new WebGovernance(f.cfg).inspectEvolution(f.review.requestId));
    fs.writeFileSync(resultFile, Buffer.alloc(16001, 32));
    assert.throws(() => new WebGovernance(f.cfg).inspectEvolution(f.review.requestId));
    fs.writeFileSync(resultFile, original);
    const before = snapshot(f.cfg.output);
    g.stop();
    await g.drain();
    await assert.rejects(() => g.evolution("evolution-convert", { requestId: randomUUID(), analysisId: f.review.analysisId, suggestionId: f.review.suggestionId, expectedHash: f.review.expectedHash, reviewHash: "a".repeat(64), planHash: "b".repeat(64), operationId: "2".repeat(32) }));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("外层预算拒绝查询，命令查询也不能把预算失败当成功；未知未来格式不写", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg);
    await g.evolution("evolution-review", f.review);
    const tiny = { ...f.cfg, web: { ...f.cfg.web!, maxReadBytes: 1024 } };
    assert.throws(() => new WebGovernance(tiny).inspectEvolution(f.review.requestId));
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => new WebGovernance({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, enabled: false } }).evolution("evolution-review", { ...f.review, requestId: randomUUID() }));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("两个相同请求并发受理至多执行一次，结果读取不重复原生决定", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), results = await Promise.allSettled([g.evolution("evolution-review", f.review), g.evolution("evolution-review", f.review)]);
    assert.ok(results.some(r => r.status === "fulfilled"));
    await g.drain();
    assert.equal(g.inspectEvolution(f.review.requestId).authority, "committed");
    const rows = fs.readdirSync(path.join(f.cfg.output, `knowledge/evolution-reviews/${f.review.analysisId}`));
    assert.equal(rows.length, 1);
    const before = snapshot(f.cfg.output);
    await g.evolution("evolution-review", f.review);
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("未完成转换日志备份恢复仍不重放，只保留明确原生恢复入口", () => fixture(async (f) => {
    const input = await conversion(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "after-commit")
            throw new Error("synthetic crash"); } });
    await g.evolution("evolution-convert", input);
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const cfg = { ...f.cfg, output: restored.directory }, reader = new WebGovernance(cfg), before = snapshot(cfg.output);
    assert.equal(reader.inspectEvolution(input.requestId).outcome!.nativeState, "target-written-receipt-missing");
    await reader.evolution("evolution-convert", input);
    assert.deepEqual(snapshot(cfg.output), before);
    assert.equal((await reader.evolution("evolution-convert", { ...input, requestId: randomUUID() })).authority, "committed");
    assert.equal(listMaintenanceProposals(cfg).length, 1);
}));
