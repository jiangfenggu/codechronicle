/** MEMORY-1 集成测试：真实临时索引/账本/事件/C/D 与保存产物；不执行外部模型或业务源码。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, loadKnowledgeLedger } from "./domain-store";
import { bindExperience, saveExperiences } from "./experience-store";
import { appendEvents } from "./events";
import { projectIdentity } from "./identity";
import { parseScenarioRule } from "./scenario-rules";
import { planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { applyMemoryMaintenance } from "./memory-apply";
import { planEvolution, inspectEvolution } from "./evolution-service";
import { parseEvolutionConfig } from "./evolution-config";
import { loadEvolution } from "./evolution-store";
import { parseEvolutionAnalysis, parseEvolutionInput } from "./evolution-validation";
import { readEvolutionInput, evolutionBasis } from "./evolution-input";
import { analyzeEvolution } from "./evolution-analysis";
import { WEB_DEFAULTS } from "./web-config";
import { ProjectQueryService } from "./query-service";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { projectMain } from "./cli";
import { hash } from "./paths";
import { Git } from "../git";
import { withCancellation } from "../cancellation";
import type { ProjectConfig, ProjectIndex } from "./types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
}
async function fixture(action: (f: Fixture) => Promise<void>) { const base = fs.mkdtempSync(path.join(os.tmpdir(), "evolution-test-")); try {
    const root = path.join(base, "source");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "app.ts"), "export const min=1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "out"), memoryEvolution: { enabled: true }, memoryGovernance: { maintenance: { enabled: true } } }), index = await buildProjectIndex(cfg);
    seed(cfg, index);
    await action({ base, cfg, index });
}
finally {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.ok(path.basename(base).startsWith("evolution-test-"));
    fs.rmSync(base, { recursive: true, force: true });
} }
function seed(cfg: ProjectConfig, index: ProjectIndex) { const evidence = [`F:${index.files[0]!.id}`], common = { revision: 1, kind: "rule" as const, statement: "最小值为 1。", evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "accepted" as const, origin: "human" as const, rationale: "合成材料", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" as const, scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) }; saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ ...common, id: "a".repeat(24), title: "规则 A" }, { ...common, id: "b".repeat(24), title: "规则 B" }] }); }
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const file = path.join(row.parentPath, row.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
test("默认关闭/未实现开关拒绝，无分析 inspect 不建库不写入", () => fixture(async (f) => {
    assert.equal(parseEvolutionConfig({})!.enabled, false);
    for (const raw of [{ semantic: { enabled: true } }, { allowGeneration: true }, { onIndexedCommit: true }, { aliasRanking: true }, { maxPairs: null }, { enabled: "true" }, { extra: 1 }])
        assert.throws(() => parseEvolutionConfig(raw));
    const missing = { ...f.cfg, output: path.join(f.base, "missing") };
    assert.equal((await inspectEvolution(missing)).status, "not-built");
    assert.equal(fs.existsSync(missing.output), false);
    await assert.rejects(() => planEvolution({ ...f.cfg, memoryEvolution: parseEvolutionConfig({}) }));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "evolution")), false);
}));
test("完整时间线与精确重复候选独立发布，不生成提案或改变权威账本/源码", () => fixture(async (f) => {
    const before = snapshot(f.cfg.output), source = snapshot(f.cfg.root);
    const built = await planEvolution(f.cfg);
    assert.equal(built.status, "complete");
    const result = await inspectEvolution(f.cfg);
    assert.equal(result.status, "complete");
    assert.equal(result.analysis!.timeline.nodes.length, 2);
    assert.equal(result.analysis!.suggestions[0]!.type, "exact-duplicate");
    assert.ok(result.analysis!.timeline.nodes.every(n => n.scenario === "not-evaluated-no-task"));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/maintenance/proposals")), false);
    for (const row of before)
        assert.ok(snapshot(f.cfg.output).some(next => JSON.stringify(row) === JSON.stringify(next)));
    assert.deepEqual(snapshot(f.cfg.root), source);
    const current = snapshot(f.cfg.output), readonly = await inspectEvolution(f.cfg, built.analysisId);
    assert.equal(readonly.status, "complete");
    assert.deepEqual(snapshot(f.cfg.output), current);
    const second = await planEvolution(f.cfg);
    assert.notEqual(second.analysisId, built.analysisId);
    assert.equal(second.basisHash, built.basisHash);
}));
test("时钟倒序不改变修订因果，历史/驳回/归档保留且不升级资格", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg), first = ledger.revisions[0]!;
    ledger.revisions.push({ ...first, revision: 2, createdAt: "2026-11-06T00:00:00.000Z", decision: "rejected" }, { ...first, revision: 3, createdAt: "2026-11-05T00:00:00.000Z", lifecycle: "archived" });
    saveKnowledgeLedger(f.cfg, ledger);
    await planEvolution(f.cfg);
    const result = (await inspectEvolution(f.cfg)).analysis!;
    assert.ok(result.timeline.edges.some(e => e.from === `K:${first.id}:1` && e.to === `K:${first.id}:2` && e.kind === "revision-next"));
    assert.ok(result.timeline.edges.some(e => e.from === `K:${first.id}:2` && e.to === `K:${first.id}:3`));
    assert.equal(result.timeline.nodes.find(n => n.reference === `K:${first.id}:3`)!.baseConditionsMet, false);
    assert.equal(result.timeline.nodes.find(n => n.reference === `K:${first.id}:1`)!.latest, false);
}));
test("来源删除/改动/新索引产生前后指纹与复核建议，旧分析 stale 不重写", () => fixture(async (f) => {
    const old = await planEvolution(f.cfg);
    fs.writeFileSync(path.join(f.cfg.root, "app.ts"), "export const min=2;\n");
    const before = snapshot(f.cfg.output);
    assert.equal((await inspectEvolution(f.cfg, old.analysisId)).status, "stale");
    assert.deepEqual(snapshot(f.cfg.output), before);
    await buildProjectIndex(f.cfg);
    await planEvolution(f.cfg);
    const changed = (await inspectEvolution(f.cfg)).analysis!;
    assert.ok(changed.timeline.nodes.every(n => !n.sourceCurrent));
    assert.ok(changed.timeline.nodes[0]!.sources.every(s => s.state === "changed"));
    assert.ok(changed.suggestions.some(s => s.type === "revalidate"));
    fs.unlinkSync(path.join(f.cfg.root, "app.ts"));
    await buildProjectIndex(f.cfg);
    await planEvolution(f.cfg);
    assert.ok((await inspectEvolution(f.cfg)).analysis!.timeline.nodes[0]!.sources.every(s => s.state === "missing"));
}));
test("X 绑定实际事件产物，产物变化仍保留历史与反例，不给X添加关系", () => fixture(async (f) => {
    const relative = "reports/event.txt", file = path.join(f.cfg.output, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic evidence");
    const event = appendEvents(f.cfg, [{ kind: "audit", repositories: ["root"], source: relative, occurredAt: "2026-11-06T00:00:00.000Z", summary: "合成审查", outcome: "not-validation", evidence: ["F:root/app.ts"], artifact: { path: relative, hash: hash("synthetic evidence") } }])[0]!;
    const draft = { title: "合成经验", problem: "边界", conditions: ["仅本测试"], solution: "核对边界", contraindications: ["不能视为业务通过"], repositories: ["root"], sourceEvents: [event.id], evidence: ["F:root/app.ts"] };
    saveExperiences(f.cfg, { version: 1, revisions: [{ ...draft, id: "c".repeat(24), revision: 1, decision: "accepted", origin: "human", rationale: "合成", createdAt: "2026-11-07T00:00:00.000Z", project: projectIdentity(f.cfg), ...bindExperience(draft, f.index, f.cfg) }] });
    await planEvolution(f.cfg);
    assert.equal((await inspectEvolution(f.cfg)).analysis!.timeline.events.length, 1);
    fs.appendFileSync(file, "changed");
    await planEvolution(f.cfg);
    const node = (await inspectEvolution(f.cfg)).analysis!.timeline.nodes.find(n => n.kind === "experience")!;
    assert.equal(node.sourceCurrent, false);
    assert.equal(node.sources.find(s => s.category === "artifact")!.state, "changed");
    assert.deepEqual(node.record.contraindications, draft.contraindications);
    assert.equal(node.record.supersedes, undefined);
}));
test("D 合并回执与 derivedFrom 因果保留，新旧条目不按标题覆盖", () => fixture(async (f) => {
    const planned = (await planMemoryMaintenance(f.index, f.cfg, { kind: "knowledge" })).proposals.find(p => p.latest.plan.action === "exact-duplicate")!;
    const approved = await reviewMemoryMaintenance(f.index, f.cfg, { id: planned.proposal.id, revision: 1, planHash: planned.latest.planHash, decision: "accept", note: "明确测试批准" });
    await applyMemoryMaintenance(f.index, f.cfg, { kind: "knowledge", id: planned.proposal.id, revision: 1, planHash: planned.latest.planHash, approvalHash: approved.proposal.reviews[0]!.approvalHash, operationId: "d".repeat(32) });
    const before = loadKnowledgeLedger(f.cfg);
    await planEvolution(f.cfg);
    const graph = (await inspectEvolution(f.cfg)).analysis!;
    assert.equal(graph.timeline.operations.length, 1);
    assert.ok(graph.timeline.edges.some(e => e.kind === "derived-from"));
    assert.ok(graph.timeline.edges.some(e => e.kind === "operation-output"));
    assert.equal(graph.timeline.nodes.length, before.revisions.length);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), before);
}));
test("关系循环/孤立/归档目标产生有据提示，不自动更改关系", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions[0]!.supersedes = [ledger.revisions[1]!.id, "f".repeat(24)];
    ledger.revisions[1]!.supersedes = [ledger.revisions[0]!.id];
    ledger.revisions[1]!.lifecycle = "archived";
    saveKnowledgeLedger(f.cfg, ledger);
    await planEvolution(f.cfg);
    const result = (await inspectEvolution(f.cfg)).analysis!;
    assert.ok(result.suggestions.some(s => s.reason.includes("循环")));
    assert.ok(result.suggestions.some(s => s.reason.includes("不存在")));
    assert.ok(result.suggestions.some(s => s.reason.includes("归档")));
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
}));
test("since窗口明确省略历史，不推断缺失前驱；非法范围/窗口拒绝", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg), first = ledger.revisions[0]!;
    first.createdAt = "2026-11-01T00:00:00.000Z";
    ledger.revisions.push({ ...first, revision: 2, createdAt: "2026-11-07T00:00:00.000Z" });
    saveKnowledgeLedger(f.cfg, ledger);
    await planEvolution(f.cfg, { since: "2026-11-06T00:00:00.000Z" });
    const result = (await inspectEvolution(f.cfg)).analysis!;
    assert.equal(result.coverage.windowOmitted, 1);
    assert.ok(result.coverage.omittedLinks > 0);
    assert.ok(!result.timeline.edges.some(e => e.kind === "revision-next"));
    for (const options of [{ scope: "missing" }, { scope: "../root" }, { since: "yesterday" }])
        await assert.rejects(() => planEvolution(f.cfg, options));
}));
test("显式仓库范围不泄漏其他仓库标题/关系ID/事件候选", () => fixture(async (f) => {
    const git = new Git(f.cfg.gitExe, 30000);
    for (const name of ["one", "two"]) {
        const dir = path.join(f.cfg.root, name);
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "a.ts"), "export const x=1;\n");
        await git.raw(dir, ["init", "--quiet"]);
    }
    f.index = await buildProjectIndex(f.cfg);
    const old = loadKnowledgeLedger(f.cfg).revisions[0]!, one = f.index.repositories.find(r => r.id.includes("one"))!, two = f.index.repositories.find(r => r.id.includes("two"))!;
    const make = (repo: string, id: string, title: string) => ({ ...old, id, title, evidence: [`F:${repo}/a.ts`], anchors: bindEvidence(f.index, [`F:${repo}/a.ts`]) });
    saveKnowledgeLedger(f.cfg, { version: 2, appliedOperations: [], revisions: [{ ...make(one.id, "a".repeat(24), "allowed"), supersedes: ["b".repeat(24)] }, make(two.id, "b".repeat(24), "SECRET_OTHER_REPO")] });
    await planEvolution(f.cfg, { scope: one.id });
    const result = (await inspectEvolution(f.cfg)).analysis!, text = JSON.stringify(result);
    assert.ok(!text.includes("SECRET_OTHER_REPO"));
    assert.ok(!text.includes("b".repeat(24)));
    assert.equal(result.coverage.scopeOmitted, 1);
}));
test("分析失败/取消保留尝试，latest成功指针不推进，不写权威账本", () => fixture(async (f) => {
    await planEvolution(f.cfg);
    const latest = fs.readFileSync(path.join(f.cfg.output, "evolution/latest.json")), ledger = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json"));
    await assert.rejects(() => planEvolution(f.cfg, {}, { beforePublish: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift") }));
    assert.equal((await inspectEvolution(f.cfg)).status, "failed");
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "evolution/latest.json")), latest);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), ledger);
    await buildProjectIndex(f.cfg);
    const controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => planEvolution(f.cfg, {}, { beforePublish: () => controller.abort() })));
    assert.equal((await inspectEvolution(f.cfg)).status, "interrupted");
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "evolution/latest.json")), latest);
}));
test("预算不足整体拒绝，损坏/额外产物和硬链接不能被inspect修复", () => fixture(async (f) => {
    await assert.rejects(() => planEvolution({ ...f.cfg, memoryEvolution: parseEvolutionConfig({ enabled: true, maxRevisions: 1 }) }));
    const built = await planEvolution(f.cfg), file = path.join(built.directory, "timeline.json"), original = fs.readFileSync(file);
    fs.appendFileSync(file, " ");
    await assert.rejects(() => inspectEvolution(f.cfg, built.analysisId));
    assert.equal(fs.readFileSync(file).length, original.length + 1);
    fs.writeFileSync(file, original);
    fs.linkSync(file, path.join(f.base, "alias.json"));
    assert.throws(() => loadEvolution(f.cfg.output, built.analysisId));
    fs.unlinkSync(path.join(f.base, "alias.json"));
    fs.writeFileSync(path.join(built.directory, "extra.json"), "{}");
    await assert.rejects(() => inspectEvolution(f.cfg, built.analysisId));
}));
test("Web时间线分页只读，未知/重复参数拒绝，不重分析", () => fixture(async (f) => {
    const q = new ProjectQueryService(f.cfg);
    assert.equal((await q.query("evolution")).coverage.total, 0);
    await planEvolution(f.cfg);
    const before = snapshot(f.cfg.output), first = await q.query("evolution", { limit: "1" });
    assert.ok(first.nextCursor);
    await q.query("evolution", { limit: "1", cursor: first.nextCursor! });
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => q.query("evolution", { path: "../../" }));
    await assert.rejects(() => q.query("evolution", { section: "unknown" }));
    const original = loadKnowledgeLedger(f.cfg);
    original.revisions[0]!.rationale = "changed";
    saveKnowledgeLedger(f.cfg, original);
    await assert.rejects(() => q.query("evolution", { limit: "1", cursor: first.nextCursor! }));
}));
test("归属/分析历史/指针参与备份保护，恢复查询不生成新分析", () => fixture(async (f) => {
    const built = await planEvolution(f.cfg), storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.files.some(file => file.producer === "native-memory-evolution"));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const before = snapshot(restored.directory);
    assert.ok((await inspectEvolution({ ...f.cfg, output: restored.directory }, built.analysisId)).analysis);
    assert.deepEqual(snapshot(restored.directory), before);
}));
test("CLI在建库前严格拒绝跨动作/重复参数，合法分析和只读检查贯通", () => fixture(async (f) => {
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    for (const args of [["evolution-plan", "--config", config, "--config", config], ["evolution-inspect", "--config", config, "--scope", "root"], ["evolution-plan", "--config", config, "--apply"], ["index", "--since", "2026-11-01T00:00:00.000Z"]])
        await assert.rejects(() => projectMain(args));
    const writer = mock.method(process.stdout, "write", () => true);
    try {
        assert.equal(await projectMain(["evolution-plan", "--config", config]), 0);
        const before = snapshot(f.cfg.output);
        assert.equal(await projectMain(["evolution-inspect", "--config", config]), 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    finally {
        writer.mock.restore();
    }
}));
test("条目/比较/建议/输入/输出预算整批拒绝，保留上次成功与权威账本", () => fixture(async (f) => {
    const built = await planEvolution(f.cfg), latest = fs.readFileSync(path.join(f.cfg.output, "evolution/latest.json"));
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions.push({ ...ledger.revisions[0]!, id: "c".repeat(24) });
    saveKnowledgeLedger(f.cfg, ledger);
    const limited = (options: Record<string, number | undefined>) => ({ ...f.cfg, memoryEvolution: parseEvolutionConfig({ enabled: true, ...options }) });
    for (const options of [{ maxEntries: 1 }, { maxPairs: 1 }, { maxInputBytes: 4096 }, { maxOutputBytes: 4096 }])
        await assert.rejects(() => planEvolution(limited(options)));
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// source changed");
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => planEvolution(limited({ maxSuggestions: 1 })));
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "evolution/latest.json")), latest);
    assert.equal(loadEvolution(f.cfg.output, built.analysisId).status, "complete");
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
}));
test("保存格式拒绝伪场景/基础资格/最新状态/来源/断链，重算外层摘要不能放行", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions.push({ ...ledger.revisions[0]!, revision: 2 });
    saveKnowledgeLedger(f.cfg, ledger);
    const built = await planEvolution(f.cfg), loaded = loadEvolution(f.cfg.output, built.analysisId);
    for (const mutate of [
        (a: any) => { a.timeline.nodes[0].scenario = "eligible"; },
        (a: any) => { a.timeline.nodes[0].baseConditionsMet = true; },
        (a: any) => { a.timeline.nodes[0].latest = true; },
        (a: any) => { a.timeline.nodes[0].sources = []; },
        (a: any) => { a.timeline.edges[0].from = "K:" + "f".repeat(24) + ":1"; }
    ]) {
        const changed = structuredClone(loaded.analysis!);
        mutate(changed);
        assert.throws(() => parseEvolutionAnalysis(changed, loaded.input!));
    }
    const timeline = structuredClone(loaded.analysis!.timeline);
    timeline.nodes[0]!.scenario = "eligible" as never;
    const bytes = Buffer.from(JSON.stringify(timeline));
    fs.writeFileSync(path.join(built.directory, "timeline.json"), bytes);
    const manifest = loaded.manifest!;
    manifest.files[1]!.bytes = bytes.length;
    manifest.files[1]!.sha256 = hash(bytes);
    fs.writeFileSync(path.join(built.directory, "manifest.json"), JSON.stringify(manifest));
    await assert.rejects(() => inspectEvolution(f.cfg, built.analysisId));
}));
test("输入文件必须闭合于核心/事件，Web嵌套预算与响应前漂移不被stale吞掉", () => fixture(async (f) => {
    const built = await planEvolution(f.cfg), loaded = loadEvolution(f.cfg.output, built.analysisId), input = structuredClone(loaded.input!);
    input.files.push({ relative: "private/unrelated.json", bytes: 2, sha256: hash("{}") });
    const { basisHash, ...body } = input;
    input.basisHash = evolutionBasis(body);
    parseEvolutionInput(input);
    const forged = structuredClone(loaded.analysis!);
    forged.basisHash = input.basisHash;
    forged.suggestions = [];
    assert.throws(() => parseEvolutionAnalysis(forged, input), /闭包/);
    const tiny = { ...f.cfg, web: { ...WEB_DEFAULTS, maxReadBytes: 50000 } };
    await assert.rejects(() => new ProjectQueryService(tiny).query("evolution"), (error: any) => error.status === 413);
    const q = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
    await assert.rejects(() => q.query("evolution", {}, { beforeVerify: () => fs.appendFileSync(path.join(built.directory, "timeline.json"), " ") }));
    assert.equal(snapshot(f.cfg.output).length, before.length);
}));
test("中断的半写负载保留原字节，未知链接和超预算不能借incomplete绕过读取", () => fixture(async (f) => {
    const built = await planEvolution(f.cfg);
    fs.unlinkSync(path.join(built.directory, "manifest.json"));
    const file = path.join(built.directory, "timeline.json");
    fs.writeFileSync(file, '{"partial":');
    const before = snapshot(built.directory);
    assert.equal(loadEvolution(f.cfg.output, built.analysisId).status, "incomplete");
    assert.deepEqual(snapshot(built.directory), before);
    assert.throws(() => loadEvolution(f.cfg.output, built.analysisId, 100));
    fs.linkSync(file, path.join(f.base, "partial-alias"));
    assert.throws(() => loadEvolution(f.cfg.output, built.analysisId));
}));
test("只有文件mode变化也失效；历史C在后续真实提交后保持独立指纹", () => fixture(async (f) => {
    const read = await readEvolutionInput(f.cfg);
    read.index.files[0]!.mode = (read.index.files[0]!.mode ?? 0o666) ^ 0o100;
    const mode = analyzeEvolution(read, f.cfg, "11111111-1111-4111-8111-111111111111", new Date().toISOString());
    assert.ok(mode.timeline.nodes.every(n => !n.sourceCurrent && n.sources[0]!.state === "changed"));
    const git = new Git(f.cfg.gitExe, 30000);
    await git.raw(f.cfg.root, ["init", "--quiet"]);
    await git.raw(f.cfg.root, ["add", "app.ts"]);
    const commit = async (message: string) => git.raw(f.cfg.root, ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "-c", "core.hooksPath=", "commit", "--quiet", "-m", message]);
    await commit("synthetic initial");
    f.index = await buildProjectIndex(f.cfg);
    const repo = f.index.repositories[0]!, sha = f.index.history[repo.id]!.entries[0]!.sha, ref = `C:${repo.id}:${sha}`;
    const ledger = loadKnowledgeLedger(f.cfg);
    for (const row of ledger.revisions) {
        row.evidence = [ref];
        row.applicability = "historical";
        row.anchors = bindEvidence(f.index, [ref]);
    }
    saveKnowledgeLedger(f.cfg, ledger);
    await planEvolution(f.cfg);
    const old = (await inspectEvolution(f.cfg)).analysis!.timeline.nodes[0]!.sources[0]!.before;
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// new commit");
    await git.raw(f.cfg.root, ["add", "app.ts"]);
    await commit("synthetic next");
    await buildProjectIndex(f.cfg);
    await planEvolution(f.cfg);
    const node = (await inspectEvolution(f.cfg)).analysis!.timeline.nodes[0]!;
    assert.equal(node.sourceCurrent, true);
    assert.equal(node.sources[0]!.after, old);
}));
