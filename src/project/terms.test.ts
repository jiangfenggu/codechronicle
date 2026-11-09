/** MEMORY-3a 集成验收：临时原生K/X、人审接口、真实文件和备份；没有模型/embedding/业务执行。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger, bindEvidence, acceptedKnowledgeContext } from "./domain-store";
import { Git } from "../git";
import { reviewKnowledge } from "./domain";
import { bindExperience, saveExperiences } from "./experience-store";
import { reviewExperience } from "./experience";
import { appendEvents } from "./events";
import { projectIdentity } from "./identity";
import { planTerms, proposeTerm, reviewTerm, inspectTerms, inspectTermCandidates } from "./terms";
import { readTermBundle, readTermLedger, termBundleDirectory } from "./term-store";
import { normalizeTerm, parseTermBundle, parseTermLedger, extractTermCandidates } from "./term-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { ProjectQueryService } from "./query-service";
import { projectMain } from "./cli";
import { hash } from "./paths";
import { withCancellation } from "../cancellation";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { TermRequest, TermDraftInput, TermReviewInput } from "./term-types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
    request: TermRequest;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "terms-test-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const checkout = 1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), memoryEvolution: { enabled: true } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "Checkout 结算", statement: "😀 Ｃｈｅｃｋｏｕｔ checkout 下单；不可下单。user_id order-id <script>。</script>", evidence, anchors: bindEvidence(index, evidence), uncertainties: ["合成"], decision: "candidate", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成材料，不代表真实人审", lifecycle: "active" }] });
        await reviewKnowledge(index, cfg, { id: "a".repeat(24), revision: 1, decision: "accept", note: "合成原生人审接口" });
        await action({ base, cfg, index, request: { scope: "root", language: "zh-hans", references: [`K:${"a".repeat(24)}:2`], phrases: ["😀", "下单"] } });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("terms-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function draft(f: Fixture): Promise<TermDraftInput> { const p = await planTerms(f.cfg, f.request), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!; return { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: [bundle.candidates.find(c => c.normalized === "checkout")!.id, bundle.candidates.find(c => c.normalized === "下单")!.id], canonicalForm: "checkout", note: "人工组合教学别名候选，尚未接受", operationId: "1".repeat(32) }; }
const reviewInput = (r: Awaited<ReturnType<typeof proposeTerm>>["revision"], decision: TermReviewInput["decision"] = "accept", operationId = "2".repeat(32)): TermReviewInput => ({ termId: r.termId, revision: r.revision, expectedHash: r.recordHash, decision, note: "独立术语审核，仅教学", operationId });
test("默认关闭/排名需显式启用，未建立术语只读不建库不写入", () => fixture(async (f) => {
    assert.throws(() => parseProjectConfig({ ...f.cfg, memoryEvolution: { enabled: false, aliasRanking: true } }));
    await assert.rejects(() => planTerms({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, enabled: false } }, f.request));
    const missing = { ...f.cfg, output: path.join(f.base, "missing") };
    assert.equal((await inspectTerms(missing)).status, "not-built");
    assert.equal(fs.existsSync(missing.output), false);
}));
test("原词NFKC归组与UTF16出处保持，emoji/中文/否定/标点不同且输入未改变", () => fixture(async (f) => {
    const before = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), source = snapshot(f.cfg.root), p = await planTerms(f.cfg, f.request), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!;
    const c = bundle.candidates.find(c => c.normalized === "checkout")!;
    assert.ok(c.occurrences.some(o => o.original === "Ｃｈｅｃｋｏｕｔ"));
    assert.ok(bundle.candidates.some(c => c.normalized === "不可下单"));
    assert.ok(bundle.candidates.some(c => c.normalized === "order-id"));
    assert.ok(bundle.candidates.some(c => c.normalized === "user_id"));
    const emoji = bundle.candidates.find(c => c.normalized === "😀")!.occurrences[0]!;
    assert.equal(emoji.start, 0);
    assert.equal(emoji.end, 2);
    for (const c of bundle.candidates)
        for (const o of c.occurrences) {
            const field = bundle.sources.find(s => s.reference === o.reference)!.fields.find(f => f.field === o.field)!;
            assert.equal(field.text.slice(o.start, o.end), o.original);
            assert.equal(hash(o.original), o.textHash);
        }
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), before);
    assert.deepEqual(snapshot(f.cfg.root), source);
    assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/terms.json")), false);
    const native = snapshot(f.cfg.output);
    assert.equal((await inspectTermCandidates(f.cfg, p.analysisId)).status, "complete");
    assert.deepEqual(snapshot(f.cfg.output), native);
    assert.equal(normalizeTerm(" Ａ "), "a");
}));
test("白名单明确，旧修订/候选/驳回/归档/跨范围与无出处短语均拒绝", () => fixture(async (f) => {
    for (const request of [{ ...f.request, references: [`K:${"a".repeat(24)}:1`] }, { ...f.request, scope: "other" }, { ...f.request, references: [] }, { ...f.request, phrases: ["没有实际出处"] }, { ...f.request, phrases: ["\ud83d"] }])
        await assert.rejects(() => planTerms(f.cfg, request));
    const ledger = loadKnowledgeLedger(f.cfg);
    for (const change of [{ decision: "candidate" as const, lifecycle: "active" as const }, { decision: "rejected" as const, lifecycle: "active" as const }, { decision: "accepted" as const, lifecycle: "archived" as const }]) {
        Object.assign(ledger.revisions.at(-1)!, change);
        saveKnowledgeLedger(f.cfg, ledger);
        await assert.rejects(() => planTerms(f.cfg, f.request));
    }
}));
test("人工组合候选→接受→撤销，所有修订/回执一次追加，原KX及检索输入不改", () => fixture(async (f) => {
    const d = await draft(f), before = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), p = await proposeTerm(f.cfg, d);
    assert.equal(p.revision.decision, "candidate");
    assert.ok(p.revision.originalForms.includes("下单"));
    const accepted = await reviewTerm(f.cfg, reviewInput(p.revision));
    assert.equal(accepted.revision.decision, "accepted");
    const revoked = await reviewTerm(f.cfg, reviewInput(accepted.revision, "revoke", "3".repeat(32)));
    assert.equal(revoked.revision.lifecycle, "revoked");
    const ledger = readTermLedger(f.cfg.output, projectIdentity(f.cfg));
    assert.equal(ledger.revisions.length, 3);
    assert.equal(ledger.appliedOperations.length, 3);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), before);
    const history = await inspectTerms(f.cfg, p.revision.termId);
    assert.equal(history.items.length, 3);
    assert.ok(history.items.every(i => i.ranking === "disabled"));
    assert.deepEqual(history.items.map(i => i.latest), [false, false, true]);
}));
test("接受/驳回仅候选，撤销仅accepted，精确版本/摘要/请求ID不能重绑", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), before = snapshot(f.cfg.output);
    assert.equal((await proposeTerm(f.cfg, d)).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => proposeTerm(f.cfg, { ...d, note: "changed" }));
    await assert.rejects(() => reviewTerm(f.cfg, reviewInput(p.revision, "revoke")));
    await assert.rejects(() => reviewTerm(f.cfg, { ...reviewInput(p.revision), expectedHash: "f".repeat(64) }));
    const rejected = await reviewTerm(f.cfg, reviewInput(p.revision, "reject"));
    await assert.rejects(() => reviewTerm(f.cfg, reviewInput(rejected.revision, "accept", "3".repeat(32))));
    const saved = snapshot(f.cfg.output);
    await reviewTerm(f.cfg, reviewInput(p.revision, "reject"));
    assert.deepEqual(snapshot(f.cfg.output), saved);
}));
test("重命名修订保持termId/初始词，回到candidate需独立接受，不覆盖历史", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), accepted = await reviewTerm(f.cfg, reviewInput(p.revision)), changed = await proposeTerm(f.cfg, { ...d, termId: accepted.revision.termId, revision: accepted.revision.revision, expectedHash: accepted.revision.recordHash, canonicalForm: "下单", operationId: "3".repeat(32) }, true);
    assert.equal(changed.revision.termId, p.revision.termId);
    assert.equal(changed.revision.initialForm, "checkout");
    assert.equal(changed.revision.canonicalForm, "下单");
    assert.equal(changed.revision.decision, "candidate");
    assert.equal(readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.length, 3);
    await assert.rejects(() => proposeTerm(f.cfg, { ...d, operationId: "4".repeat(32) }));
}));
test("未读取候选、伪canonical、语言/scope切换和额外字段不能写术语", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d);
    for (const bad of [{ ...d, candidateIds: ["0".repeat(32)], operationId: "3".repeat(32) }, { ...d, canonicalForm: "凭空原词", operationId: "3".repeat(32) }, { ...d, actor: "admin" }])
        await assert.rejects(() => proposeTerm(f.cfg, bad));
    const other = await planTerms(f.cfg, { ...f.request, language: "en" }), b = readTermBundle(f.cfg.output, other.analysisId)!.bundle!;
    await assert.rejects(() => proposeTerm(f.cfg, { ...d, analysisId: other.analysisId, analysisHash: b.bundleHash, candidateIds: [b.candidates.find(c => c.normalized === "checkout")!.id], termId: p.revision.termId, revision: 1, expectedHash: p.revision.recordHash, operationId: "3".repeat(32) }, true));
}));
test("来源变化不能接受旧候选，已接受可明确撤销但保留旧出处", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), accepted = await reviewTerm(f.cfg, reviewInput(p.revision));
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift");
    assert.equal((await inspectTermCandidates(f.cfg, d.analysisId)).status, "stale");
    const result = await inspectTerms(f.cfg);
    assert.equal(result.items[0]!.sourceCurrent, false);
    const revoked = await reviewTerm(f.cfg, reviewInput(accepted.revision, "revoke", "3".repeat(32)));
    assert.equal(revoked.revision.decision, "revoked");
    assert.deepEqual(revoked.revision.sourceOccurrences, accepted.revision.sourceOccurrences);
    await assert.rejects(() => proposeTerm(f.cfg, { ...d, operationId: "4".repeat(32) }));
}));
test("写入前变更/取消拒绝，写入后应答丢失凭同原子回执只读核对", () => fixture(async (f) => {
    const d = await draft(f), controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => proposeTerm(f.cfg, d, false, { beforeCommit: () => controller.abort() })));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/terms.json")), false);
    await assert.rejects(() => proposeTerm(f.cfg, d, false, { afterCommit: () => { throw new Error("response lost"); } }));
    const before = snapshot(f.cfg.output);
    assert.equal((await proposeTerm(f.cfg, d)).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal(readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.length, 1);
}));
test("候选/原生账本发布期间漂移不静默刷新摘要，失败资料保留", () => fixture(async (f) => {
    await assert.rejects(() => planTerms(f.cfg, f.request, { beforeCommit: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift") }));
    const ids = fs.readdirSync(path.join(f.cfg.output, "evolution/term-candidates"));
    assert.equal((await inspectTermCandidates(f.cfg, ids[0]!)).status, "failed");
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => planTerms(f.cfg, f.request));
}));
test("候选区间/来源/覆盖篡改即使重算外层摘要也拒绝", () => fixture(async (f) => {
    const d = await draft(f), bundle = readTermBundle(f.cfg.output, d.analysisId)!.bundle!;
    for (const mutate of [(b: typeof bundle) => b.candidates[0]!.occurrences[0]!.start++, (b: typeof bundle) => b.coverage.occurrences++, (b: typeof bundle) => b.sources[0]!.recordHash = "0".repeat(64)]) {
        const b = structuredClone(bundle);
        mutate(b);
        const { bundleHash, ...body } = b;
        b.bundleHash = digest(body);
        assert.throws(() => parseTermBundle(b));
    }
}));
test("账本缺回执、重复输出、旧来源改写和坏字段拒绝，损坏不当空账本", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d);
    await reviewTerm(f.cfg, reviewInput(p.revision));
    const ledger = readTermLedger(f.cfg.output, projectIdentity(f.cfg));
    for (const mutate of [(l: typeof ledger) => l.appliedOperations.pop(), (l: typeof ledger) => l.revisions[1]!.canonicalForm = "changed", (l: typeof ledger) => l.appliedOperations[1]!.outputReference = l.appliedOperations[0]!.outputReference]) {
        const changed = structuredClone(ledger);
        mutate(changed);
        assert.throws(() => parseTermLedger(changed, ledger.projectId));
    }
    const file = path.join(f.cfg.output, "knowledge/terms.json");
    fs.writeFileSync(file, "broken");
    await assert.rejects(() => inspectTerms(f.cfg));
    await assert.rejects(() => proposeTerm(f.cfg, d));
    assert.equal(fs.readFileSync(file, "utf8"), "broken");
}));
test("候选和账本链接/硬链接、额外文件、输入输出预算不能绕过", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), file = path.join(f.cfg.output, "knowledge/terms.json");
    fs.linkSync(file, path.join(f.base, "alias"));
    await assert.rejects(() => inspectTerms(f.cfg));
    await assert.rejects(() => reviewTerm(f.cfg, reviewInput(p.revision)));
    fs.unlinkSync(path.join(f.base, "alias"));
    const dir = path.join(f.cfg.output, termBundleDirectory(d.analysisId));
    fs.writeFileSync(path.join(dir, "unknown.json"), "{}");
    await assert.rejects(() => inspectTermCandidates(f.cfg, d.analysisId));
    await assert.rejects(() => planTerms({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, maxInputBytes: 4096 } }, f.request));
    const source = { reference: f.request.references[0]!, recordHash: "a".repeat(64), repositories: ["root"], fields: [{ field: "statement", text: Array.from({ length: 2001 }, (_, i) => `word${i}`).join(" ") }] };
    assert.throws(() => extractTermCandidates({ ...f.request, phrases: [] }, [source]));
}));
test("X条件/反例独立字段区间与实际产物绑定；失效事件不能被术语接受", () => fixture(async (f) => {
    const relative = "audits/synthetic.txt", file = path.join(f.cfg.output, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic");
    const event = appendEvents(f.cfg, [{ kind: "audit", repositories: ["root"], source: relative, occurredAt: "2026-11-07T00:00:00.000Z", summary: "合成", outcome: "unverified", evidence: ["F:root/app.ts"], artifact: { path: relative, hash: hash("synthetic") } }])[0]!, draft = { title: "支付术语", problem: "边界", conditions: ["只在 checkout 使用"], solution: "核对支付", contraindications: ["不在退款中使用 checkout"], repositories: ["root"], sourceEvents: [event.id], evidence: ["F:root/app.ts"] };
    saveExperiences(f.cfg, { version: 2, appliedOperations: [], revisions: [{ ...draft, id: "b".repeat(24), revision: 1, decision: "candidate", origin: "human", lifecycle: "active", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成", project: projectIdentity(f.cfg), ...bindExperience(draft, f.index, f.cfg) }] });
    await reviewExperience(f.index, f.cfg, { id: "b".repeat(24), revision: 1, decision: "accept", note: "合成接口" });
    const request = { ...f.request, references: [`X:${"b".repeat(24)}:2`], phrases: [] }, p = await planTerms(f.cfg, request), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!, c = bundle.candidates.find(c => c.normalized === "checkout")!;
    assert.ok(c.occurrences.some(o => o.field === "contraindications/0"));
    assert.ok(c.occurrences.some(o => o.field === "conditions/0"));
    fs.appendFileSync(file, "changed");
    await assert.rejects(() => proposeTerm(f.cfg, { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: [c.id], canonicalForm: "checkout", note: "合成", operationId: "1".repeat(32) }));
}));
test("术语历史/候选纳入严格保护闭包，完整备份与恢复不自动审核或提取", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d);
    await reviewTerm(f.cfg, reviewInput(p.revision));
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.files.some(row => row.path === "knowledge/terms.json" && row.protected && row.category === "authority"));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const bp = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), r = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") }), cfg = { ...f.cfg, output: r.directory }, before = snapshot(cfg.output);
    assert.equal((await inspectTerms(cfg)).items[0]!.record.decision, "accepted");
    assert.deepEqual(snapshot(cfg.output), before);
}));
test("Web术语和候选分页只读，游标/字节漂移/越界参数拒绝", () => fixture(async (f) => {
    const d = await draft(f);
    await proposeTerm(f.cfg, d);
    const q = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output), first = await q.query("term-candidates", { analysisId: d.analysisId, limit: "1" });
    assert.ok(first.nextCursor);
    await q.query("term-candidates", { analysisId: d.analysisId, limit: "1", cursor: first.nextCursor! });
    await q.query("terms");
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => q.query("terms", { path: "../" }));
    await assert.rejects(() => q.query("terms", {}, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, "knowledge/terms.json"), " ") }));
}));
test("CLI严格请求文件/专用参数与提取候选/提议/审核/只读历史贯通", () => fixture(async (f) => {
    const config = path.join(f.base, "config.json"), input = path.join(f.base, "input.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    fs.writeFileSync(input, JSON.stringify(f.request));
    for (const args of [["term-plan", "--config", config], ["term-inspect", "--config", config, "--term-id", "../"], ["term-inspect", "--config", config, "--term-id", "a".repeat(24), "--analysis-id", "x"], ["index", "--term-id", "a".repeat(24)]])
        await assert.rejects(() => projectMain(args));
    const writer = mock.method(process.stdout, "write", () => true);
    try {
        assert.equal(await projectMain(["term-plan", "--config", config, "--entry-file", input]), 0);
        const d = await draft(f);
        fs.writeFileSync(input, JSON.stringify(d));
        assert.equal(await projectMain(["term-propose", "--config", config, "--entry-file", input]), 0);
        const r = readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions[0]!;
        assert.equal(await projectMain(["term-review", "--config", config, "--term-id", r.termId, "--revision", "1", "--expected-hash", r.recordHash, "--decision", "accept", "--note", "合成CLI", "--operation-id", "2".repeat(32)]), 0);
        const before = snapshot(f.cfg.output);
        assert.equal(await projectMain(["term-inspect", "--config", config, "--term-id", r.termId]), 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
        fs.writeFileSync(input, '{"scope":"root","scope":"other"}');
        await assert.rejects(() => projectMain(["term-plan", "--config", config, "--entry-file", input]));
    }
    finally {
        writer.mock.restore();
    }
}));
test("术语接受/撤销不改变原query的原生词法正文与资格，未来开关仍关闭", () => fixture(async (f) => {
    const query = "checkout 下单", before = acceptedKnowledgeContext(f.index, f.cfg, query, 10000), d = await draft(f), p = await proposeTerm(f.cfg, d), a = await reviewTerm(f.cfg, reviewInput(p.revision));
    assert.deepEqual(acceptedKnowledgeContext(f.index, f.cfg, query, 10000), before);
    await reviewTerm(f.cfg, reviewInput(a.revision, "revoke", "3".repeat(32)));
    assert.deepEqual(acceptedKnowledgeContext(f.index, f.cfg, query, 10000), before);
    assert.equal(f.cfg.memoryEvolution!.aliasRanking, false);
}));
test("已存在账本发布前仅空白变化仍冲突；CLI只读来源期间变化也不报current", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), file = path.join(f.cfg.output, "knowledge/terms.json"), original = fs.readFileSync(file);
    await assert.rejects(() => reviewTerm(f.cfg, reviewInput(p.revision), { beforeCommit: () => fs.appendFileSync(file, " ") }));
    assert.equal(readTermLedger(f.cfg.output, projectIdentity(f.cfg)).revisions.length, 1);
    assert.equal(fs.readFileSync(file).length, original.length + 1);
    await assert.rejects(() => inspectTerms(f.cfg, undefined, { beforeCommit: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// changed during query") }));
}));
test("候选输出/词形/出处预算整批失败，中断分析保留且只读检查", () => fixture(async (f) => {
    await assert.rejects(() => planTerms({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, maxOutputBytes: 4096 } }, f.request));
    const ids = fs.readdirSync(path.join(f.cfg.output, "evolution/term-candidates"));
    assert.equal((await inspectTermCandidates(f.cfg, ids[0]!)).status, "failed");
    const controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => planTerms(f.cfg, f.request, { beforeCommit: () => controller.abort() })));
    const all = fs.readdirSync(path.join(f.cfg.output, "evolution/term-candidates"));
    assert.ok((await Promise.all(all.map(id => inspectTermCandidates(f.cfg, id)))).some(r => r.status === "interrupted"));
    const source = { reference: f.request.references[0]!, recordHash: "a".repeat(64), repositories: ["root"], fields: [{ field: "statement", text: "word ".repeat(10001) }] };
    assert.throws(() => extractTermCandidates({ ...f.request, phrases: [] }, [source]));
    source.fields[0]!.text = "x".repeat(257);
    assert.throws(() => extractTermCandidates({ ...f.request, phrases: [] }, [source]));
}));
test("真实双仓库同形词保持独立scope，跨范围白名单拒绝", () => fixture(async (f) => {
    const git = new Git(f.cfg.gitExe, 30000);
    for (const name of ["one", "two"]) {
        const dir = path.join(f.cfg.root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "a.ts"), "export const checkout=1;\n");
        await git.raw(dir, ["init", "--quiet"]);
    }
    f.index = await buildProjectIndex(f.cfg);
    const source = loadKnowledgeLedger(f.cfg).revisions.at(-1)!, repos = f.index.repositories.filter(r => r.id !== "root");
    assert.equal(repos.length, 2);
    saveKnowledgeLedger(f.cfg, { version: 2, appliedOperations: [], revisions: repos.map((repo, i) => ({ ...source, id: String(i + 1).repeat(24), revision: 1, title: "同形词checkout", statement: "checkout", evidence: [`F:${repo.id}/a.ts`], anchors: bindEvidence(f.index, [`F:${repo.id}/a.ts`]) })) });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
        const request = { scope: repos[i]!.id, language: "en", references: [`K:${String(i + 1).repeat(24)}:1`], phrases: [] }, p = await planTerms(f.cfg, request), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!, candidate = bundle.candidates.find(c => c.normalized === "checkout")!, term = await proposeTerm(f.cfg, { analysisId: p.analysisId, analysisHash: p.bundleHash, candidateIds: [candidate.id], canonicalForm: "checkout", note: "同形不同scope", operationId: String(i + 1).repeat(32) });
        ids.push(term.revision.termId);
        await assert.rejects(() => planTerms(f.cfg, { ...request, references: [...request.references, `K:${String(2 - i).repeat(24)}:1`] }));
    }
    assert.notEqual(ids[0], ids[1]);
}));
test("零可提取词元仍报告完整空覆盖，词元过长不静默截成前缀", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions.at(-1)!.title = "😀";
    ledger.revisions.at(-1)!.statement = "！！！";
    ledger.revisions.at(-1)!.rationale = "……";
    saveKnowledgeLedger(f.cfg, ledger);
    const p = await planTerms(f.cfg, { ...f.request, phrases: [] }), bundle = readTermBundle(f.cfg.output, p.analysisId)!.bundle!;
    assert.equal(bundle.candidates.length, 0);
    assert.equal(bundle.coverage.occurrences, 0);
    assert.equal((await inspectTermCandidates(f.cfg, p.analysisId)).status, "complete");
}));
test("Term ledger超字节/未知版本与超出处组合拒绝，原账本不覆盖", () => fixture(async (f) => {
    const d = await draft(f), p = await proposeTerm(f.cfg, d), file = path.join(f.cfg.output, "knowledge/terms.json"), old = fs.readFileSync(file), ledger = JSON.parse(old.toString());
    ledger.version = 2;
    fs.writeFileSync(file, JSON.stringify(ledger));
    await assert.rejects(() => reviewTerm(f.cfg, reviewInput(p.revision)));
    fs.writeFileSync(file, Buffer.alloc(8000001, 32));
    await assert.rejects(() => inspectTerms(f.cfg));
    assert.equal(fs.statSync(file).size, 8000001);
    fs.writeFileSync(file, old);
    const k = loadKnowledgeLedger(f.cfg);
    k.revisions.at(-1)!.statement = "repeat ".repeat(257);
    saveKnowledgeLedger(f.cfg, k);
    const plan = await planTerms(f.cfg, { ...f.request, phrases: [] }), bundle = readTermBundle(f.cfg.output, plan.analysisId)!.bundle!, candidate = bundle.candidates.find(c => c.normalized === "repeat")!;
    await assert.rejects(() => proposeTerm(f.cfg, { ...d, analysisId: plan.analysisId, analysisHash: plan.bundleHash, candidateIds: [candidate.id], canonicalForm: "repeat", operationId: "4".repeat(32) }));
    assert.deepEqual(fs.readFileSync(file), old);
}));
