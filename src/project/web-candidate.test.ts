/** MEMORY-5c-2：原生候选、真实HTTP会话、阶段故障与只读恢复。审核全为合成接口演练。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { request } from "undici";
import { candidateTestFixture as fixture, candidateTestSnapshot as snapshot, type CandidateTestFixture } from "./candidate-test-fixture";
import { planCandidates, importCandidates } from "./candidate-service";
import { loadKnowledgeLedger, domainFingerprint } from "./domain-store";
import { loadExperiences } from "./experience-store";
import { reviewKnowledge } from "./domain";
import { readCandidateBundle, candidateDirectory } from "./candidate-store";
import { WebGovernance } from "./web-governance";
import { WebCandidateCommands } from "./candidate-web-commands";
import { CandidateWebStore } from "./candidate-web-store";
import { WEB_DEFAULTS, parseWebConfig } from "./web-config";
import { ProjectQueryService } from "./query-service";
import { projectIdentity } from "./identity";
import { startProjectServer } from "./server";
import { parseProjectConfig } from "./config";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { inspectProjectStorage } from "./storage-inspect";
import type { CandidateReviewInput } from "./candidate-web-types";
import type { CandidateImportCommand } from "./candidate-types";
async function prepared(f: CandidateTestFixture, kind: "knowledge" | "experience" = "knowledge", title = "合成Web候选") {
    f.cfg.web = { ...WEB_DEFAULTS, enabled: true, allowReview: true, allowCandidateImport: true, maxReadBytes: 512000000 };
    const plan = await planCandidates(f.cfg, f.request(kind, title));
    const input: CandidateReviewInput = { version: 1, requestId: randomUUID(), projectId: projectIdentity(f.cfg), bundleId: plan.bundleId, expectedHash: plan.planHash, decision: "accept", note: "合成候选独立检查，不等于原生接受", operationId: randomUUID().replaceAll("-", "") };
    const importInput = (reviewHash: string): CandidateImportCommand & { requestId: string } => ({ version: 1, requestId: randomUUID(), projectId: input.projectId, kind, bundleId: plan.bundleId, planHash: plan.planHash, reviewHash, operationId: randomUUID().replaceAll("-", "") });
    return { plan, input, importInput };
}
test("5c2候选Web完整K/X闭环与权限隔离、精确重放、备份和报告", async t => fixture(async f => {
    const p = await prepared(f), governance = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
    await t.test("默认导入关闭；allowTasks/allowApply不能授予导入，检查单独授权", async () => {
        assert.equal(parseWebConfig({ enabled: false })!.allowCandidateImport, false);
        assert.throws(() => parseWebConfig({ allowCandidateImport: "true" }));
        f.cfg.web!.allowReview = false; await assert.rejects(() => governance.candidate("candidate-review", p.input)); assert.deepEqual(snapshot(f.cfg.output), before); f.cfg.web!.allowReview = true;
        const result = await governance.candidate("candidate-review", p.input); assert.equal(result.outcome!.nativeState, "reviewed"); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
        f.cfg.web!.allowCandidateImport = false; f.cfg.web!.allowTasks = true; f.cfg.web!.allowApply = true;
        await assert.rejects(() => governance.candidate("candidate-import", p.importInput(result.outcome!.reviewHash!))); f.cfg.web!.allowCandidateImport = true;
    });
    const reviewed = governance.inspectCandidate(p.input.requestId), command = p.importInput(reviewed.outcome!.reviewHash!);
    await t.test("同检查请求只读原结果，不同理由/字段/项目拒绝", async () => {
        const state = snapshot(f.cfg.output); await governance.candidate("candidate-review", { ...p.input }); assert.deepEqual(snapshot(f.cfg.output), state);
        await assert.rejects(() => governance.candidate("candidate-review", { ...p.input, note: "different" }));
        await assert.rejects(() => governance.candidate("candidate-import", { ...command, root: f.cfg.root }));
        await assert.rejects(() => governance.candidate("candidate-import", { ...command, projectId: "other" }));
        await assert.rejects(() => governance.candidate("candidate-import", { ...command, kind: "experience" }));
    });
    await t.test("导入candidate后原生人审独立，新Web恢复请求不覆盖后来修订", async () => {
        f.cfg.web!.allowReview = false; const result = await governance.candidate("candidate-import", command); assert.equal(result.outcome!.nativeState, "committed");
        let ledger = loadKnowledgeLedger(f.cfg); assert.equal(ledger.revisions[0]!.decision, "candidate");
        await reviewKnowledge(f.index, f.cfg, { id: ledger.revisions[0]!.id, revision: 1, decision: "accept", note: "合成后续原生人审" });
        const state = snapshot(f.cfg.output); await governance.candidate("candidate-import", command); assert.deepEqual(snapshot(f.cfg.output), state);
        const recovered = await governance.candidate("candidate-import", { ...command, requestId: randomUUID() }); assert.equal(recovered.authority, "committed");
        ledger = loadKnowledgeLedger(f.cfg); assert.equal(ledger.revisions.length, 2); assert.equal(ledger.revisions[1]!.decision, "accepted"); f.cfg.web!.allowReview = true;
    });
    await t.test("Web命令可选进入报告，日志与原生状态分开，默认无检查理由", async () => {
        const q = new ProjectQueryService(f.cfg), report = (await q.query("memory-closure-report", { commandIds: p.input.requestId + "," + command.requestId })).data as { report: { webCommands: { authority: string }[]; imports: unknown[] } };
        assert.equal(report.report.webCommands.length, 2); assert.ok(report.report.webCommands.every(c => c.authority === "committed")); assert.equal(report.report.imports.length, 1); assert.ok(!JSON.stringify(report).includes(p.input.note));
        await assert.rejects(() => q.query("memory-closure-report", { commandIds: "../escape" }));
    });
    await t.test("Web completed缺少原生检查或账本时只能报告unverified，查询不补写", async () => {
        for (const relative of [`${candidateDirectory(p.plan.bundleId)}/review.json`, "knowledge/domain.json"]) {
            const source = path.join(f.cfg.output, relative);
            const moved = path.join(f.base, "held-native.json"); fs.renameSync(source, moved);
            try {
                const state = snapshot(f.cfg.output), reader = new WebGovernance(f.cfg);
                assert.equal(reader.inspectCandidate(command.requestId).authority, "unverified");
                if (relative.endsWith("review.json")) assert.equal(reader.inspectCandidate(p.input.requestId).authority, "unverified");
                assert.deepEqual(snapshot(f.cfg.output), state);
            } finally { fs.renameSync(moved, source); }
        }
    });
    await t.test("所有候选命令与原生材料纳入完整备份恢复，恢复不重放", async () => {
        const storage = inspectProjectStorage(f.cfg); assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers)); fs.writeFileSync(f.config, JSON.stringify({ ...f.cfg, web: { ...f.cfg.web, enabled: false } }));
        const bp = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "web-backup-plan") }), backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "web-backup") });
        const rp = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "web-restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "web-restored") });
        const cfg = { ...f.cfg, output: restored.directory }, state = snapshot(cfg.output); assert.equal(new WebGovernance(cfg).inspectCandidate(command.requestId).authority, "committed"); assert.deepEqual(snapshot(cfg.output), state);
    });
    await t.test("X完整条件/反例导入保持；已拒绝候选不得导入", async () => {
        const x = await prepared(f, "experience"), checked = await governance.candidate("candidate-review", x.input), imported = await governance.candidate("candidate-import", x.importInput(checked.outcome!.reviewHash!));
        assert.equal(imported.authority, "committed"); assert.deepEqual(loadExperiences(f.cfg).revisions[0]!.contraindications, ["不是部署证明"]);
        const rejected = await prepared(f, "knowledge", "合成拒绝"), decision = await governance.candidate("candidate-review", { ...rejected.input, decision: "reject" });
        await assert.rejects(() => governance.candidate("candidate-import", rejected.importInput(decision.outcome!.reviewHash!)));
    });
}));
test("5c2每阶段故障只读观察，精确原生恢复与原生后续修订保留", async t => fixture(async f => {
    const p = await prepared(f), cfg = f.cfg;
    for (const stage of ["accepted", "running", "before-commit", "after-commit", "before-result", "result"] as const) await t.test(`检查故障 ${stage}不自动重放`, async () => {
        const fresh = await prepared(f, "knowledge", `检查${stage}`), g = new WebGovernance(cfg, { atStage: at => { if (at === stage) throw new Error("synthetic interruption"); } });
        try { await g.candidate("candidate-review", fresh.input); } catch { /* 故障记录保留 */ }
        const reader = new WebGovernance(cfg), before = snapshot(cfg.output), observed = reader.inspectCandidate(fresh.input.requestId);
        const saved = readCandidateBundle(cfg.output, fresh.plan.bundleId); assert.equal(observed.authority === "committed", !!saved.review); await reader.candidate("candidate-review", fresh.input); assert.deepEqual(snapshot(cfg.output), before);
    });
    const decided = await new WebGovernance(cfg).candidate("candidate-review", p.input), command = p.importInput(decided.outcome!.reviewHash!);
    await t.test("导入账本已写但Web应答/result丢失，查询能证明commit且不补日志", async () => {
        const g = new WebGovernance(cfg, { atStage: stage => { if (stage === "after-commit" || stage === "before-result") throw new Error("lost result"); } });
        await assert.rejects(() => g.candidate("candidate-import", command));
        const reader = new WebGovernance(cfg), before = snapshot(cfg.output), value = reader.inspectCandidate(command.requestId); assert.equal(value.authority, "committed"); assert.equal(value.journalStatus, "outcome-unknown"); assert.deepEqual(snapshot(cfg.output), before);
        const ledger = loadKnowledgeLedger(cfg); await reviewKnowledge(f.index, cfg, { id: ledger.revisions[0]!.id, revision: 1, decision: "reject", note: "合成后续人审" });
        const recovered = await reader.candidate("candidate-import", { ...command, requestId: randomUUID() }); assert.equal(recovered.authority, "committed"); assert.equal(loadKnowledgeLedger(cfg).revisions.length, 2); assert.equal(loadKnowledgeLedger(cfg).revisions.at(-1)!.decision, "rejected");
    });
    await t.test("篡改或链接命令不能自授成功", async () => {
        const file = path.join(cfg.output, "service-candidate-commands", command.requestId, "accepted.json"), bytes = fs.readFileSync(file), link = path.join(f.base, "command-link.json");
        fs.linkSync(file, link); assert.throws(() => new WebGovernance(cfg).inspectCandidate(command.requestId)); fs.unlinkSync(link);
        fs.writeFileSync(file, "{}"); assert.throws(() => new WebGovernance(cfg).inspectCandidate(command.requestId)); fs.writeFileSync(file, bytes);
    });
}));
test("5c2写前权限/会话/来源复核，预览预算与共享槽互斥", async t => fixture(async f => {
    const active = new Map<string, Promise<void>>(), p = await prepared(f), pending = new Promise<void>(()=>{});
    await t.test("已有治理槽和等待期间抢占均不受理", async () => {
        active.set("existing", pending); await assert.rejects(() => new WebCandidateCommands(f.cfg, active, ()=>false).run("candidate-review", p.input)); active.clear();
        let checks=0; await assert.rejects(() => new WebCandidateCommands(f.cfg, active, ()=>false).run("candidate-review",p.input,()=>{if(++checks===2)active.set("raced",pending);})); active.clear();
        assert.equal(new CandidateWebStore(f.cfg.output,projectIdentity(f.cfg)).read(p.input.requestId),null);
    });
    await t.test("权限关闭与会话撤销发生于before-commit时原review不写", async () => {
        const g = new WebGovernance(f.cfg,{atStage:stage=>{if(stage==="before-commit")f.cfg.web!.allowReview=false;}}); const result=await g.candidate("candidate-review",p.input);assert.notEqual(result.authority,"committed");assert.equal(readCandidateBundle(f.cfg.output,p.plan.bundleId).review,null);f.cfg.web!.allowReview=true;
        const q=await prepared(f,"knowledge","session expired"),client={valid:true},command=new WebCandidateCommands(f.cfg,active,()=>false,{atStage:stage=>{if(stage==="before-commit")client.valid=false;}});
        await command.run("candidate-review",q.input,()=>{if(!client.valid)throw new Error("session revoked");});assert.equal(readCandidateBundle(f.cfg.output,q.plan.bundleId).review,null);
    });
    await t.test("旧来源/低预算/停止服务不能受理", async () => {
        const q=await prepared(f,"knowledge","stale"); const bytes=fs.readFileSync(path.join(f.cfg.root,"app.ts"));fs.writeFileSync(path.join(f.cfg.root,"app.ts"),"changed");await assert.rejects(()=>new WebGovernance(f.cfg).candidate("candidate-review",q.input));fs.writeFileSync(path.join(f.cfg.root,"app.ts"),bytes);
        await assert.rejects(()=>new WebGovernance({...f.cfg,web:{...f.cfg.web!,maxReadBytes:10000}}).candidate("candidate-review",q.input));
        const stopped=new WebGovernance(f.cfg);stopped.stop();await assert.rejects(()=>stopped.candidate("candidate-review",q.input));
    });
    await t.test("导入前关闭专用权限保留prepared但不写账本，精确新请求恢复", async () => {
        const q=await prepared(f,"knowledge","关闭导入权限"),g=new WebGovernance(f.cfg),decided=await g.candidate("candidate-review",q.input),command=q.importInput(decided.outcome!.reviewHash!);
        const blocked=new WebGovernance(f.cfg,{atStage:stage=>{if(stage==="before-commit")f.cfg.web!.allowCandidateImport=false;}});
        const observed=await blocked.candidate("candidate-import",command);assert.notEqual(observed.authority,"committed");assert.equal(loadKnowledgeLedger(f.cfg).revisions.length,0);assert.equal(observed.outcome!.nativeState,"prepared-not-committed");
        f.cfg.web!.allowCandidateImport=true;await g.candidate("candidate-import",{...command,requestId:randomUUID()});assert.equal(loadKnowledgeLedger(f.cfg).revisions.length,1);
    });
    await t.test("受理后来源变更被原生复核拒绝，日志不自授成功", async () => {
        const q=await prepared(f,"knowledge","提交前来源变更"),file=path.join(f.cfg.root,"app.ts"),bytes=fs.readFileSync(file);
        try{const g=new WebGovernance(f.cfg,{atStage:stage=>{if(stage==="before-commit")fs.writeFileSync(file,"synthetic source change");}});const value=await g.candidate("candidate-review",q.input);assert.notEqual(value.authority,"committed");assert.equal(readCandidateBundle(f.cfg.output,q.plan.bundleId).review,null);}finally{fs.writeFileSync(file,bytes);}
    });
}));
test("5c2投影实际读取预算失败保留原生提交，精确恢复使用同一指纹算法", () => fixture(async f => {
    const p = await prepared(f), g = new WebGovernance(f.cfg), checked = await g.candidate("candidate-review", p.input);
    const { requestId, ...command } = p.importInput(checked.outcome!.reviewHash!); void requestId;
    const curated = path.join(f.cfg.output, "curated.md"), catalog = path.join(f.cfg.output, "knowledge/catalog.json"), oldCatalog = fs.readFileSync(catalog);
    let projection = false, refused = false;
    // 在提交后的展示阶段注入大人工说明，确认预算拒绝发生在真实读取之前，而原账本不回滚。
    const result = await importCandidates(f.cfg, command, {
        point: phase => { if (phase === "before-projection") { projection = true; fs.writeFileSync(curated, "中".repeat(411523)); } },
        accountRead: bytes => { if (projection && bytes === 1234570) { refused = true; throw new Error("synthetic projection budget"); } },
    });
    assert.equal(refused, true); assert.equal(result.status, "committed"); assert.equal(result.projection, "pending-explicit-recovery");
    assert.deepEqual(fs.readFileSync(catalog), oldCatalog); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1);
    let charged = 0;
    const recovered = await importCandidates(f.cfg, command, { accountRead: bytes => { charged += bytes; } });
    assert.equal(recovered.projection, "complete"); assert.ok(charged >= 1234569); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(catalog, "utf8")).domain, domainFingerprint(f.cfg));
    const unchanged = fs.readFileSync(catalog);
    const link = path.join(f.base, "held-curated.txt"); fs.linkSync(curated, link);
    try {
        const blocked = await importCandidates(f.cfg, command, { accountRead: () => {} });
        assert.equal(blocked.projection, "pending-explicit-recovery"); assert.deepEqual(fs.readFileSync(catalog), unchanged);
    } finally { fs.unlinkSync(link); }
    // latest 指针可重建，但超限不能被 writeStatus 的“missing”分支吞掉并误报 complete。
    const latest = path.join(f.cfg.output, "latest-ask.json"); fs.writeFileSync(latest, "x".repeat(16001));
    assert.equal((await importCandidates(f.cfg, command, { accountRead: () => {} })).projection, "pending-explicit-recovery");
    fs.unlinkSync(latest);
    let writes = 0;
    const revoked = await importCandidates(f.cfg, command, { accountRead: () => {}, beforeWrite: () => { if (++writes >= 3) throw new Error("synthetic permission revoked during projection"); } });
    assert.equal(revoked.projection, "pending-explicit-recovery"); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1);
}));

