/** 术语Web人审使用原生原子账本；合成临时材料、实际HTTP、应答丢失和备份，不调用模型。 */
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
import { saveKnowledgeLedger, bindEvidence } from "./domain-store";
import { planTerms } from "./terms";
import { readTermBundle, readTermLedger } from "./term-store";
import { WebGovernance } from "./web-governance";
import { projectIdentity } from "./identity";
import { hash } from "./paths";
import { startProjectServer } from "./server";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import type { ProjectConfig } from "./types";
import type { TermDraftInput } from "./term-types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    draft: TermDraftInput & {
        requestId: string;
    };
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-terms-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "a.ts"), "export const pay=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_TERM_WEB_TOKEN" }, web: { enabled: true, allowReview: true }, memoryEvolution: { enabled: true } }), index = await buildProjectIndex(cfg), evidence = ["F:root/a.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "pay 支付", statement: "pay 支付；不是退款", evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "accepted", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成测试", lifecycle: "active" }] });
        const planned = await planTerms(cfg, { scope: "root", language: "zh-hans", references: [`K:${"a".repeat(24)}:1`], phrases: ["支付"] }), bundle = readTermBundle(cfg.output, planned.analysisId)!.bundle!;
        await action({ base, cfg, draft: { requestId: randomUUID(), analysisId: planned.analysisId, analysisHash: planned.bundleHash, candidateIds: [bundle.candidates.find(c => c.normalized === "pay")!.id, bundle.candidates.find(c => c.normalized === "支付")!.id], canonicalForm: "pay", note: "合成待审术语", operationId: "1".repeat(32) } });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("web-terms-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f)), fs.statSync(f).mtimeMs]; }).sort();
const review = (f: Fixture, decision = "accept", id = "2".repeat(32)) => { const r = readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.at(-1)!; return { requestId: randomUUID(), termId: r.termId, revision: r.revision, expectedHash: r.recordHash, decision, note: "合成独立人审", operationId: id }; };
test("Web组合/接受/撤销/完整修订只追加术语，KX与配置不变", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), native = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json"));
    assert.equal((await g.term("term-propose", f.draft)).authority, "committed");
    assert.equal((await g.term("term-review", review(f))).outcome!.decision, "accepted");
    assert.equal((await g.term("term-review", review(f, "revoke", "3".repeat(32)))).outcome!.decision, "revoked");
    const r = readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.at(-1)!;
    assert.equal((await g.term("term-revise", { ...f.draft, requestId: randomUUID(), operationId: "4".repeat(32), termId: r.termId, revision: r.revision, expectedHash: r.recordHash, canonicalForm: "支付" })).outcome!.decision, "candidate");
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), native);
    assert.equal(f.cfg.memoryEvolution!.aliasRanking, false);
}));
test("原生提交成功Web日志丢失/应答失败，重启与同requestId只读核对", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg, { atStage: s => { if (s === "before-result")
            throw new Error("lost"); } });
    await assert.rejects(() => g.term("term-propose", f.draft));
    const reader = new WebGovernance(f.cfg), before = snapshot(f.cfg.output), result = reader.inspectTerm(f.draft.requestId);
    assert.equal(result.authority, "committed");
    assert.equal(result.journalStatus, "outcome-unknown");
    await reader.term("term-propose", f.draft);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => reader.term("term-propose", { ...f.draft, note: "changed" }));
}));
test("关闭开关/CSRF前非法DTO/旧修订拒绝；驳回后不能直接接受", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg);
    for (const input of [{ ...f.draft, actor: "admin" }, { ...f.draft, operationId: randomUUID() }, { ...f.draft, note: "中".repeat(4001) }])
        await assert.rejects(() => g.term("term-propose", input));
    await g.term("term-propose", f.draft);
    const old = review(f, "reject");
    await g.term("term-review", old);
    assert.equal((await g.term("term-review", { ...old, requestId: randomUUID(), operationId: "3".repeat(32), decision: "accept" })).authority, "not-committed");
    f.cfg.web!.allowReview = false;
    assert.equal(g.inspectTerm(old.requestId).authority, "committed");
    await assert.rejects(() => g.term("term-propose", { ...f.draft, requestId: randomUUID() }));
}));
test("受理/运行中断不重放，提交前停机/来源变更不追加原生术语", () => fixture(async (f) => {
    for (const point of ["accepted", "running"]) {
        const input = { ...f.draft, requestId: randomUUID() }, g = new WebGovernance(f.cfg, { atStage: s => { if (s === point)
                throw new Error("stop"); } });
        await assert.rejects(() => g.term("term-propose", input));
        const reader = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
        assert.equal(reader.inspectTerm(input.requestId).status, "outcome-unknown");
        await reader.term("term-propose", input);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    let g: WebGovernance;
    g = new WebGovernance(f.cfg, { atStage: s => { if (s === "before-commit")
            g.stop(); } });
    assert.equal((await g.term("term-propose", { ...f.draft, requestId: randomUUID() })).authority, "not-committed");
    await g.drain();
    const drift = new WebGovernance(f.cfg, { atStage: s => { if (s === "before-commit")
            fs.appendFileSync(path.join(f.cfg.root, "a.ts"), "// drift"); } });
    assert.notEqual((await drift.term("term-propose", f.draft)).authority, "committed");
    assert.equal(readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.length, 0);
}));
test("共享槽位拒绝并发治理；命令硬链接/缺原生回执/坏链不报成功", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg), first = g.term("term-propose", f.draft);
    await assert.rejects(() => g.term("term-propose", { ...f.draft, requestId: randomUUID() }));
    await first;
    const result = path.join(f.cfg.output, `service-term-commands/${f.draft.requestId}/result.json`);
    fs.linkSync(result, path.join(f.base, "alias"));
    assert.throws(() => g.inspectTerm(f.draft.requestId));
    fs.unlinkSync(path.join(f.base, "alias"));
    fs.unlinkSync(path.join(f.cfg.output, "knowledge/terms.json"));
    assert.equal(new WebGovernance(f.cfg).inspectTerm(f.draft.requestId).authority, "unverified");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, false);
}));
test("Web术语命令/候选和账本参与备份，新目录恢复只读不重放", () => fixture(async (f) => {
    const g = new WebGovernance(f.cfg);
    await g.term("term-propose", f.draft);
    const r = review(f);
    await g.term("term-review", r);
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const reader = new WebGovernance({ ...f.cfg, output: restored.directory }), before = snapshot(restored.directory);
    assert.equal(reader.inspectTerm(r.requestId).authority, "committed");
    assert.deepEqual(snapshot(restored.directory), before);
}));
test("实际HTTP会话/Origin/CSRF与重复JSON键门禁，术语POST不调用任务executor", () => fixture(async (f) => {
    const old = process.env.CC_TERM_WEB_TOKEN, token = "synthetic-term-token-at-least-32-characters";
    process.env.CC_TERM_WEB_TOKEN = token;
    let calls = 0;
    const server = await startProjectServer(f.cfg, async () => { calls++; return null; }), port = (server.server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    let cookie = "", csrf = "";
    const send = (route: string, input?: unknown, headers: Record<string, string> = {}, raw?: string) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const text = raw ?? (input === undefined ? undefined : JSON.stringify(input)), req = http.request({ host: "127.0.0.1", port, path: "/ui-api/v1/" + route, method: text === undefined ? "GET" : "POST", headers: { Origin: origin, ...cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}, ...text ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}, ...headers } }, res => { const parts: Buffer[] = []; res.on("data", c => parts.push(c)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(parts).toString()), headers: res.headers })); }); req.on("error", reject); req.end(text); });
    try {
        assert.equal((await send(`term-commands/${f.draft.requestId}`)).status, 401);
        const login = await send("session", { token });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        assert.equal((await send("commands/term-propose", f.draft, { "X-CSRF-Token": "bad" })).status, 403);
        assert.equal((await send("commands/term-propose", f.draft, { Origin: "http://bad.invalid" })).status, 403);
        assert.equal((await send("commands/term-propose", {}, {}, '{"requestId":"a","requestId":"b"}')).status, 400);
        assert.equal((await send("commands/term-propose", f.draft)).body.authority, "committed");
        const before = snapshot(f.cfg.output);
        assert.equal((await send(`term-commands/${f.draft.requestId}`)).body.status, "completed");
        assert.deepEqual(snapshot(f.cfg.output), before);
        assert.equal(calls, 0);
    }
    finally {
        await server.close();
        if (old === undefined)
            delete process.env.CC_TERM_WEB_TOKEN;
        else
            process.env.CC_TERM_WEB_TOKEN = old;
    }
}));
test("未建库的首次Web治理不创建身份/命令目录；同内容并发受理至多提交一次",()=>fixture(async f=>{
 const missing={...f.cfg,output:path.join(f.base,"missing")};await assert.rejects(()=>new WebGovernance(missing).term("term-propose",f.draft));assert.equal(fs.existsSync(missing.output),false);
 const g=new WebGovernance(f.cfg),results=await Promise.allSettled([g.term("term-propose",f.draft),g.term("term-propose",f.draft)]);assert.ok(results.some(r=>r.status==="fulfilled"));await g.drain();assert.equal(readTermLedger(f.cfg.output,projectIdentity(f.cfg)).revisions.length,1);const before=snapshot(f.cfg.output);assert.equal((await g.term("term-propose",f.draft)).authority,"committed");assert.deepEqual(snapshot(f.cfg.output),before);
}));
