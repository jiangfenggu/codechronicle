/** 别名评分验收：原生同一资格、固定query/正文、本机embedding请求；合成样例不作为真实同义效果。 */
import { test } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger, bindEvidence, knowledgeMemoryCandidates, acceptedKnowledgeContext } from "./domain-store";
import { parseScenarioRule } from "./scenario-rules";
import { planTerms, proposeTerm, reviewTerm } from "./terms";
import { readTermBundle } from "./term-store";
import { projectContext } from "./context";
import { ragContext } from "./rag";
import { directMemoryEligibility } from "./memory-eligibility";
import { createScenarioSession } from "./scenario-session";
import { TermAliasSession, aliasMatches } from "./term-alias";
import { parseAliasTrace } from "./term-alias-trace";
import { inspectProjectStorage } from "./storage-inspect";
import { benchmarkTaskConfig } from "./memory-benchmark-native";
import { hash } from "./paths";
import { Git } from "../git";
import { appendEvents } from "./events";
import { bindExperience, saveExperiences, experienceMemoryCandidates, acceptedExperienceContext } from "./experience-store";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { TermRevision } from "./term-types";
interface Fixture {
    cfg: ProjectConfig;
    index: ProjectIndex;
    base: string;
    term: TermRevision;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "term-alias-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const checkout=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), memoryEvolution: { enabled: true }, memoryGovernance: { scenario: { mode: "enforce" } } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        const common = { revision: 1, kind: "rule" as const, evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "accepted" as const, origin: "human" as const, rationale: "合成材料，不是独立人审", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" as const, scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) };
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ ...common, id: "a".repeat(24), title: "checkout 收银", statement: "checkout 收银，下单。" }, { ...common, id: "b".repeat(24), title: "收银处理", statement: "收银的合成实现说明。" }, { ...common, id: "c".repeat(24), title: "收银禁止例", statement: "checkout 收银 rejected", decision: "rejected" }] });
        const p = await planTerms(cfg, { scope: "root", language: "zh-hans", references: [`K:${"a".repeat(24)}:1`], phrases: ["收银", "下单"] }), b = readTermBundle(cfg.output, p.analysisId)!.bundle!, draft = await proposeTerm(cfg, { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: [b.candidates.find(c => c.normalized === "checkout")!.id, b.candidates.find(c => c.normalized === "收银")!.id], canonicalForm: "checkout", note: "合成别名", operationId: "1".repeat(32) }), accepted = await reviewTerm(cfg, { termId: draft.revision.termId, revision: 1, expectedHash: draft.revision.recordHash, decision: "accept", note: "合成明确同义确认", operationId: "2".repeat(32) });
        await action({ cfg, index, base, term: accepted.revision });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("term-alias-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const on = (cfg: ProjectConfig) => ({ ...cfg, memoryEvolution: { ...cfg.memoryEvolution!, aliasRanking: true } });
test("纯词法别名只增加合格候选评分；同步/异步query事实/资格和原正文保持", () => fixture(async (f) => {
    const query = "checkout", cfg = on(f.cfg), before = projectContext(f.index, query, f.cfg), after = projectContext(f.index, query, cfg);
    assert.deepEqual(after.trace.scenario!.eligibleReferences, before.trace.scenario!.eligibleReferences);
    assert.equal(after.trace.queryHash, hash(query));
    assert.equal(after.trace.scenario!.snapshotHash, before.trace.scenario!.snapshotHash);
    assert.equal(after.trace.aliases!.uses.length, 1);
    assert.equal(after.trace.aliases!.scores.find(s => s.reference === `K:${"b".repeat(24)}:1`)!.bonus, 0.25);
    assert.ok(!after.evidence.has(`K:${"c".repeat(24)}:1`));
    assert.ok(after.text.includes("收银的合成实现说明。"));
    assert.deepEqual((await ragContext(f.index, query, cfg)).trace.aliases, after.trace.aliases);
    const eligibility = directMemoryEligibility(f.index, cfg, query);
    const native = knowledgeMemoryCandidates(f.index, cfg, query, eligibility);
    assert.deepEqual(native.map(c => c.text), knowledgeMemoryCandidates(f.index, f.cfg, query).map(c => c.text));
    assert.equal(acceptedKnowledgeContext(f.index, cfg, query, 10000).text, acceptedKnowledgeContext(f.index, f.cfg, query, 10000, new Map(native.map(c => [c.reference, c.lexicalScore + (c.text.includes("收银") ? 0.25 : 0)]))).text);
}));
test("开关关闭不读术语，开启却损坏/缺候选包应失败，不能默默fallback", () => fixture(async (f) => {
    const file = path.join(f.cfg.output, "knowledge/terms.json"), original = fs.readFileSync(file);
    fs.writeFileSync(file, "broken");
    assert.ok(projectContext(f.index, "checkout", f.cfg).text);
    assert.throws(() => projectContext(f.index, "checkout", on(f.cfg)));
    fs.writeFileSync(file, original);
    fs.unlinkSync(path.join(f.cfg.output, `evolution/term-candidates/${f.term.analysisId}/manifest.json`));
    assert.throws(() => projectContext(f.index, "checkout", on(f.cfg)));
}));
test("撤销/范围外/当前任务不合格的术语来源不参与评分，不泄漏范围外原词", () => fixture(async (f) => {
    const cfg = on(f.cfg), allowed = new Set([`K:${"a".repeat(24)}:1`, `K:${"b".repeat(24)}:1`]);
    const outside = new TermAliasSession(f.index, cfg, "checkout", new Set(["other"]), allowed);
    assert.deepEqual(outside.trace().uses, []);
    assert.deepEqual(outside.trace().ignored, []);
    const limited = new TermAliasSession(f.index, cfg, "checkout", new Set(["root"]), new Set([`K:${"b".repeat(24)}:1`]));
    assert.equal(limited.trace().uses.length, 0);
    assert.equal(limited.trace().ignored[0]!.reason, "source-not-eligible-this-task");
    await reviewTerm(f.cfg, { termId: f.term.termId, revision: f.term.revision, expectedHash: f.term.recordHash, decision: "revoke", note: "合成收回", operationId: "3".repeat(32) });
    const ctx = projectContext(f.index, "checkout", cfg);
    assert.equal(ctx.trace.aliases!.uses.length, 0);
    assert.equal(ctx.trace.aliases!.ignored[0]!.reason, "not-accepted-active");
}));
test("任务会话发布前复核术语；mode off也不能在await后接受被撤销别名", () => fixture(async (f) => {
    const cfg = on(f.cfg), session = createScenarioSession(f.index, cfg, "ask", "checkout");
    await ragContext(f.index, "checkout", cfg, [], { scenarioSession: session });
    await reviewTerm(f.cfg, { termId: f.term.termId, revision: f.term.revision, expectedHash: f.term.recordHash, decision: "revoke", note: "请求中收回", operationId: "3".repeat(32) });
    await assert.rejects(() => session.verify());
    assert.throws(() => session.assertCurrent());
}));
test("ASCII完整边界、全角、emoji和中文原子串匹配不递归改写query", () => fixture(async (f) => {
    assert.equal(aliasMatches("repayment", "pay"), false);
    assert.equal(aliasMatches("payNow", "pay"), false);
    assert.equal(aliasMatches("PAY now", "pay"), true);
    assert.equal(aliasMatches("ＣＨＥＣＫＯＵＴ", "checkout"), true);
    assert.equal(aliasMatches("😀付款", "😀"), true);
    assert.equal(aliasMatches("不可下单", "下单"), true);
    const query = "checkout", cfg = on(f.cfg);
    assert.equal(projectContext(f.index, query, cfg).trace.queryHash, hash(query));
    assert.equal(projectContext(f.index, "下单", cfg).trace.aliases!.uses.length, 0);
}));
test("实际向量服务收到原query和同一合格原文；别名只改变本地词法榜单", () => fixture(async (f) => {
    const received: string[][] = [];
    const server = http.createServer((req, res) => { const chunks: Buffer[] = []; req.on("data", c => chunks.push(c)); req.on("end", () => { const body = JSON.parse(Buffer.concat(chunks).toString()); received.push(body.input); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: body.input.map((_: string, i: number) => ({ index: i, embedding: [1, i + 1] })) })); }); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    try {
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, base = parseProjectConfig({ ...f.cfg, rag: { embedding: { baseUrl: url, model: "synthetic" }, memory: { enabled: true } } }), cfg = on(base);
        const eligibility = directMemoryEligibility(f.index, cfg, "checkout"), candidates = knowledgeMemoryCandidates(f.index, cfg, "checkout", eligibility), scores = eligibility.aliasScores(candidates)!, { rankMemories } = await import("./memory-retrieval");
        const before = structuredClone(candidates);
        await rankMemories(cfg, "checkout", candidates.map(c => ({ ...c, lexicalScore: scores.get(c.reference)! })));
        assert.deepEqual(received.flat(), ["checkout", ...before.map(c => c.text)]);
        assert.deepEqual(candidates, before);
        eligibility.assert(f.index, cfg, "checkout");
    }
    finally {
        await new Promise<void>(r => server.close(() => r()));
    }
}));
test("读取后术语/实际源码/文件mode或完整候选变动拒绝，E4b不偷偷用新排名", () => fixture(async (f) => {
    const cfg = on(f.cfg), e = directMemoryEligibility(f.index, cfg, "checkout"), c = knowledgeMemoryCandidates(f.index, cfg, "checkout", e);
    e.aliasScores(c);
    assert.throws(() => e.aliasScores([{ ...c[0]!, text: "changed" }]));
    assert.throws(() => e.aliasScores([{ ...c[0]!, reference: `K:${"c".repeat(24)}:1` }]));
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift");
    assert.throws(() => e.assert(f.index, cfg, "checkout"));
    assert.throws(() => benchmarkTaskConfig(cfg, {} as never, {} as never));
    assert.throws(() => projectContext(f.index, "checkout", cfg, [], { boundary: { repositories: ["root"], files: ["root/app.ts"], memoryReferences: c.map(x => x.reference) } }));
}));
test("历史任务保留所用T修订/候选，撤销后轨迹仍可核对；伪造使用拒绝", () => fixture(async (f) => {
    const trace = projectContext(f.index, "checkout", on(f.cfg)).trace, folder = path.join(f.cfg.output, "runs", "11111111-1111-4111-8111-111111111111");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "retrieval.json"), JSON.stringify([trace]));
    await reviewTerm(f.cfg, { termId: f.term.termId, revision: f.term.revision, expectedHash: f.term.recordHash, decision: "revoke", note: "later", operationId: "3".repeat(32) });
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.references.some(r => r.reason === "retained-term-revisions"));
    const { readTermLedger } = await import("./term-store");
    const ledger = readTermLedger(f.cfg.output, f.index.projectId!);
    parseAliasTrace(trace.aliases, ledger);
    const forged = structuredClone(trace.aliases!);
    forged.uses[0]!.recordHash = "0".repeat(64);
    assert.throws(() => parseAliasTrace(forged, ledger));
}));
test("最多8个单层别名且稳定记录遗漏，重复目标词不叠加贡献", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions[0]!.statement = "checkout " + Array.from({ length: 10 }, (_, i) => `alias${i}`).join(" ");
    ledger.revisions[1]!.statement = Array.from({ length: 10 }, (_, i) => `alias${i}`).join(" ");
    saveKnowledgeLedger(f.cfg, ledger);
    const planned = await planTerms(f.cfg, { scope: "root", language: "en", references: [`K:${"a".repeat(24)}:1`], phrases: [] }), bundle = readTermBundle(f.cfg.output, planned.analysisId)!.bundle!;
    for (let i = 0; i < 10; i++) {
        const canonical = `alias${i}`, p = await proposeTerm(f.cfg, { analysisId: planned.analysisId, analysisHash: planned.bundleHash, candidateIds: [bundle.candidates.find(c => c.normalized === "checkout")!.id, bundle.candidates.find(c => c.normalized === canonical)!.id], canonicalForm: canonical, note: "合成", operationId: (10 + i * 2).toString(16).padStart(32, "0") });
        await reviewTerm(f.cfg, { termId: p.revision.termId, revision: 1, expectedHash: p.revision.recordHash, decision: "accept", note: "合成", operationId: (11 + i * 2).toString(16).padStart(32, "0") });
    }
    const result = projectContext(f.index, "checkout", on(f.cfg)).trace.aliases!;
    assert.equal(result.uses.length, 8);
    assert.equal(result.budgetOmitted.length, 2);
    assert.equal(result.scores.find(s => s.reference === `K:${"b".repeat(24)}:1`)!.bonus, 2);
    assert.deepEqual(projectContext(f.index, "checkout", on(f.cfg)).trace.aliases, result);
    assert.equal(projectContext(f.index, "alias0", on(f.cfg)).trace.aliases!.uses.length, 1);
}));
test("同一目标词多个accepted术语仅计一次，候选不因alias文字扩大", () => fixture(async (f) => {
    const b = readTermBundle(f.cfg.output, f.term.analysisId)!.bundle!, p = await proposeTerm(f.cfg, { analysisId: b.analysisId, analysisHash: b.bundleHash, candidateIds: f.term.candidateIds, canonicalForm: "收银", note: "同义重复", operationId: "3".repeat(32) });
    await reviewTerm(f.cfg, { termId: p.revision.termId, revision: 1, expectedHash: p.revision.recordHash, decision: "accept", note: "合成", operationId: "4".repeat(32) });
    const result = projectContext(f.index, "checkout", on(f.cfg));
    assert.equal(result.trace.aliases!.uses.length, 2);
    assert.equal(result.trace.aliases!.scores.find(s => s.reference === `K:${"b".repeat(24)}:1`)!.bonus, 0.25);
    assert.equal(result.trace.aliases!.scores.length, 2);
}));
test("外部embedding等待期间撤销终止旧资格，失败不变更原文或自动重试", () => fixture(async (f) => {
    let calls = 0;
    const server = http.createServer((req, res) => { const chunks: Buffer[] = []; req.on("data", c => chunks.push(c)); req.on("end", () => void (async () => { calls++; const body = JSON.parse(Buffer.concat(chunks).toString()); await reviewTerm(f.cfg, { termId: f.term.termId, revision: f.term.revision, expectedHash: f.term.recordHash, decision: "revoke", note: "async drift", operationId: "3".repeat(32) }); res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: body.input.map((_: string, i: number) => ({ index: i, embedding: [1, i + 1] })) })); })().catch(e => { res.statusCode = 500; res.end(JSON.stringify({ error: String(e) })); })); });
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    try {
        const cfg = on(parseProjectConfig({ ...f.cfg, rag: { embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "test" }, memory: { enabled: true } } })), eligibility = directMemoryEligibility(f.index, cfg, "checkout"), c = knowledgeMemoryCandidates(f.index, cfg, "checkout", eligibility), scores = eligibility.aliasScores(c)!;
        await (await import("./memory-retrieval")).rankMemories(cfg, "checkout", c.map(c => ({ ...c, lexicalScore: scores.get(c.reference)! })));
        assert.throws(() => eligibility.assert(f.index, cfg, "checkout"));
        assert.equal(calls, 1);
    }
    finally {
        await new Promise<void>(r => server.close(() => r()));
    }
}));
test("真实多仓库同形词仅在术语自身仓库评分，合格集合保持全原范围", () => fixture(async (f) => {
    const git = new Git(f.cfg.gitExe, 30000);
    for (const name of ["one", "two"]) {
        const dir = path.join(f.cfg.root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "a.ts"), "export const pay=1;\n");
        await git.raw(dir, ["init", "--quiet"]);
    }
    f.index = await buildProjectIndex(f.cfg);
    const repos = f.index.repositories.filter(r => r.id !== "root"), sample = loadKnowledgeLedger(f.cfg).revisions[0]!;
    saveKnowledgeLedger(f.cfg, { version: 2, appliedOperations: [], revisions: [{ ...sample, id: "a".repeat(24), title: "checkout 收银", statement: "checkout 收银", evidence: [`F:${repos[0]!.id}/a.ts`], anchors: bindEvidence(f.index, [`F:${repos[0]!.id}/a.ts`]) }, { ...sample, id: "b".repeat(24), title: "收银", statement: "收银", evidence: [`F:${repos[1]!.id}/a.ts`], anchors: bindEvidence(f.index, [`F:${repos[1]!.id}/a.ts`]) }] });
    const p = await planTerms(f.cfg, { scope: repos[0]!.id, language: "zh-hans", references: [`K:${"a".repeat(24)}:1`], phrases: ["收银"] }), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!, d = await proposeTerm(f.cfg, { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: bundle.candidates.filter(c => ["checkout", "收银"].includes(c.normalized)).map(c => c.id), canonicalForm: "checkout", note: "scope词", operationId: "3".repeat(32) });
    await reviewTerm(f.cfg, { termId: d.revision.termId, revision: 1, expectedHash: d.revision.recordHash, decision: "accept", note: "scope确认", operationId: "4".repeat(32) });
    const cfg = on(f.cfg), e = directMemoryEligibility(f.index, cfg, "checkout", new Set(repos.map(r => r.id))), c = knowledgeMemoryCandidates(f.index, cfg, "checkout", e), scores = e.aliasScores(c)!;
    assert.equal(c.length, 2);
    assert.equal(scores.get(`K:${"b".repeat(24)}:1`), 0);
    assert.equal(e.aliases!.trace().scores.find(s => s.reference === `K:${"b".repeat(24)}:1`)!.terms.length, 0);
}));
test("X零词法分可因有效别名入选，原文反例不变，来源事件改变后停止评分", () => fixture(async (f) => {
    const artifact = path.join(f.cfg.output, "synthetic-alias-event.txt");
    fs.writeFileSync(artifact, "test");
    const event = appendEvents(f.cfg, [{ kind: "audit", artifact: { path: "synthetic-alias-event.txt", hash: hash("test") }, repositories: ["root"], source: "synthetic", occurredAt: "2026-11-07T00:00:00.000Z", summary: "test", outcome: "unverified", evidence: ["F:root/app.ts"] }])[0]!, draft = { title: "收银处理经验", problem: "收银", conditions: ["仅合成"], solution: "核对收银", contraindications: ["退款不适用"], repositories: ["root"], sourceEvents: [event.id], evidence: ["F:root/app.ts"], scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) };
    saveExperiences(f.cfg, { version: 2, appliedOperations: [], revisions: [{ ...draft, id: "d".repeat(24), revision: 1, decision: "accepted", origin: "human", lifecycle: "active", createdAt: "2026-11-07T00:00:00.000Z", rationale: "synthetic", project: f.index.projectId!, ...bindExperience(draft, f.index, f.cfg) }] });
    const p = await planTerms(f.cfg, { scope: "root", language: "en", references: [`K:${"a".repeat(24)}:1`], phrases: ["收银"] }), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!, d = await proposeTerm(f.cfg, { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: bundle.candidates.filter(c => ["checkout", "收银"].includes(c.normalized)).map(c => c.id), canonicalForm: "checkout", note: "新分析", operationId: "3".repeat(32) });
    await reviewTerm(f.cfg, { termId: d.revision.termId, revision: 1, expectedHash: d.revision.recordHash, decision: "accept", note: "test", operationId: "4".repeat(32) });
    const cfg = on(f.cfg), repos = new Set(["root"]), e = directMemoryEligibility(f.index, cfg, "checkout", repos), c = experienceMemoryCandidates(f.index, cfg, "checkout", repos, e);
    assert.equal(c[0]!.lexicalScore, 0);
    const before = acceptedExperienceContext(f.index, f.cfg, "checkout", repos, 10000), after = acceptedExperienceContext(f.index, cfg, "checkout", repos, 10000, undefined, e);
    assert.equal(before.evidence.length, 0);
    assert.equal(after.evidence.length, 1);
    assert.ok(after.text.includes("退款不适用"));
    fs.appendFileSync(path.join(f.cfg.output, "knowledge/engineering-events.json"), " ");
    assert.throws(() => e.assert(f.index, cfg, "checkout", repos));
}));
