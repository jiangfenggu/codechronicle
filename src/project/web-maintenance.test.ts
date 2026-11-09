/** 整理 Web 入口实际验收：原生计划/批准/D 回执，失败和恢复均保留真实临时资料；没有外部服务。 */
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { startProjectServer } from "./server";
import { JobError } from "./job-store";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, loadKnowledgeLedger } from "./domain-store";
import { bindExperience, saveExperiences, loadExperiences } from "./experience-store";
import { appendEvents } from "./events";
import { projectIdentity } from "./identity";
import { hash, withProjectLock } from "./paths";
import { parseScenarioRule } from "./scenario-rules";
import { planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { loadMaintenanceProposal } from "./maintenance-store";
import { WebGovernance } from "./web-governance";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig, ProjectIndex, MaintenanceProposalView } from "./types";
import type { WebMaintenanceReview, WebMaintenanceApply } from "./maintenance-command-types";
import { parseWebMaintenanceApply, parseWebMaintenanceReview } from "./maintenance-command-validation";
interface Fixture {
    cfg: ProjectConfig;
    index: ProjectIndex;
    base: string;
    proposal: MaintenanceProposalView;
    kind: "knowledge" | "experience";
}
async function fixture(action: (f: Fixture) => Promise<void>, kind: "knowledge" | "experience" = "knowledge") {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-maintenance-test-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "rule.ts"), "export const min=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "out"), server: { host: "127.0.0.1", port: 0, tokenEnv: "SYNTHETIC_UNUSED_TOKEN" }, web: { enabled: true, allowReview: true, allowApply: true }, memoryGovernance: { maintenance: { enabled: true } } }), index = await buildProjectIndex(cfg);
        const evidence = ["F:root/rule.ts"], scenarioRule = parseScenarioRule({ version: 1, mode: "scope-only" }), common = { revision: 1, decision: "accepted" as const, origin: "human" as const, rationale: "明确为合成测试材料", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" as const, scenarioRule };
        if (kind === "knowledge")
            saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: ["a", "b"].map(letter => ({ ...common, id: letter.repeat(24), kind: "rule", title: "合成规则 " + letter, statement: "最小值为1。", evidence, anchors: bindEvidence(index, evidence), uncertainties: [] })) });
        else {
            const file = path.join(cfg.output, "reports/synthetic.txt");
            fs.mkdirSync(path.dirname(file), { recursive: true });
            fs.writeFileSync(file, "synthetic audit");
            const event = appendEvents(cfg, [{ kind: "audit", repositories: ["root"], source: "reports/synthetic.txt", occurredAt: common.createdAt, summary: "测试最小值", outcome: "reviewed-not-validation", evidence, artifact: { path: "reports/synthetic.txt", hash: hash("synthetic audit") } }])[0]!;
            const revisions = ["a", "b"].map(letter => { const draft = { title: "合成经验 " + letter, problem: "边界", conditions: ["仅当前测试"], solution: "核对最小值", contraindications: ["非真实业务结论"], repositories: ["root"], sourceEvents: [event.id], evidence, lifecycle: common.lifecycle, scenarioRule }; return { ...draft, ...common, id: letter.repeat(24), project: projectIdentity(cfg), ...bindExperience(draft, index, cfg) }; });
            saveExperiences(cfg, { version: 2, appliedOperations: [], revisions });
        }
        const proposal = (await planMemoryMaintenance(index, cfg, { kind })).proposals.find(row => row.latest.plan.action === "exact-duplicate")!;
        assert.ok(proposal);
        await action({ cfg, index, base, proposal, kind });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-maintenance-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const review = (f: Fixture, decision: "accept" | "reject" | "revise" = "accept"): WebMaintenanceReview => ({ requestId: randomUUID(), id: f.proposal.proposal.id, revision: f.proposal.latest.revision, planHash: f.proposal.latest.planHash, decision, note: "核对完整原生计划、来源与影响" });