test("5c2原生人审精确ID在分页前筛选，最新与历史不混淆", () => fixture(async f => {
    f.cfg.web = { ...WEB_DEFAULTS, enabled: true, allowReview: true, allowCandidateImport: true, maxReadBytes: 512000000 };
    const request = f.request(), drafts = Array.from({ length: 20 }, (_, i) => ({ ...request.drafts[0]!, title: `合成分页前置条目${i}` }));
    const plan = await planCandidates(f.cfg, { ...request, drafts });
    const g = new WebGovernance(f.cfg);
    const input = { version: 1, requestId: randomUUID(), projectId: projectIdentity(f.cfg), bundleId: plan.bundleId, expectedHash: plan.planHash, decision: "accept", note: "合成分页夹具独立检查", operationId: randomUUID().replaceAll("-", "") };
    const approved = await g.candidate("candidate-review", input);
    await g.candidate("candidate-import", { version: 1, requestId: randomUUID(), projectId: input.projectId, kind: "knowledge", bundleId: plan.bundleId, planHash: plan.planHash, reviewHash: approved.outcome!.reviewHash!, operationId: randomUUID().replaceAll("-", "") });
    const p = await prepared(f, "knowledge", "第二页目标"), reviewed = await g.candidate("candidate-review", p.input);
    await g.candidate("candidate-import", p.importInput(reviewed.outcome!.reviewHash!));
    const id = loadKnowledgeLedger(f.cfg).revisions.at(-1)!.id, q = new ProjectQueryService(f.cfg);
    const first = await q.query("memories", { kind: "knowledge", limit: "20" });
    assert.equal(first.coverage.total, 21); assert.ok(!JSON.stringify(first.data).includes(id));
    await reviewKnowledge(f.index, f.cfg, { id, revision: 1, decision: "accept", note: "合成目标后续人审" });
    const selected = await q.query("memories", { kind: "knowledge", id, mode: "latest", limit: "20" });
    assert.equal(selected.coverage.total, 1);
    const row = (selected.data as { items: { record: { id: string; revision: number }; latest: boolean }[] }).items[0]!;
    assert.equal(row.record.id, id); assert.equal(row.record.revision, 2); assert.equal(row.latest, true);
    assert.equal((await q.query("memory", { kind: "knowledge", id })).coverage.total, 2);
    await assert.rejects(() => q.query("memories", { kind: "knowledge", id: "../outside" }));
    await assert.rejects(() => q.query("memories", { kind: "knowledge", id: "f".repeat(24) }));
}));

