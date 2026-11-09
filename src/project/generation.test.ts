/** 本机HTTP+真实临时Git/v3副本的生成闭环；合成响应不计真实模型质量。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { Git } from "../git";
import { withCancellation } from "../cancellation";
import { modelAttempt } from "../ai/model-execution";
import { loadProjectConfig, parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger } from "./domain-store";
import { saveExperiences, loadExperiences } from "./experience-store";
import { reviewKnowledge } from "./domain";
import { reviewExperience } from "./experience";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { planMemoryUpgrade, runMemoryUpgrade } from "./memory-upgrade";
import { runCommitTriggers } from "./commit-trigger";
import { loadTrigger, TriggerReadBudget } from "./commit-trigger-store";
import { planGeneration, runGeneration, inspectGeneration } from "./generation-service";
import { readGeneration, generationDirectory } from "./generation-store";
import { materializeGeneration, inspectMaterializations } from "./generation-materialize";
import { generationProviderHash, generationModel } from "./generation-validation";
import { readCandidateBundle } from "./candidate-store";
import { reviewCandidates, importCandidates, candidateImportStatus } from "./candidate-service";
import { inspectProjectStorage } from "./storage-inspect";
import { projectIdentity } from "./identity";
import { loadEvents, recordArtifactEvents } from "./events";
import { hash } from "./paths";
import { projectMain } from "./cli";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { GenerationRequest } from "./generation-types";
import { ProjectQueryService } from "./query-service";
import { WEB_DEFAULTS } from "./web-config";
import { startProjectServer } from "./server";
import { request as httpRequest } from "undici";
import { candidateDirectory } from "./candidate-store";
import { planCandidates } from "./candidate-service";
import { WorkflowRead } from "./workflow-read";
import { QuerySnapshot, QueryError } from "./query-snapshot";
const gitExe = process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git", git = new Git(gitExe, 30000);
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f))]; }).sort();
interface Fixture { base: string; cfg: ProjectConfig; config: string; index: ProjectIndex; request: GenerationRequest; calls: string[]; output: { text: string; status: number; usage: unknown; afterRequest?: () => void }; }
async function fixture(action: (f: Fixture) => Promise<void>, kind: "knowledge" | "experience" = "knowledge") {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "generation-synthetic-")), calls: string[] = [], output: Fixture["output"] = { text: "", status: 200, usage: { prompt_tokens: 17, completion_tokens: 9, total_tokens: 26 } };
    const server = http.createServer((req, res) => { const chunks: Buffer[] = []; req.on("data", c => chunks.push(Buffer.from(c))); req.on("end", () => { calls.push(Buffer.concat(chunks).toString()); output.afterRequest?.(); res.statusCode = output.status;
        if (output.status !== 200) { res.end("SYNTHETIC_PRIVATE_ERROR"); return; }
        res.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: output.text } }], ...(output.usage === undefined ? {} : { usage: output.usage }) })); }); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    try {
        const root = path.join(base, "source"), originalOutput = path.join(base, "native"), originalConfig = path.join(base, "original.json"); fs.mkdirSync(root);
        await git.raw(root, ["init", "-b", "main"]); await git.raw(root, ["config", "user.name", "Synthetic"]); await git.raw(root, ["config", "user.email", "synthetic@example.invalid"]); await git.raw(root, ["config", "core.autocrlf", "false"]);
        const commit = async (n: number) => { fs.writeFileSync(path.join(root, "app.ts"), `export const minimum=${n};\n// 中文😀合成测试\n`); await git.raw(root, ["add", "."]); await git.raw(root, ["commit", "-m", "synthetic"]); };
        await commit(1);
        fs.writeFileSync(originalConfig, JSON.stringify({ root, output: originalOutput, gitExe, models: { maintenance: { type: "chat-completions", baseUrl: `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}`, model: "synthetic-maintenance", maxTokens: 1000, maxRetries: 0, timeoutMs: 10000 } }, memoryEvolution: { enabled: true, allowGeneration: true, maintenanceGeneration: { modelId: "maintenance" }, onIndexedCommit: true, commitTrigger: { targets: [{ repository: "root", targetRef: "refs/heads/main" }], maxCommits: 10, maxDiffChars: 12000, maxDraftBytes: 1000000, maxComparisonBytes: 8000000 } } }));
        const original = loadProjectConfig(originalConfig); await buildProjectIndex(original); saveKnowledgeLedger(original, { version: 2, revisions: [], appliedOperations: [] }); saveExperiences(original, { version: 2, revisions: [], appliedOperations: [] });
        const bp = planProjectBackup({ config: originalConfig, kind: "full-output", output: path.join(base, "bp") }), backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(base, "backup") });
        const up = await planMemoryUpgrade({ config: originalConfig, kind: "both", backup: backup.directory, output: path.join(base, "up") }), upgraded = await runMemoryUpgrade({ plan: up.directory, expectedHash: up.planHash, output: path.join(base, "v3") });
        const cfg = { ...original, output: upgraded.directory }, config = path.join(base, "config.json"); fs.writeFileSync(config, JSON.stringify(cfg)); await runCommitTriggers(cfg); await commit(2); const index = await buildProjectIndex(cfg), triggers = await runCommitTriggers(cfg); assert.equal(triggers[0]!.status, "complete"); const trigger = loadTrigger(cfg.output, triggers[0]!.triggerId!);
        const event = loadEvents(cfg).find(e => e.commit?.sha === trigger.accepted.commitSHA)!, refs = kind === "knowledge" ? ["F:root/app.ts"] : ["F:root/app.ts", event.source];
        const request: GenerationRequest = { version: 1, query: "提取最小值规则，保留不确定性。", providerHash: generationProviderHash(cfg), selection: { version: 1, projectId: projectIdentity(cfg), kind, repository: "root", sourceTriggerId: trigger.accepted.triggerId, sourceAcceptedHash: trigger.acceptedHash, sourceResultHash: trigger.resultHash!, evidenceReferences: refs, eventReferences: kind === "knowledge" ? [] : [event.id], budget: { maxEntries: 2, maxEvidenceBytes: 1000000, maxDraftBytes: 1000000, maxInputBytes: 128000000 } }, budget: { maxRequests: 1, maxInputBytes: 1000000, maxBodyBytes: 2000000, maxTotalBodyBytes: 2000000, maxResponseBytes: 1000000, maxOutputTextBytes: 100000, maxTokens: 500, timeoutMs: 5000, maxDrafts: 2 } };
        output.text = JSON.stringify({ entries: kind === "knowledge" ? [{ kind: "rule", title: "模型合成最小值", statement: "最小值为2。", evidence: refs, uncertainties: ["未经真实业务验证"] }] : [{ title: "模型合成经验", problem: "边界变化", conditions: ["仅合成项目"], solution: "核对最小值", contraindications: ["不能证明部署"], repositories: ["root"], sourceEvents: [event.id], evidence: refs }] });
        await action({ base, cfg, config, index, request, calls, output });
    } finally { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("generation-synthetic-")); fs.rmSync(base, { recursive: true, force: true }); }
}
async function generate(f: Fixture) { const p = await planGeneration(f.cfg, f.request); await runGeneration(f.cfg, p.runId, p.inputHash); return p; }
for (const kind of ["knowledge", "experience"] as const) test(`5b3 ${kind}模型来源完整闭环，plan零请求、单次run、model-draft与candidate独立人审`, () => fixture(async f => {
    const source = snapshot(f.cfg.root), ledgerPath = path.join(f.cfg.output, kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json"), ledger = fs.readFileSync(ledgerPath);
    const plan = await planGeneration(f.cfg, f.request); assert.equal(f.calls.length, 0); const input = readGeneration(f.cfg.output, plan.runId).input;
    f.output.afterRequest = () => { assert.ok(fs.existsSync(path.join(f.cfg.output, generationDirectory(plan.runId), "request-attempt.json"))); };
    const ran = await runGeneration(f.cfg, plan.runId, plan.inputHash); assert.equal(ran.status, "complete"); assert.equal(f.calls.length, 1); assert.equal(ran.receipt!.usage.totalTokens, 26); assert.equal(ran.costs, "not-measured");
    assert.equal(f.calls[0], modelAttempt({ ...generationModel(f.cfg), ...input.model }, input.prompt).body); assert.deepEqual(fs.readFileSync(ledgerPath), ledger);
    await assert.rejects(() => runGeneration(f.cfg, plan.runId, plan.inputHash));
    const materialized = await materializeGeneration(f.cfg, plan.runId, plan.inputHash, "a".repeat(32)), saved = readCandidateBundle(f.cfg.output, materialized.bundleId);
    assert.equal(saved.bundle.version, 2); assert.equal(saved.bundle.origin, "model-draft"); assert.equal(f.calls.length, 1);
    const reviewed = await reviewCandidates(f.cfg, { bundleId: materialized.bundleId, expectedHash: materialized.planHash, decision: "accept", note: "合成独立检查，模型不接受知识", operationId: "b".repeat(32) });
    assert.deepEqual(fs.readFileSync(ledgerPath), ledger);
    const command = { version: 1, projectId: projectIdentity(f.cfg), kind, bundleId: materialized.bundleId, planHash: materialized.planHash, reviewHash: reviewed.reviewHash, operationId: "c".repeat(32) };
    await importCandidates(f.cfg, command); const native = kind === "knowledge" ? loadKnowledgeLedger(f.cfg) : loadExperiences(f.cfg), row = native.revisions[0]!;
    assert.equal(row.origin, "model"); assert.equal(row.decision, "candidate");
    await (kind === "knowledge" ? reviewKnowledge : reviewExperience)(f.index, f.cfg, { id: row.id, revision: 1, decision: "accept", note: "合成原生独立人审" });
    assert.equal(candidateImportStatus(f.cfg, command.operationId).laterRevisions, true); await importCandidates(f.cfg, command); await materializeGeneration(f.cfg, plan.runId, plan.inputHash, "a".repeat(32)); assert.equal(f.calls.length, 1); assert.deepEqual(snapshot(f.cfg.root), source);
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
}, kind));
test("5b3显式开关/HTTP模型/硬预算/提供器/未知Gold和非法引用先拒绝", () => fixture(async f => {
    for (const memoryEvolution of [{ enabled: true, allowGeneration: true }, { enabled: true, maintenanceGeneration: { modelId: "maintenance" } }]) assert.throws(() => parseProjectConfig({ ...f.cfg, memoryEvolution }));
    assert.throws(() => parseProjectConfig({ ...f.cfg, models: { maintenance: { type: "command", command: "anything", args: [], timeoutMs: 1000 } } }));
    assert.throws(() => parseProjectConfig({ ...f.cfg, models: { maintenance: { ...generationModel(f.cfg), maxRetries: 1 } } }));
    await assert.rejects(() => planGeneration(f.cfg, { ...f.request, Gold: "never-send" }));
    await assert.rejects(() => planGeneration(f.cfg, { ...f.request, providerHash: "0".repeat(64) }));
    await assert.rejects(() => planGeneration(f.cfg, { ...f.request, budget: { ...f.request.budget, maxBodyBytes: 1 } }));
    await assert.rejects(() => planGeneration(f.cfg, { ...f.request, selection: { ...f.request.selection, evidenceReferences: ["F:other/private.ts"] } }));
    assert.equal(f.calls.length, 0); assert.equal(fs.existsSync(path.join(f.cfg.output, "evolution/generation-runs")), false);
}));
test("5b3真实序列化预算边界、无usage未知，不从字节估token", () => fixture(async f => {
    const initial = await planGeneration(f.cfg, f.request), run = readGeneration(f.cfg.output, initial.runId), { prompt } = run.input;
    const expected = modelAttempt({ ...generationModel(f.cfg), ...run.input.model }, prompt);
    // budget在prompt中仅maxDrafts参与；其余限额改变不改变实际body。
    const exact = { ...f.request, budget: { ...f.request.budget, maxInputBytes: expected.inputBytes, maxBodyBytes: expected.bodyBytes, maxTotalBodyBytes: expected.bodyBytes } };
    const p = await planGeneration(f.cfg, exact); f.output.usage = undefined; await runGeneration(f.cfg, p.runId, p.inputHash);
    assert.equal(readGeneration(f.cfg.output, p.runId).receipt!.usage.totalTokens, null);
    await assert.rejects(() => planGeneration(f.cfg, { ...exact, budget: { ...exact.budget, maxBodyBytes: expected.bodyBytes - 1 } })); assert.equal(f.calls.length, 1);
}));
test("5b3HTTP失败一次消耗、日志无错误正文、run不可重放；inspect只读", () => fixture(async f => {
    for (const status of [401, 403, 429, 503]) {
        const p = await planGeneration(f.cfg, f.request); f.output.status = status; await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash));
        const run = readGeneration(f.cfg.output, p.runId); assert.equal(run.status, "failed"); assert.equal(run.requestCount, 1); assert.equal(run.receipt!.httpStatus, status);
        await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash)); const before = snapshot(f.cfg.output); await inspectGeneration(f.cfg, p.runId); assert.deepEqual(snapshot(f.cfg.output), before);
        assert.ok(!JSON.stringify(run).includes("SYNTHETIC_PRIVATE_ERROR"));
    }
    assert.equal(f.calls.length, 4);
}));
test("5b3输出非法草稿只本地失败，伪造human/工具/未读/场景规则拒绝且不再请求", () => fixture(async f => {
    const original = JSON.parse(f.output.text).entries[0];
    for (const text of ["not-json", JSON.stringify({ entries: [{ ...original, origin: "human" }] }), JSON.stringify({ entries: [{ ...original, evidence: ["F:root/other.ts"] }] }), JSON.stringify({ entries: [{ ...original, scenarioRule: { version: 1, mode: "scope-only" } }] }), '{"entries":[],"entries":[{}]}']) {
        f.output.text = text; const p = await generate(f), before = f.calls.length;
        await assert.rejects(() => materializeGeneration(f.cfg, p.runId, p.inputHash, String(before).repeat(32)));
        assert.equal(inspectMaterializations(f.cfg.output, p.runId)[0]!.status, "failed"); assert.equal(f.calls.length, before);
    }
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
}));
test("5b3发送前与响应后来源漂移都拒绝；已发请求保留、不自动导入", () => fixture(async f => {
    const source = path.join(f.cfg.root, "app.ts"), bytes = fs.readFileSync(source), p = await planGeneration(f.cfg, f.request);
    await assert.rejects(() => runGeneration(f.cfg, p.runId, p.inputHash, { point: phase => { if (phase === "before-request") fs.writeFileSync(source, "changed before request"); } }));
    assert.equal(f.calls.length, 0); assert.equal(readGeneration(f.cfg.output, p.runId).requestCount, 0); fs.writeFileSync(source, bytes);
    const q = await planGeneration(f.cfg, f.request); f.output.afterRequest = () => fs.writeFileSync(source, "changed after request");
    await assert.rejects(() => runGeneration(f.cfg, q.runId, q.inputHash)); const saved = readGeneration(f.cfg.output, q.runId);
    assert.equal(saved.requestCount, 1); assert.equal(saved.receipt!.status, "completed"); assert.equal(saved.status, "failed");
    await assert.rejects(() => materializeGeneration(f.cfg, q.runId, q.inputHash, "a".repeat(32))); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
}));
test("5b3取消与run/attempt中断不重放，失联回执保持unknown", () => fixture(async f => {
    const p = await planGeneration(f.cfg, f.request), controller = new AbortController(); f.output.afterRequest = () => controller.abort();
    await assert.rejects(() => withCancellation(controller.signal, () => runGeneration(f.cfg, p.runId, p.inputHash))); assert.equal(readGeneration(f.cfg.output, p.runId).status, "interrupted");
    f.output.afterRequest = undefined; const q = await generate(f), dir = path.join(f.cfg.output, generationDirectory(q.runId)), preserved = path.join(f.base, "preserved"); fs.mkdirSync(preserved);
    for (const name of ["request-receipt.json", "output-text.json", "result.json"]) fs.renameSync(path.join(dir, name), path.join(preserved, name));
    const saved = readGeneration(f.cfg.output, q.runId); assert.equal(saved.status, "outcome-unknown"); assert.equal(saved.missingReceipt, true);
    const count = f.calls.length; await assert.rejects(() => runGeneration(f.cfg, q.runId, q.inputHash)); assert.equal(f.calls.length, count);
}));
test("5b3materialize发布后失联恢复不请求、旧审核保留；预算日志和链接篡改拒绝", () => fixture(async f => {
    const p = await generate(f), op = "a".repeat(32);
    await assert.rejects(() => materializeGeneration(f.cfg, p.runId, p.inputHash, op, { point: phase => { if (phase === "after-bundle") throw new Error("synthetic lost result"); } }));
    const m = await materializeGeneration(f.cfg, p.runId, p.inputHash, op);
    const review = await reviewCandidates(f.cfg, { bundleId: m.bundleId, expectedHash: m.planHash, decision: "reject", note: "合成独立拒绝", operationId: "b".repeat(32) });
    await materializeGeneration(f.cfg, p.runId, p.inputHash, op); assert.equal(readCandidateBundle(f.cfg.output, op).review!.reviewHash, review.reviewHash); assert.equal(f.calls.length, 1);
    const file = path.join(f.cfg.output, generationDirectory(p.runId), "request-attempt.json"), bytes = fs.readFileSync(file), raw = JSON.parse(bytes.toString()); raw.data.bodyBytes++; fs.writeFileSync(file, JSON.stringify(raw)); assert.throws(() => readGeneration(f.cfg.output, p.runId)); fs.writeFileSync(file, bytes);
    const link = path.join(f.base, "linked.json"); fs.linkSync(file, link); assert.throws(() => readGeneration(f.cfg.output, p.runId));
}));
test("5b3生成→候选→导入的备份来源闭包可恢复，缺原生成记录阻断", () => fixture(async f => {
    const p = await generate(f), m = await materializeGeneration(f.cfg, p.runId, p.inputHash, "a".repeat(32));
    const reviewed = await reviewCandidates(f.cfg, { bundleId: m.bundleId, expectedHash: m.planHash, decision: "accept", note: "合成检查", operationId: "b".repeat(32) });
    const command = { version: 1, projectId: projectIdentity(f.cfg), kind: "knowledge", bundleId: m.bundleId, planHash: m.planHash, reviewHash: reviewed.reviewHash, operationId: "c".repeat(32) };
    await importCandidates(f.cfg, command); assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
    const bp = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "after-bp") }), backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "after-backup") });
    const rp = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    assert.equal(candidateImportStatus({ ...f.cfg, output: restored.directory }, command.operationId).status, "committed");
    const file = path.join(f.cfg.output, generationDirectory(p.runId), "result.json"); fs.renameSync(file, path.join(f.base, "preserved-result.json")); assert.equal(inspectProjectStorage(f.cfg).closure.complete, false); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1);
    for (const args of [["evolution-generation-run", "--config", f.config], ["evolution-generation-inspect", "--config", f.config, "--id", p.runId, "--output", f.base], ["evolution-generation-provider", "--config", f.config, "--config", f.config]]) await assert.rejects(() => projectMain(args));
}));
test("5b3凭证仅执行读取、不写日志；缺凭证零attempt，artifact正文不发送", () => fixture(async f => {
    const ai = generationModel(f.cfg); ai.apiKeyEnv = "SYNTHETIC_GENERATION_TEST_KEY";
    const cfg = { ...f.cfg, models: { ...f.cfg.models, maintenance: ai } };
    const artifact = path.join(cfg.output, "audits", "generation-test", "report.json"); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, '{"private":"SYNTHETIC_ARTIFACT_BODY_NEVER_SEND"}');
    recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "合成事件摘要", outcome: "not-validated", evidence: ["F:root/app.ts"] }]);
    const event = loadEvents(cfg).find(e => e.kind === "audit")!, request = { ...f.request, providerHash: generationProviderHash(cfg), selection: { ...f.request.selection, eventReferences: [event.id] } };
    const absent = await planGeneration(cfg, request); assert.equal(f.calls.length, 0); await assert.rejects(() => runGeneration(cfg, absent.runId, absent.inputHash)); assert.equal(readGeneration(cfg.output, absent.runId).requestCount, 0);
    process.env.SYNTHETIC_GENERATION_TEST_KEY = "synthetic-secret-not-a-real-key";
    try {
        const p = await planGeneration(cfg, request); await runGeneration(cfg, p.runId, p.inputHash); assert.equal(f.calls.length, 1);
        assert.ok(!f.calls[0]!.includes("SYNTHETIC_ARTIFACT_BODY_NEVER_SEND")); assert.ok(!f.calls[0]!.includes("synthetic-secret-not-a-real-key"));
        const dir = path.join(cfg.output, generationDirectory(p.runId)); for (const name of fs.readdirSync(dir)) assert.ok(!fs.readFileSync(path.join(dir, name), "utf8").includes("synthetic-secret-not-a-real-key"));
    } finally { delete process.env.SYNTHETIC_GENERATION_TEST_KEY; }
}));
test("5b3检索规范漂移拒绝run；非法UTF8/response预算和输出预算保留真实一次请求", () => fixture(async f => {
    const policy = path.join(f.base, "retrieval-policy.md"); fs.writeFileSync(policy, "合成检索规范"); const cfg = { ...f.cfg, policies: { ...f.cfg.policies, retrieval: policy } };
    const p = await planGeneration(cfg, f.request); fs.writeFileSync(policy, "显式改变规范"); await assert.rejects(() => runGeneration(cfg, p.runId, p.inputHash)); assert.equal(f.calls.length, 0);
    for (const key of ["maxResponseBytes", "maxOutputTextBytes"] as const) {
        const q = await planGeneration(f.cfg, { ...f.request, budget: { ...f.request.budget, [key]: 1 } }); await assert.rejects(() => runGeneration(f.cfg, q.runId, q.inputHash));
        const run = readGeneration(f.cfg.output, q.runId); assert.equal(run.status, "failed"); assert.equal(run.requestCount, 1); assert.equal(run.receipt!.error, key === "maxResponseBytes" ? "response-budget" : "output-budget");
    }
}));
test("5c1只读工作区与报告：原生来源、分页、当前性、失败、导出和HTTP边界", async t => fixture(async f => {
    const p = await generate(f), materialized = await materializeGeneration(f.cfg, p.runId, p.inputHash, "a".repeat(32));
    const review = await reviewCandidates(f.cfg, { bundleId: materialized.bundleId, expectedHash: materialized.planHash, decision: "accept", note: "合成独立检查", operationId: "b".repeat(32) });
    const command = { version: 1, projectId: projectIdentity(f.cfg), kind: "knowledge", bundleId: materialized.bundleId, planHash: materialized.planHash, reviewHash: review.reviewHash, operationId: "c".repeat(32) };
    const cfg = { ...f.cfg, web: { ...WEB_DEFAULTS, enabled: true, maxReadBytes: 256000000 } }, query = new ProjectQueryService(cfg);
    const data = (value: import("./web-types").QueryEnvelope) => value.data as Record<string, unknown>;
    await t.test("只读列表与分段正文保留model来源、独立检查，输出与源码字节不变", async () => {
        const before = snapshot(f.cfg.output), source = snapshot(f.cfg.root), count = f.calls.length;
        const list = data(await query.query("generation-runs")); assert.equal((list.items as unknown[]).length, 1); assert.ok(!JSON.stringify(list).includes("entries"));
        const bundle = data(await query.query("candidate-bundle", { id: materialized.bundleId })); assert.equal(bundle.origin, "model-draft"); assert.equal(bundle.status, "approved-for-candidate-import");
        for (const section of ["requests", "input", "prompt", "output", "evidence", "materializations"]) assert.ok(data(await query.query("generation-run", { id: p.runId, section })).items);
        assert.deepEqual(snapshot(f.cfg.output), before); assert.deepEqual(snapshot(f.cfg.root), source); assert.equal(f.calls.length, count);
    });
    await t.test("报告默认不含完整草稿/prompt/输出，明确includeBodies才返回", async () => {
        const report = data(await query.query("memory-closure-report", { bundleIds: materialized.bundleId, format: "markdown" }));
        const saved = report.report as Record<string, unknown>; assert.equal(saved.informationRetention, "not-measured"); assert.ok(!JSON.stringify(saved).includes("最小值为2。")); assert.ok(!JSON.stringify(saved).includes('"prompt":')); assert.ok(!JSON.stringify(saved).includes(f.cfg.root));
        assert.ok(String(report.markdown).includes("未评审"));
        const full = data(await query.query("memory-closure-report", { bundleIds: materialized.bundleId, includeBodies: "true" })); assert.ok(JSON.stringify(full.report).includes("最小值为2。"));
        assert.notEqual(full.reportHash, report.reportHash);
    });
    await t.test("同查询分页绑定全部保存文件，变更后旧游标拒绝", async () => {
        const first = await query.query("generation-run", { id: p.runId, section: "evidence", limit: "1" });
        // F只有一条；候选证据只有一条时无下一页。改用报告外部游标也不能跨资源。
        assert.equal(first.coverage.total, 1);
        await assert.rejects(() => query.query("generation-run", { id: p.runId, section: "evidence", cursor: "tampered", limit: "1" }));
        const file = path.join(f.cfg.output, generationDirectory(p.runId), "result.json"), bytes = fs.readFileSync(file);
        try { await assert.rejects(() => query.query("generation-runs", {}, { beforeVerify: () => fs.writeFileSync(file, bytes.toString() + "\n") })); } finally { fs.writeFileSync(file, bytes); }
    });
    await t.test("源码过期仍显示历史完成，当前性stale独立标示且无重跑", async () => {
        const source = path.join(f.cfg.root, "app.ts"), bytes = fs.readFileSync(source), count = f.calls.length; fs.writeFileSync(source, "explicit stale\n");
        try { const value = data(await query.query("generation-run", { id: p.runId })); assert.equal(value.status, "complete"); assert.equal(value.freshness, "stale"); assert.equal(f.calls.length, count); } finally { fs.writeFileSync(source, bytes); }
    });
    await t.test("导入后原生candidate与后来accepted分别显示，无额外网络", async () => {
        await importCandidates(f.cfg, command); let native = loadKnowledgeLedger(f.cfg); const row = native.revisions[0]!;
        const initial = data(await query.query("candidate-import", { id: command.operationId })); assert.equal(initial.status, "committed"); assert.equal((initial.nativeReview as { decision: string }[])[0]!.decision, "candidate");
        await reviewKnowledge(f.index, f.cfg, { id: row.id, revision: 1, decision: "accept", note: "合成后续原生人审" }); native = loadKnowledgeLedger(f.cfg);
        const after = data(await query.query("candidate-import", { id: command.operationId })); assert.equal(after.laterRevisions, true); assert.equal((after.nativeReview as { decision: string; scenario: string }[])[0]!.decision, "accepted"); assert.equal((after.nativeReview as { scenario: string }[])[0]!.scenario, "not-evaluated-no-task"); assert.equal(native.revisions.length, 2);
        const report = data(await query.query("memory-closure-report", { operationIds: command.operationId })); assert.equal(((report.report as { imports: { status: string }[] }).imports)[0]!.status, "committed");
    });
    await t.test("未选导入不猜测，混合缺失操作单独not-started", async () => {
        const r = data(await query.query("memory-closure-report", { bundleIds: materialized.bundleId, operationIds: command.operationId + "," + "d".repeat(32) })).report as { imports: { status: string }[]; coverage: { unselectedImports: string } };
        assert.deepEqual(r.imports.map(i => i.status), ["committed", "not-started"]); assert.equal(r.coverage.unselectedImports, "not-enumerated");
    });
    await t.test("越界/重复/未知ID参数、隐式全库报告、非法正文开关拒绝", async () => {
        for (const [route, params] of [["generation-run", { id: "../secret" }], ["candidate-bundle", { id: materialized.bundleId, section: "execute" }], ["memory-closure-report", {}], ["memory-closure-report", { bundleIds: materialized.bundleId, includeBodies: "yes" }], ["memory-closure-report", { bundleIds: materialized.bundleId + "," + materialized.bundleId }], ["candidate-import", { id: command.operationId, root: f.cfg.root }]] as [string, Record<string, string>][]) await assert.rejects(() => query.query(route, params));
    });
    await t.test("父读取预算不足必须拒绝，不能吞成stale成功；响应预算也独立执行", async () => {
        const tight = new ProjectQueryService({ ...cfg, web: { ...cfg.web, maxReadBytes: 10000 } }); await assert.rejects(() => tight.query("memory-closure-report", { operationIds: command.operationId, includeBodies: "true" }));
        const responseLimited = new ProjectQueryService({ ...cfg, web: { ...cfg.web, maxQueryBytes: 4096 } }); await assert.rejects(() => responseLimited.query("memory-closure-report", { operationIds: command.operationId, includeBodies: "true", format: "markdown" }));
    });
    await t.test("原生触发内部预算异常传播为413，不成为stale成功", async sub => {
        const snapshot = new QuerySnapshot(cfg); await snapshot.initialize(); const read = new WorkflowRead(snapshot); read.run(p.runId);
        sub.mock.method(TriggerReadBudget.prototype, "charge", () => { throw new Error("trigger-read-budget"); });
        await assert.rejects(() => read.freshness("run", p.runId), error => error instanceof QueryError && error.status === 413);
    });
    await t.test("来源损坏和hardlink明确拒绝，不补写材料", async () => {
        const file = path.join(f.cfg.output, candidateDirectory(materialized.bundleId), "bundle.json"), bytes = fs.readFileSync(file), link = path.join(f.base, "linked.json"); fs.linkSync(file, link);
        try { await assert.rejects(() => query.query("candidate-bundle", { id: materialized.bundleId })); } finally { fs.unlinkSync(link); }
        fs.writeFileSync(file, "{}"); const before = snapshot(f.cfg.output);
        try { await assert.rejects(() => query.query("candidate-bundles")); assert.deepEqual(snapshot(f.cfg.output), before); } finally { fs.writeFileSync(file, bytes); }
    });
    await t.test("run无receipt保持结果未知，失败和未完成都可只读查看", async () => {
        const second = await planGeneration(f.cfg, f.request); f.output.status = 403; await assert.rejects(() => runGeneration(f.cfg, second.runId, second.inputHash));
        const failed = data(await query.query("generation-run", { id: second.runId })); assert.equal(failed.status, "failed"); assert.equal(failed.requestCount, 1);
        const dir = path.join(f.cfg.output, generationDirectory(second.runId)), preserved = path.join(f.base, "missing-receipt"); fs.mkdirSync(preserved);
        for (const name of ["request-receipt.json", "failure.json"]) fs.renameSync(path.join(dir, name), path.join(preserved, name));
        const count = f.calls.length, before = snapshot(f.cfg.output), unknown = data(await query.query("generation-run", { id: second.runId })); assert.equal(unknown.status, "outcome-unknown"); assert.equal(unknown.missingReceipt, true); assert.equal(f.calls.length, count); assert.deepEqual(snapshot(f.cfg.output), before);
        const page = await query.query("generation-runs", { limit: "1" }); assert.ok(page.nextCursor);
        const next = await query.query("generation-runs", { limit: "1", cursor: page.nextCursor! }); assert.equal(next.coverage.returned, 1);
        fs.writeFileSync(path.join(dir, "failure.json"), fs.readFileSync(path.join(preserved, "failure.json")));
        await assert.rejects(() => query.query("generation-runs", { limit: "1", cursor: page.nextCursor! }));
        fs.renameSync(path.join(preserved, "request-receipt.json"), path.join(dir, "request-receipt.json"));
    });
    await t.test("HTTP只读路由要求会话、Origin，POST不能执行生成或导入", async () => {
        const tokenName = "WORKFLOW_READ_SYNTHETIC_TOKEN", token = "synthetic-workflow-token-at-least-32-chars"; process.env[tokenName] = token;
        const serverCfg = parseProjectConfig({ ...cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: tokenName }, web: { enabled: true } });
        let executed = 0; const service = await startProjectServer(serverCfg, async () => { executed++; throw new Error("unexpected execution"); });
        const origin = `http://127.0.0.1:${(service.server.address() as import("node:net").AddressInfo).port}`;
        const request = async (route: string, method: "GET" | "POST" = "GET", cookie?: string, foreign = false, body?: string) => { const response = await httpRequest(origin + route, { method, headers: { Origin: foreign ? "http://evil.invalid" : origin, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body }); return { code: response.statusCode, headers: response.headers, text: await response.body.text() }; };
        try {
            assert.equal((await request("/ui-api/v1/generation-runs")).code, 401);
            const login = await request("/ui-api/v1/session", "POST", undefined, false, JSON.stringify({ token })); assert.equal(login.code, 201); const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
            const before = snapshot(f.cfg.output); assert.equal((await request("/ui-api/v1/candidate-import?id=" + command.operationId, "GET", cookie)).code, 200);
            assert.equal((await request("/ui-api/v1/generation-runs", "GET", cookie, true)).code, 403);
            assert.notEqual((await request("/ui-api/v1/generation-run?id=" + p.runId, "POST", cookie, false, "{}")).code, 200);
            assert.equal((await request("/ui-api/v1/generation-run?id=" + p.runId + "&id=" + p.runId, "GET", cookie)).code, 400);
            assert.deepEqual(snapshot(f.cfg.output), before); assert.equal(executed, 0);
        } finally { await service.close(); delete process.env[tokenName]; }
    });
    await t.test("human候选检查与X未提交和K已提交分别呈现，不把跨账本变为整体成功", async () => {
        const human = await planCandidates(f.cfg, { ...f.request.selection, drafts: [{ kind: "rule", title: "人类完整草稿", statement: "明确的人类候选，待确认", evidence: ["F:root/app.ts"], uncertainties: ["合成材料"] }] });
        await reviewCandidates(f.cfg, { bundleId: human.bundleId, expectedHash: human.planHash, decision: "reject", note: "合成拒绝不影响其他候选", operationId: "e".repeat(32) });
        const value = data(await query.query("candidate-bundle", { id: human.bundleId, section: "review" })); assert.equal(value.origin, "human-draft"); assert.equal(value.status, "rejected");
        const event = loadEvents(f.cfg).find(e => e.kind === "commit" && e.source === `C:root:${f.index.repositories[0]!.head}`)!;
        const refs = ["F:root/app.ts", event.source], xPlan = await planCandidates(f.cfg, { ...f.request.selection, kind: "experience", evidenceReferences: refs, eventReferences: [event.id], drafts: [{ title: "合成X未提交", problem: "边界", conditions: ["合成"], solution: "核对", contraindications: ["未验证业务"], repositories: ["root"], sourceEvents: [event.id], evidence: refs }] });
        const approved = await reviewCandidates(f.cfg, { bundleId: xPlan.bundleId, expectedHash: xPlan.planHash, decision: "accept", note: "合成独立检查", operationId: "f".repeat(32) });
        const x = { version: 1, projectId: projectIdentity(f.cfg), kind: "experience", bundleId: xPlan.bundleId, planHash: xPlan.planHash, reviewHash: approved.reviewHash, operationId: "d".repeat(32) };
        await assert.rejects(() => importCandidates(f.cfg, x, { point: stage => { if (stage === "prepared") throw new Error("synthetic stop before X commit"); } }));
        const count = f.calls.length, before = snapshot(f.cfg.output), report = data(await query.query("memory-closure-report", { bundleIds: human.bundleId, operationIds: command.operationId + "," + x.operationId })).report as { imports: { kind: string; status: string }[]; candidates: { origin: string; review: { decision: string } }[] };
        assert.deepEqual(report.imports.map(i => [i.kind, i.status]), [["knowledge", "committed"], ["experience", "prepared-not-committed"]]);
        assert.ok(report.candidates.some(c => c.origin === "human-draft" && c.review.decision === "reject")); assert.equal(f.calls.length, count); assert.deepEqual(snapshot(f.cfg.output), before);
    });
    await t.test("索引缺失可读保存材料，报告原生来源当前性保持null", async () => {
        const file = path.join(f.cfg.output, "index.json"), previous = path.join(f.base, "preserved-index.json"); fs.renameSync(file, previous);
        try { const report = data(await query.query("memory-closure-report", { operationIds: command.operationId })).report as { sourceFreshness: string; imports: { nativeReview: { sourceCurrent: null }[] }[] }; assert.equal(report.sourceFreshness, "not-built"); assert.equal(report.imports[0]!.nativeReview[0]!.sourceCurrent, null); } finally { fs.renameSync(previous, file); }
    });
    await t.test("查询任务取消不能被当前性检查吞成stale成功", async () => {
        const controller = new AbortController();
        await assert.rejects(() => withCancellation(controller.signal, () => query.query("generation-run", { id: p.runId }, { beforeVerify: () => controller.abort() })));
    });
}));