const ledger = (f: Fixture) => f.kind === "knowledge" ? loadKnowledgeLedger(f.cfg) : loadExperiences(f.cfg);
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const file = path.join(row.parentPath, row.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function approve(f: Fixture, g = new WebGovernance(f.cfg)): Promise<WebMaintenanceApply> { const result = await g.reviewMaintenance(review(f)); assert.equal(result.authority, "committed"); const output = result.maintenance!; assert.equal(output.type, "maintenance-review"); return { requestId: randomUUID(), kind: f.kind, id: f.proposal.proposal.id, revision: f.proposal.latest.revision, planHash: f.proposal.latest.planHash, approvalHash: output.approvalHash!, operationId: randomUUID().replaceAll("-", "") }; }
for (const kind of ["knowledge", "experience"] as const)
    test(`${kind} 批准不应用，独立 D 应用保留历史与回执，同 ID 只读`, () => fixture(async (f) => {
        const g = new WebGovernance(f.cfg), original = structuredClone(ledger(f)), input = await approve(f, g);
        assert.deepEqual(ledger(f), original);
        const applied = await g.applyMaintenance(input);
        assert.equal(applied.authority, "committed");
        assert.equal(applied.maintenance?.type, "maintenance-apply");
        assert.equal(ledger(f).appliedOperations!.length, 1);
        assert.deepEqual(ledger(f).revisions.slice(0, 2), original.revisions);
        const before = snapshot(f.cfg.output);
        assert.deepEqual(await g.applyMaintenance(input), applied);
        assert.equal(g.inspect(input.requestId).authority, "committed");
        assert.deepEqual(snapshot(f.cfg.output), before);
        f.cfg.web!.allowApply = false;
        assert.equal(g.inspect(input.requestId).authority, "committed");
        await assert.rejects(() => g.applyMaintenance({ ...input, requestId: randomUUID() }));
    }, kind));
test("独立 review/apply 开关不扩大权限，错误批准/计划和旧修订不写账本", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg);
    f.cfg.web!.allowReview = false;
    await assert.rejects(() => g.reviewMaintenance(review(f)));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "service-commands")), false);
    f.cfg.web!.allowReview = true;
    const input = await approve(f, g), before = structuredClone(ledger(f));
    for (const field of ["planHash", "approvalHash"]) {
        const invalid = { ...input, requestId: randomUUID(), [field]: "0".repeat(64) };
        assert.equal((await g.applyMaintenance(invalid)).authority, "not-committed");
    }
    assert.deepEqual(ledger(f), before);
    f.cfg.web!.allowApply = false;
    await assert.rejects(() => g.applyMaintenance(input));
}));
test("拒绝计划和完整修订保留历史，旧批准不继承新计划", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), reject = await g.reviewMaintenance(review(f, "reject"));
    assert.equal(reject.maintenance?.type, "maintenance-review");
    const revised = await g.reviewMaintenance({ ...review(f, "revise"), draft: f.proposal.latest.plan.proposedDraft });
    assert.equal(revised.authority, "committed");
    assert.equal(revised.maintenance?.revision, 2);
    const proposal = loadMaintenanceProposal(f.cfg, f.proposal.proposal.id)!;
    assert.equal(proposal.reviews.length, 1);
    assert.equal(proposal.revisions.length, 2);
    assert.equal(proposal.reviews[0]!.decision, "reject");
    assert.equal((await g.reviewMaintenance(review(f))).status, "rejected");
    assert.equal(g.inspect(reject.requestId).authority, "committed");
    assert.equal(ledger(f).revisions.length, 2);
}));
test("审核/应用最终来源变更拒绝，CLI 共用项目锁", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-commit")
            fs.appendFileSync(path.join(f.cfg.root, "rule.ts"), "// changed"); } });
    const result = await g.applyMaintenance(input);
    assert.equal(result.status, "rejected");
    assert.equal(ledger(f).revisions.length, 2);
    f.index = await buildProjectIndex(f.cfg);
    await withProjectLock(f.cfg.output, async () => { await assert.rejects(() => reviewMemoryMaintenance(f.index, f.cfg, review(f))); });
}));
test("受理/running 故障没有权威回执时未知，同 requestId 不补执行", () => fixture(async (f) => {
    const input = await approve(f);
    for (const stage of ["accepted", "running"] as const) {
        const request = { ...input, requestId: randomUUID() }, g = new WebGovernance(f.cfg, { atStage: point => { if (point === stage)
                throw new Error("fault"); } });
        await assert.rejects(() => g.applyMaintenance(request));
        const restart = new WebGovernance(f.cfg);
        assert.equal(restart.inspect(request.requestId).status, "outcome-unknown");
        assert.equal((await restart.applyMaintenance(request)).status, "outcome-unknown");
        assert.equal(ledger(f).revisions.length, 2);
    }
}));
test("D 已提交而命令 result 丢失时 GET 核对回执，不写展示；新显式命令保持 operationId 恢复", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-result")
            throw new Error("lost result"); } });
    await assert.rejects(() => g.applyMaintenance(input));
    const count = ledger(f).revisions.length, restart = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
    const observed = restart.inspect(input.requestId);
    assert.equal(observed.authority, "committed");
    assert.equal(observed.journalStatus, "outcome-unknown");
    assert.equal(observed.maintenance?.type === "maintenance-apply" && observed.maintenance.projection, "unknown");
    await restart.applyMaintenance(input);
    assert.deepEqual(snapshot(f.cfg.output), before);
    const restored = await restart.applyMaintenance({ ...input, requestId: randomUUID() });
    assert.equal(restored.maintenance?.type === "maintenance-apply" && restored.maintenance.projection, "complete");
    assert.equal(ledger(f).revisions.length, count);
}));
test("原生提交后故障或投影失败报告 pending，不增加第二份 D 回执", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "after-commit")
            throw new Error("after replace"); } });
    const result = await g.applyMaintenance(input);
    assert.equal(result.authority, "committed");
    assert.equal(result.maintenance?.type === "maintenance-apply" && result.maintenance.projection, "pending");
    const count = ledger(f).revisions.length;
    const restart = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-projection")
            throw new Error("projection"); } });
    const again = await restart.applyMaintenance({ ...input, requestId: randomUUID() });
    assert.equal(again.authority, "committed");
    assert.equal(again.maintenance?.type === "maintenance-apply" && again.maintenance.projection, "pending");
    assert.equal(ledger(f).revisions.length, count);
    assert.equal(ledger(f).appliedOperations!.length, 1);
}));
test("已提交恢复允许过期索引和缺旧提案，GET 与同 ID 不恢复写入", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg);
    await g.applyMaintenance(input);
    fs.appendFileSync(path.join(f.cfg.root, "rule.ts"), "// stale");
    fs.renameSync(path.join(f.cfg.output, "knowledge/maintenance/proposals", input.id + ".json"), path.join(f.base, "proposal.saved.json"));
    const before = snapshot(f.cfg.output);
    assert.equal(g.inspect(input.requestId).authority, "committed");
    await g.applyMaintenance(input);
    assert.deepEqual(snapshot(f.cfg.output), before);
    const retry = await g.applyMaintenance({ ...input, requestId: randomUUID() });
    assert.equal(retry.authority, "committed");
    assert.equal(retry.maintenance?.type === "maintenance-apply" && retry.maintenance.projection, "pending");
}));
test("同 operationId 不同授权冲突，同 requestId 不能切换审核/应用", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), r = review(f);
    await g.reviewMaintenance(r);
    const approved = loadMaintenanceProposal(f.cfg, r.id)!;
    const input: WebMaintenanceApply = { requestId: randomUUID(), kind: f.kind, id: r.id, revision: r.revision, planHash: r.planHash, approvalHash: approved.reviews[0]!.approvalHash, operationId: "c".repeat(32) };
    await assert.rejects(() => g.applyMaintenance({ ...input, requestId: r.requestId }));
    await g.applyMaintenance(input);
    await assert.rejects(() => g.applyMaintenance({ ...input, requestId: randomUUID(), approvalHash: "0".repeat(64) }));
    assert.equal(ledger(f).appliedOperations!.length, 1);
}));
test("审核提交后命令日志丢失仍未知，不凭提案新状态猜测该请求成功", () => fixture(async (f) => {
    const input = review(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-result")
            throw new Error("lost"); } });
    await assert.rejects(() => g.reviewMaintenance(input));
    assert.equal(loadMaintenanceProposal(f.cfg, input.id)!.reviews.length, 1);
    const restart = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
    assert.equal(restart.inspect(input.requestId).status, "outcome-unknown");
    await restart.reviewMaintenance(input);
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("D 回执输出被改写后命令日志不能继续宣称 committed", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg);
    await g.applyMaintenance(input);
    const data = loadKnowledgeLedger(f.cfg);
    data.revisions.at(-1)!.statement += " altered";
    saveKnowledgeLedger(f.cfg, data);
    assert.equal(g.inspect(input.requestId).authority, "unverified");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, false);
}));
test("新旧命令格式共存、备份恢复完整核对，恢复目录只读不重放", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), input = await approve(f, g);
    await g.applyMaintenance(input);
    const report = inspectProjectStorage(f.cfg);
    assert.equal(report.closure.complete, true, JSON.stringify(report.blockers));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const reader = new WebGovernance({ ...f.cfg, output: restored.directory }), before = snapshot(restored.directory);
    assert.equal(reader.inspect(input.requestId).authority, "committed");
    assert.deepEqual(snapshot(restored.directory), before);
}));
test("严格 Web DTO 拒绝伪授权、缺项和不同摘要，原生类型不混入 requestId", () => {
    const r = { requestId: randomUUID(), id: "a".repeat(32), revision: 1, planHash: "b".repeat(64), decision: "accept", note: "test" };
    for (const input of [{ ...r, actor: "admin" }, { ...r, revision: 0 }, { ...r, decision: "accept", draft: {} }, { ...r, decision: "revise" }, { ...r, planHash: "B".repeat(64) }])
        assert.throws(() => parseWebMaintenanceReview(input));
    const a = { requestId: randomUUID(), kind: "knowledge", id: r.id, revision: 1, planHash: r.planHash, approvalHash: "c".repeat(64), operationId: "d".repeat(32) };
    assert.equal(parseWebMaintenanceApply(a).operationId, a.operationId);
    for (const input of [{ ...a, force: true }, { ...a, operationId: randomUUID() }, { ...a, approvalHash: null }, { ...a, kind: "K" }])
        assert.throws(() => parseWebMaintenanceApply(input));
});
test("v1/v2 命令使用同一 requestId 命名空间且同 ID 不同 note 冲突", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), r = review(f);
    await g.reviewMaintenance(r);
    await assert.rejects(() => g.reviewMaintenance({ ...r, note: "different" }), (e: JobError) => e.code === "command-request-conflict");
    const row = loadKnowledgeLedger(f.cfg).revisions[0]!;
    await assert.rejects(() => g.review({ requestId: r.requestId, kind: "knowledge", id: row.id, revision: row.revision, recordHash: hash(JSON.stringify(row)), decision: "accept", note: "different kind" }));
    const memory = await g.review({ requestId: randomUUID(), kind: "knowledge", id: row.id, revision: row.revision, recordHash: hash(JSON.stringify(row)), decision: "reject", note: "v1 remains supported" });
    assert.equal(memory.commandType, "memory-review");
    assert.equal(memory.authority, "committed");
    assert.equal(g.inspect(r.requestId).authority, "committed");
}));
test("应用前权限关闭或提案变化拒绝，不让已受理状态绕过授权", () => fixture(async (f) => {
    const input = await approve(f), g = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-commit")
            f.cfg.web!.allowApply = false; } });
    assert.equal((await g.applyMaintenance(input)).status, "rejected");
    assert.equal(ledger(f).revisions.length, 2);
    f.cfg.web!.allowApply = true;
    const changed = new WebGovernance(f.cfg, { atStage: stage => { if (stage === "before-commit")
            fs.appendFileSync(path.join(f.cfg.output, "knowledge/maintenance/proposals", input.id + ".json"), " "); } });
    assert.equal((await changed.applyMaintenance({ ...input, requestId: randomUUID() })).status, "rejected");
    assert.equal(ledger(f).appliedOperations!.length, 0);
}));
test("审批/回执或命令 v2 被篡改时只读拒绝，原日志不被修补", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), r = review(f);
    await g.reviewMaintenance(r);
    const file = path.join(f.cfg.output, "service-commands", r.requestId, "result.json"), bytes = fs.readFileSync(file), raw = JSON.parse(bytes.toString());
    raw.outcome.revision = 99;
    fs.writeFileSync(file, JSON.stringify(raw));
    assert.throws(() => new WebGovernance(f.cfg).inspect(r.requestId));
    fs.writeFileSync(file, bytes);
    const p = path.join(f.cfg.output, "knowledge/maintenance/proposals", r.id + ".json"), proposal = JSON.parse(fs.readFileSync(p, "utf8"));
    proposal.reviews[0].note = "tampered";
    fs.writeFileSync(p, JSON.stringify(proposal));
    assert.equal(new WebGovernance(f.cfg).inspect(r.requestId).authority, "unverified");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, false);
}));
test("同 ID 并发只审核一次，D 同 operationId 不同命令也不重复提交", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), r = review(f), results = await Promise.allSettled([g.reviewMaintenance(r), g.reviewMaintenance(r)]);
    assert.ok(results.some(row => row.status === "fulfilled"));
    assert.equal(loadMaintenanceProposal(f.cfg, r.id)!.reviews.length, 1);
    const proposal = loadMaintenanceProposal(f.cfg, r.id)!, input = { requestId: randomUUID(), kind: f.kind, id: r.id, revision: r.revision, planHash: r.planHash, approvalHash: proposal.reviews[0]!.approvalHash, operationId: randomUUID().replaceAll("-", "") };
    const runs = await Promise.allSettled([g.applyMaintenance(input), g.applyMaintenance({ ...input, requestId: randomUUID() })]);
    assert.ok(runs.some(row => row.status === "fulfilled"));
    assert.equal(ledger(f).appliedOperations!.length, 1);
}));
test("HTTP 整理审核/应用隔离开关及 CSRF，旧 Bearer 不新增治理动作", () => fixture(async (f) => {
    const name = f.cfg.server!.tokenEnv, old = process.env[name];
    process.env[name] = "synthetic-maintenance-http-token-32-characters";
    f.cfg.web!.allowApply = false;
    const service = await startProjectServer(f.cfg, async () => { throw new Error("must-not-execute"); });
    const port = (service.server.address() as AddressInfo).port, origin = "http://127.0.0.1:" + port;
    let cookie = "", csrf = "";
    const request = (url: string, body?: unknown, headers: Record<string, string> = {}) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const value = body === undefined ? undefined : JSON.stringify(body), req = http.request({ host: "127.0.0.1", port, path: url, method: body === undefined ? "GET" : "POST", headers: { Origin: origin, ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}), ...(value ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(value) } : {}), ...headers } }, res => { const chunks: Buffer[] = []; res.on("data", v => chunks.push(v)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); }); req.on("error", reject); req.end(value); });
    try {
        const login = await request("/ui-api/v1/session", { token: process.env[name] });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        const r = review(f);
        assert.equal((await request("/ui-api/v1/commands/maintenance-review", r, { "X-CSRF-Token": "wrong" })).status, 403);
        assert.equal(fs.existsSync(path.join(f.cfg.output, "service-commands")), false);
        const result = await request("/ui-api/v1/commands/maintenance-review", r);
        assert.equal(result.body.authority, "committed");
        assert.equal(ledger(f).appliedOperations!.length, 0);
        assert.equal((await request("/ui-api/v1/commands/maintenance-apply", {})).status, 403);
        const before = snapshot(f.cfg.output);
        assert.equal((await request("/ui-api/v1/commands/" + r.requestId)).body.authority, "committed");
        assert.deepEqual(snapshot(f.cfg.output), before);
        assert.equal((await request("/v1/jobs", { action: "maintenance-apply" }, { Authorization: "Bearer " + process.env[name] })).status, 400);
    }
    finally {
        await service.close();
        if (old === undefined)
            delete process.env[name];
        else
            process.env[name] = old;
    }
}));