test("5c2真实会话在预览期间过期则拒绝原生写入，GET不延续写许可",()=>fixture(async f=>{
    const p=await prepared(f),env="CANDIDATE_EXPIRY_TEST_TOKEN",token="synthetic-expiry-token-at-least-32-chars";process.env[env]=token;
    const cfg=parseProjectConfig({...f.cfg,server:{host:"127.0.0.1",port:0,tokenEnv:env},web:{...f.cfg.web,sessionIdleMs:1000,sessionMaxMs:1000}}),service=await startProjectServer(cfg,async()=>{throw new Error("unexpected");}),origin=`http://127.0.0.1:${(service.server.address() as import("node:net").AddressInfo).port}`;
    try{const login=await request(origin+"/ui-api/v1/session",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json"},body:JSON.stringify({token})}),body=await login.body.json() as {csrfToken:string},cookie=String(login.headers["set-cookie"]).split(";")[0]!;
        const response=await request(origin+"/ui-api/v1/commands/candidate-review",{method:"POST",headers:{Origin:origin,"Content-Type":"application/json",Cookie:cookie,"X-CSRF-Token":body.csrfToken},body:JSON.stringify(p.input)});await response.body.text();assert.equal(response.statusCode,401);assert.equal(readCandidateBundle(cfg.output,p.plan.bundleId).review,null);
    }finally{await service.close();delete process.env[env];}
}));
test("5c2真实HTTP的Origin/CSRF/重复键/权限/退出边界及精确请求查询", () => fixture(async f => {
    const p=await prepared(f),token="candidate-web-synthetic-token-long-32-characters",env="CANDIDATE_WEB_TEST_TOKEN";process.env[env]=token;
    const cfg=parseProjectConfig({...f.cfg,server:{host:"127.0.0.1",port:0,tokenEnv:env}});let executors=0;
    const service=await startProjectServer(cfg,async()=>{executors++;throw new Error("unexpected executor");}),origin=`http://127.0.0.1:${(service.server.address() as import("node:net").AddressInfo).port}`;
    const send=async(route:string,method:"GET"|"POST"|"DELETE"="GET",body?:unknown,cookie?:string,csrf?:string,foreign=false,raw?:string)=>{const r=await request(origin+"/ui-api/v1/"+route,{method,headers:{Origin:foreign?"http://evil.invalid":origin,...cookie?{Cookie:cookie}:{},...csrf?{"X-CSRF-Token":csrf}:{},...(body!==undefined||raw)?{"Content-Type":"application/json"}:{}},body:raw??(body===undefined?undefined:JSON.stringify(body))});return{code:r.statusCode,headers:r.headers,body:JSON.parse(await r.body.text()) as Record<string,unknown>};};
    try{
        assert.equal((await send("candidate-commands/"+p.input.requestId)).code,401);const login=await send("session","POST",{token}),cookie=String(login.headers["set-cookie"]).split(";")[0]!,csrf=String(login.body.csrfToken);
        assert.equal((await send("capabilities","GET",undefined,cookie)).body.candidateImport,true);assert.equal((await send("session","GET",undefined,cookie)).body.candidateReview,true);
        assert.equal((await send("commands/candidate-review","POST",p.input,cookie)).code,403);assert.equal((await send("commands/candidate-review","POST",p.input,cookie,csrf,true)).code,403);
        assert.equal((await send("commands/candidate-review","POST",undefined,cookie,csrf,false,'{"version":1,"version":1}')).code,400);
        assert.equal((await send("commands/candidate-review","POST",{...p.input,path:"../"},cookie,csrf)).code,400);
        const reviewed=await send("commands/candidate-review","POST",p.input,cookie,csrf);assert.equal(reviewed.code,200);assert.equal(reviewed.body.authority,"committed");
        const imported=p.importInput((reviewed.body.outcome as {reviewHash:string}).reviewHash),result=await send("commands/candidate-import","POST",imported,cookie,csrf);assert.equal(result.body.authority,"committed");
        const before=snapshot(cfg.output);assert.equal((await send("candidate-commands/"+imported.requestId,"GET",undefined,cookie)).body.authority,"committed");assert.equal((await send("commands/candidate-import","POST",imported,cookie,csrf)).code,200);assert.deepEqual(snapshot(cfg.output),before);
        await send("session","DELETE",undefined,cookie,csrf);assert.equal((await send("candidate-commands/"+imported.requestId,"GET",undefined,cookie)).code,401);assert.equal(executors,0);
    }finally{await service.close();delete process.env[env];}
}));
