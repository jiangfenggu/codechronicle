/** 精确 K/X Web 人审验收：原生临时账本、实际 HTTP、提交边界故障与重启；不调用真实服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { randomUUID } from "node:crypto";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, loadKnowledgeLedger } from "./domain-store";
import { recordArtifactEvents, loadEvents } from "./events";
import { extractExperiences } from "./experience";
import { loadExperiences } from "./experience-store";
import { saveExperiences } from "./experience-store";
import { reviewKnowledge } from "./domain";
import { WebGovernance } from "./web-governance";
import { startProjectServer } from "./server";
import { withProjectLock, hash } from "./paths";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { WebMemoryReview } from "./web-command-types";
import { JobError } from "./job-store";
const token = "synthetic-governance-token-at-least-32-characters", kid = "a".repeat(24);
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex, base: string) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-governance-test-")), old = process.env.CC_GOV_TEST_TOKEN;
    process.env.CC_GOV_TEST_TOKEN = token;
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const min=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "out"), server: { port: 0, host: "127.0.0.1", tokenEnv: "CC_GOV_TEST_TOKEN" }, web: { enabled: true, allowReview: true } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: kid, revision: 1, kind: "rule", title: "合成最低值", statement: "最小值为1。", evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "candidate", origin: "human", rationale: "测试材料", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" }] });
        await action(cfg, index, base);
    }
    finally {
        if (old === undefined)
            delete process.env.CC_GOV_TEST_TOKEN;
        else
            process.env.CC_GOV_TEST_TOKEN = old;
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-governance-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
function command(cfg: ProjectConfig, kind: "knowledge" | "experience" = "knowledge"): WebMemoryReview { const row = kind === "knowledge" ? loadKnowledgeLedger(cfg).revisions.at(-1)! : loadExperiences(cfg).revisions.at(-1)!; return { requestId: randomUUID(), kind, id: row.id, revision: row.revision, recordHash: hash(JSON.stringify(row)), decision: "accept", note: "合成材料的明确人工审核" }; }
function snapshot(root: string) { return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const file = path.join(row.parentPath, row.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort(); }
async function experience(cfg: ProjectConfig, index: ProjectIndex) { const file = path.join(cfg.output, "audit-fixture.json"); fs.writeFileSync(file, "{}"); recordArtifactEvents(cfg, file, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "边界测试", outcome: "needs-verification", evidence: ["F:root/app.ts"] }]); let n = 0; const draft = { title: "合成经验", problem: "边界测试", conditions: ["仅本测试"], solution: "核对最小值", contraindications: ["不能当真实业务验证"], repositories: ["root"], sourceEvents: [loadEvents(cfg)[0]!.id], evidence: ["F:root/app.ts"] }; await extractExperiences(index, cfg, "root", "边界测试", async () => ++n === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [draft] })); }
test("精确 K 接受/驳回/修订复用原生历史，查询及同 requestId 重试不写入", () => fixture(async (cfg) => {
    const g = new WebGovernance(cfg), first = command(cfg), accepted = await g.review(first);
    assert.equal(accepted.status, "completed");
    assert.equal(accepted.authority, "committed");
    assert.equal(loadKnowledgeLedger(cfg).revisions.at(-1)!.decision, "accepted");
    const before = snapshot(cfg.output);
    assert.deepEqual(await g.review(first), accepted);
    assert.deepEqual(g.inspect(first.requestId), accepted);
    assert.deepEqual(snapshot(cfg.output), before);
    await assert.rejects(() => g.review({ ...first, note: "different" }));
    const reject = { ...command(cfg), decision: "reject" };
    assert.equal((await g.review(reject)).status, "completed");
    assert.equal(loadKnowledgeLedger(cfg).revisions.at(-1)!.decision, "rejected");
    const revise = { ...command(cfg), decision: "revise", draft: { kind: "rule", title: "合成最低值", statement: "最小值仍为1，附加说明。", evidence: ["F:root/app.ts"], uncertainties: [] } };
    assert.equal((await g.review(revise)).status, "completed");
    assert.equal(loadKnowledgeLedger(cfg).revisions.at(-1)!.decision, "candidate");
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 4);
}));
test("X 接受保留事件/条件/反例，事件产物变化拒绝且不追加修订", () => fixture(async (cfg, index) => {
    await experience(cfg, index);
    const input = command(cfg, "experience"), g = new WebGovernance(cfg);
    assert.equal((await g.review(input)).status, "completed");
    const previous = loadExperiences(cfg).revisions.at(-1)!;
    assert.equal(previous.decision, "accepted");
    assert.deepEqual(previous.contraindications, ["不能当真实业务验证"]);
    const changed = command(cfg, "experience"), before = fs.readFileSync(path.join(cfg.output, "knowledge/experiences.json"));
    fs.writeFileSync(path.join(cfg.output, "audit-fixture.json"), "{\"changed\":true}");
    assert.equal((await g.review(changed)).status, "rejected");
    assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/experiences.json")), before);
}));
test("错误 recordHash、历史 revision 和非法关系在锁内拒绝，原账本字节不变", () => fixture(async (cfg) => {
    const g = new WebGovernance(cfg), before = fs.readFileSync(path.join(cfg.output, "knowledge/domain.json"));
    for (const input of [{ ...command(cfg), recordHash: "0".repeat(64) }, { ...command(cfg), revision: 2 }, { ...command(cfg), decision: "revise", draft: { kind: "rule", title: "合成最低值", statement: "x", evidence: ["F:root/app.ts"], uncertainties: [], supersedes: ["b".repeat(24)] } }])
        assert.equal((await g.review(input)).status, "rejected");
    assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/domain.json")), before);
}));
test("提交前事件/账本/源码变化的最终复核拒绝旧审核，不覆盖外部材料", () => fixture(async (cfg, index) => {
    for (const target of ["knowledge/domain.json", "knowledge/engineering-events.json"]) {
        if (!fs.existsSync(path.join(cfg.output, target)))
            fs.writeFileSync(path.join(cfg.output, target), '{"version":1,"events":[]}');
    }
    const g = new WebGovernance(cfg, { atStage: stage => { if (stage === "before-commit")
            fs.appendFileSync(path.join(cfg.output, "knowledge/domain.json"), " "); } });
    const input = command(cfg);
    assert.equal((await g.review(input)).status, "rejected");
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
    const source = new WebGovernance(cfg, { atStage: stage => { if (stage === "before-commit")
            fs.appendFileSync(path.join(cfg.root, "app.ts"), "//changed"); } });
    assert.equal((await source.review(command(cfg))).status, "rejected");
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
    assert.ok(index.files.length);
}));
test("accepted/running/结果日志故障后重启不重放，完整阶段只读保留未知", () => fixture(async (cfg) => {
    for (const stage of ["accepted", "running", "before-result"] as const) {
        const input = command(cfg), before = loadKnowledgeLedger(cfg).revisions.length, g = new WebGovernance(cfg, { atStage: at => { if (at === stage)
                throw new Error("synthetic fault"); } });
        await assert.rejects(() => g.review(input));
        const count = loadKnowledgeLedger(cfg).revisions.length;
        assert.equal(count, before + (stage === "before-result" ? 1 : 0));
        const restart = new WebGovernance(cfg), view = restart.inspect(input.requestId);
        assert.equal(view.status, "outcome-unknown");
        assert.equal((await restart.review(input)).status, "outcome-unknown");
        assert.equal(loadKnowledgeLedger(cfg).revisions.length, count);
    }
}));
test("账本提交后投影失败明确 committed/pending，同 ID 不再次追加人工修订", () => fixture(async (cfg) => {
    for (const stage of ["after-commit", "before-projection"] as const) {
        const input = command(cfg), g = new WebGovernance(cfg, { atStage: at => { if (at === stage)
                throw new Error("projection fault"); } });
        const result = await g.review(input);
        assert.equal(result.status, "completed");
        assert.equal(result.authority, "committed");
        assert.equal(result.output!.projection, "pending");
        const count = loadKnowledgeLedger(cfg).revisions.length;
        const restart = new WebGovernance(cfg);
        assert.equal((await restart.review(input)).output!.projection, "pending");
        assert.equal(loadKnowledgeLedger(cfg).revisions.length, count);
    }
}));
test("已完成日志不能替代原生修订，原生结果被改动后查询不再声明 committed", () => fixture(async (cfg) => {
    const input = command(cfg), g = new WebGovernance(cfg);
    await g.review(input);
    const ledger = loadKnowledgeLedger(cfg);
    ledger.revisions.at(-1)!.statement = "altered";
    saveKnowledgeLedger(cfg, ledger);
    assert.equal(g.inspect(input.requestId).authority, "unverified");
    assert.equal(g.inspect(input.requestId).status, "outcome-unknown");
}));
test("同 ID 并发只产生一条人工修订，普通 CLI 和 Web 使用同一项目锁", () => fixture(async (cfg, index) => {
    const input = command(cfg), g = new WebGovernance(cfg);
    const results = await Promise.allSettled([g.review(input), g.review(input)]);
    assert.ok(results.some(row => row.status === "fulfilled"));
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
    await withProjectLock(cfg.output, async () => { const result = await g.review(command(cfg)); assert.equal(result.status, "rejected"); await assert.rejects(() => reviewKnowledge(index, cfg, { id: kid, revision: 2, decision: "accept", note: "locked" })); });
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
    await reviewKnowledge(index, cfg, { id: kid, revision: 2, decision: "reject", note: "CLI remains compatible" });
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 3);
}));
test("命令目录中断、损坏阶段和硬链接不被自动修复，关闭开关仍可查询旧结果", () => fixture(async (cfg, _index, base) => {
    const input = command(cfg), g = new WebGovernance(cfg);
    await g.review(input);
    cfg.web!.allowReview = false;
    assert.equal(g.inspect(input.requestId).status, "completed");
    assert.equal((await g.review(input)).status, "completed");
    await assert.rejects(() => g.review({ ...command(cfg) }));
    const result = path.join(cfg.output, "service-commands", input.requestId, "result.json"), bytes = fs.readFileSync(result);
    fs.linkSync(result, path.join(base, "alias.json"));
    assert.throws(() => g.inspect(input.requestId));
    fs.unlinkSync(path.join(base, "alias.json"));
    fs.appendFileSync(result, " ");
    assert.throws(() => g.inspect(input.requestId));
    fs.writeFileSync(result, bytes);
    const id = randomUUID();
    fs.mkdirSync(path.join(cfg.output, "service-commands", id));
    assert.equal(g.inspect(id).status, "outcome-unknown");
    assert.equal((await g.review({ ...command(cfg), requestId: id })).status, "outcome-unknown");
}));
test("无索引/身份和新格式拒绝，审核入口不创建身份或建库", () => fixture(async (cfg, _index, base) => {
    const missing = { ...cfg, output: path.join(base, "missing") }, g = new WebGovernance(missing);
    await assert.rejects(() => g.review(command(cfg)));
    assert.equal(fs.existsSync(missing.output), false);
}));
test("Web 命令阶段和原生账本进入备份闭包，恢复只读查询不新增审核", () => fixture(async (cfg, _index, base) => {
    const g = new WebGovernance(cfg), input = command(cfg);
    await g.review(input);
    const report = inspectProjectStorage(cfg);
    assert.equal(report.closure.complete, true, JSON.stringify(report.blockers));
    assert.ok(report.references.some(edge => edge.reason === "web-command-native-ledger"));
    const config = path.join(base, "config.json");
    fs.writeFileSync(config, JSON.stringify(cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(base, "plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(base, "restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(base, "restored") });
    const r = new WebGovernance({ ...cfg, output: restored.directory }), before = snapshot(restored.directory);
    assert.equal(r.inspect(input.requestId).authority, "committed");
    assert.deepEqual(snapshot(restored.directory), before);
}));
test("真实 HTTP 人审需独立开关/CSRF/精确字段，命令查询不调用任务执行器", () => fixture(async (cfg) => {
    let calls = 0;
    const service = await startProjectServer(cfg, async () => { calls++; return null; });
    const port = (service.server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    let cookie = "", csrf = "";
    const request = (route: string, body?: unknown, headers: Record<string, string> = {}) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const text = body === undefined ? undefined : JSON.stringify(body), req = http.request({ host: "127.0.0.1", port, path: "/ui-api/v1/" + route, method: body === undefined ? "GET" : "POST", headers: { Origin: origin, ...(cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}), ...(text ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}), ...headers } }, res => { const chunks: Buffer[] = []; res.on("data", part => chunks.push(part)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); }); req.on("error", reject); req.end(text); });
    try {
        const login = await request("session", { token });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        const input = command(cfg);
        assert.equal((await request("commands/memory-review", input, { "X-CSRF-Token": "wrong" })).status, 403);
        assert.equal((await request("commands/memory-review", { ...input, actor: "admin" })).status, 400);
        assert.equal(fs.existsSync(path.join(cfg.output, "service-commands")), false);
        const result = await request("commands/memory-review", input);
        assert.equal(result.status, 200);
        assert.equal(result.body.authority, "committed");
        const before = snapshot(cfg.output);
        assert.equal((await request(`commands/${input.requestId}`)).body.status, "completed");
        assert.deepEqual(snapshot(cfg.output), before);
        assert.equal(calls, 0);
        assert.equal((await request("commands/maintenance-apply", {})).status, 403);
    }
    finally {
        await service.close();
    }
}));
test("结果日志已保存但应答故障，重启查询为 committed 且同 ID 不追加", () => fixture(async (cfg) => {
    const input = command(cfg), g = new WebGovernance(cfg, { atStage: stage => { if (stage === "result")
            throw new Error("response lost"); } });
    await assert.rejects(() => g.review(input));
    const restart = new WebGovernance(cfg), before = snapshot(cfg.output);
    assert.equal((await restart.review(input)).authority, "committed");
    assert.deepEqual(snapshot(cfg.output), before);
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
}));
test("实际投影写入失败仍核对权威新修订，不能把它当成可重试失败", () => fixture(async (cfg, _index, base) => {
    const target = path.join(cfg.output, "knowledge/catalog.json"), saved = path.join(base, "catalog.saved.json");
    fs.renameSync(target, saved);
    fs.mkdirSync(target);
    const input = command(cfg), g = new WebGovernance(cfg), view = await g.review(input);
    assert.equal(view.status, "completed");
    assert.equal(view.output!.projection, "pending");
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
    await g.review(input);
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
}));
test("提交前关闭审核权限拒绝，不因已经 accepted 而继续写账本", () => fixture(async (cfg) => {
    const g = new WebGovernance(cfg, { atStage: stage => { if (stage === "before-commit")
            cfg.web!.allowReview = false; } }), result = await g.review(command(cfg));
    assert.equal(result.status, "rejected");
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
}));
test("原生账本硬链接在受理之前拒绝，文件和审核历史保持", () => fixture(async (cfg, _index, base) => {
    const input = command(cfg), file = path.join(cfg.output, "knowledge/domain.json");
    fs.linkSync(file, path.join(base, "alias.json"));
    const g = new WebGovernance(cfg);
    await assert.rejects(() => g.review(input));
    assert.equal(fs.existsSync(path.join(cfg.output, "service-commands")), false);
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
}));
test("X 完整草稿仍保留来源，revise 产生 candidate，历史命令继续证明原修订", () => fixture(async (cfg, index) => {
    await experience(cfg, index);
    const g = new WebGovernance(cfg), first = command(cfg, "experience");
    await g.review(first);
    const row = loadExperiences(cfg).revisions.at(-1)!;
    const draft = { title: row.title, problem: row.problem, conditions: row.conditions, solution: row.solution + " 补充。", contraindications: row.contraindications, repositories: row.repositories, sourceEvents: row.sourceEvents, evidence: row.evidence };
    assert.equal((await g.review({ ...command(cfg, "experience"), decision: "revise", draft })).status, "completed");
    assert.equal(loadExperiences(cfg).revisions.at(-1)!.decision, "candidate");
    assert.equal(g.inspect(first.requestId).authority, "committed");
    const ledger = loadExperiences(cfg);
    ledger.revisions[1]!.solution = "forged";
    saveExperiences(cfg, ledger);
    assert.equal(inspectProjectStorage(cfg).closure.complete, false);
}));
test("治理日志链被换写或结果阶段越序时拒绝，原生账本没有新修订", () => fixture(async (cfg) => {
    const g = new WebGovernance(cfg), input = command(cfg);
    await g.review(input);
    const file = path.join(cfg.output, "service-commands", input.requestId, "running.json"), original = fs.readFileSync(file), row = JSON.parse(original.toString());
    row.previousHash = "0".repeat(64);
    fs.writeFileSync(file, JSON.stringify(row));
    assert.throws(() => new WebGovernance(cfg).inspect(input.requestId));
    assert.equal(inspectProjectStorage(cfg).closure.complete, false);
    fs.writeFileSync(file, original);
    const result = path.join(cfg.output, "service-commands", input.requestId, "result.json");
    fs.renameSync(file, path.join(cfg.output, "running.saved"));
    assert.throws(() => new WebGovernance(cfg).inspect(input.requestId));
    assert.equal(fs.existsSync(result), true);
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2);
}));
test("单命令容量和未开始提交时停止均不执行审核，旧结果可只读核对", () => fixture(async (cfg) => {
    let g: WebGovernance;
    g = new WebGovernance(cfg, { atStage: stage => { if (stage === "before-commit")
            g.stop(); } });
    const input = command(cfg);
    assert.equal((await g.review(input)).status, "rejected");
    await g.drain();
    assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
    await assert.rejects(() => g.review(command(cfg)), (error: JobError) => error.status === 503);
}));
test("权限拒绝/超字节/伪造actor等输入在写命令目录前失败", () => fixture(async (cfg) => {
    const g = new WebGovernance(cfg), input = command(cfg);
    for (const value of [{ ...input, actor: "human" }, { ...input, recordHash: "x" }, { ...input, decision: "accept", draft: {} }, { ...input, decision: "revise" }, { ...input, revision: 0 }, { ...input, note: "中文".repeat(4001) }])
        await assert.rejects(() => g.review(value));
    cfg.web!.allowReview = false;
    await assert.rejects(() => g.review(input), (e: JobError) => e.status === 403);
    assert.equal(fs.existsSync(path.join(cfg.output, "service-commands")), false);
}));
