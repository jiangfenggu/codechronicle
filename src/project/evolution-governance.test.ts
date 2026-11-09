/** MEMORY-2a 集成验收：临时合成账本经原生人审，真实文件/提案/回执，不调用外部模型。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as assert from "node:assert/strict";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, loadKnowledgeLedger } from "./domain-store";
import { reviewKnowledge } from "./domain";
import { planEvolution, inspectEvolution } from "./evolution-service";
import { reviewEvolution, convertEvolution, inspectEvolutionSuggestion, statusEvolutionConversion } from "./evolution-governance";
import { evolutionReviewPath, evolutionConversionDirectory, readEvolutionConversion } from "./evolution-governance-store";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import { loadMaintenanceProposal, listMaintenanceProposals, maintenancePlanHash } from "./maintenance-store";
import { reviewMemoryMaintenance } from "./memory-maintenance";
import { withCancellation } from "../cancellation";
import { hash } from "./paths";
import { parseScenarioRule } from "./scenario-rules";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { applyMemoryMaintenance } from "./memory-apply";
import { appendEvents } from "./events";
import { bindExperience, saveExperiences, loadExperiences } from "./experience-store";
import { reviewExperience } from "./experience";
import { projectIdentity } from "./identity";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { projectMain } from "./cli";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { EvolutionSuggestion } from "./evolution-types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
    analysisId: string;
    suggestion: EvolutionSuggestion;
}
async function fixture(action: (f: Fixture) => Promise<void>, structured = true) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "evolution-governance-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const minimum=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), memoryEvolution: { enabled: true }, memoryGovernance: { maintenance: { enabled: true } } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: ["a", "b"].map(id => ({ id: id.repeat(24), revision: 1, kind: "rule", title: "合成规则 " + id, statement: "金额下界为1，仅用于测试。", evidence, anchors: bindEvidence(index, evidence), uncertainties: ["不是实际业务结论"], decision: "candidate", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成输入", lifecycle: "active", ...(structured ? { scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) } : {}) })) });
        for (const id of ["a", "b"])
            await reviewKnowledge(index, cfg, { id: id.repeat(24), revision: 1, decision: "accept", note: "自动化夹具调用人审接口，不是独立人工标注" });
        const built = await planEvolution(cfg), analysis = (await inspectEvolution(cfg)).analysis!;
        await action({ base, cfg, index, analysisId: built.analysisId, suggestion: analysis.suggestions[0]! });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("evolution-governance-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const file = path.join(row.parentPath, row.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
const reviewInput = (f: Fixture, decision: "accept" | "reject" = "accept") => ({ analysisId: f.analysisId, suggestionId: f.suggestion.id, expectedHash: f.suggestion.suggestionHash, decision, note: " 合成建议审核，保留理由空白。 ", operationId: "1".repeat(32) });
async function accepted(f: Fixture) { const result = await reviewEvolution(f.cfg, reviewInput(f)); return { analysisId: f.analysisId, suggestionId: f.suggestion.id, expectedHash: f.suggestion.suggestionHash, reviewHash: result.review.reviewHash, operationId: "2".repeat(32) }; }
test("建议审核保存独立原文/摘要，精确重复只读，不改变KX或生成提案", () => fixture(async (f) => {
    const ledger = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), source = snapshot(f.cfg.root), r = await reviewEvolution(f.cfg, reviewInput(f));
    assert.equal(r.review.note, reviewInput(f).note);
    assert.equal(r.review.sources.length, 2);
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    const before = snapshot(f.cfg.output);
    assert.equal((await reviewEvolution(f.cfg, reviewInput(f))).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), ledger);
    assert.deepEqual(snapshot(f.cfg.root), source);
    const inspected = await inspectEvolutionSuggestion(f.cfg, f.analysisId, f.suggestion.id);
    assert.equal(inspected.status, "current");
    assert.equal(inspected.review!.reviewHash, r.review.reviewHash);
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("驳回不能转换，同建议新决定/同请求变更/错误摘要拒绝", () => fixture(async (f) => {
    const r = await reviewEvolution(f.cfg, reviewInput(f, "reject"));
    await assert.rejects(() => reviewEvolution(f.cfg, reviewInput(f)));
    await assert.rejects(() => reviewEvolution(f.cfg, { ...reviewInput(f, "reject"), operationId: "3".repeat(32) }));
    await assert.rejects(() => reviewEvolution(f.cfg, { ...reviewInput(f, "reject"), expectedHash: "f".repeat(64) }));
    await assert.rejects(() => convertEvolution(f.cfg, { analysisId: f.analysisId, suggestionId: f.suggestion.id, expectedHash: f.suggestion.suggestionHash, reviewHash: r.review.reviewHash, operationId: "2".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
}));
test("审核前/发布前资料变化拒绝，历史已决定精确重试不改原记录", () => fixture(async (f) => {
    await assert.rejects(() => reviewEvolution(f.cfg, reviewInput(f), { beforeReview: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// change") }));
    assert.equal(fs.existsSync(path.join(f.cfg.output, evolutionReviewPath(f.analysisId, f.suggestion.id))), false);
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => reviewEvolution(f.cfg, reviewInput(f)));
    const built = await planEvolution(f.cfg), analysis = (await inspectEvolution(f.cfg)).analysis!;
    f.analysisId = built.analysisId;
    f.suggestion = analysis.suggestions[0]!;
    const r = await reviewEvolution(f.cfg, reviewInput(f));
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// later");
    const bytes = fs.readFileSync(path.join(f.cfg.output, evolutionReviewPath(f.analysisId, f.suggestion.id)));
    assert.equal((await reviewEvolution(f.cfg, reviewInput(f))).review.reviewHash, r.review.reviewHash);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, evolutionReviewPath(f.analysisId, f.suggestion.id))), bytes);
}));
test("转换生成原生未审核提案，同建议更换operationId也不能重复，KX不变", () => fixture(async (f) => {
    const input = await accepted(f), ledger = loadKnowledgeLedger(f.cfg), result = await convertEvolution(f.cfg, input), proposal = loadMaintenanceProposal(f.cfg, result.proposalId)!;
    assert.equal(proposal.reviews.length, 0);
    assert.equal(proposal.revisions[0]!.plan.action, "exact-duplicate");
    assert.equal(proposal.revisions[0]!.plan.sources.length, 2);
    const before = snapshot(f.cfg.output);
    assert.equal((await convertEvolution(f.cfg, input)).status, "converted");
    assert.equal((await convertEvolution(f.cfg, { ...input, operationId: "3".repeat(32) })).operationId, input.operationId);
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
    assert.equal(listMaintenanceProposals(f.cfg).length, 1);
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "converted");
}));
test("结构化建议转换保留阻断草稿，独立接受建议不授予maintenance批准", () => fixture(async (f) => {
    const input = await accepted(f), result = await convertEvolution(f.cfg, input), proposal = loadMaintenanceProposal(f.cfg, result.proposalId)!;
    assert.equal(proposal.revisions[0]!.plan.proposedDraft, null);
    assert.ok(proposal.revisions[0]!.plan.validationErrors.length > 0);
    assert.equal(proposal.reviews.length, 0);
    await assert.rejects(() => reviewMemoryMaintenance(f.index, f.cfg, { id: proposal.id, revision: 1, planHash: proposal.revisions[0]!.planHash, decision: "accept", note: "不得越过完整草稿门禁" }));
}, false));
test("提案写后回执丢失可恢复，目标后续人审不覆盖，关闭开关仍可查", () => fixture(async (f) => {
    const input = await accepted(f);
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-proposal")
            throw new Error("synthetic lost receipt"); } }));
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "target-written-receipt-missing");
    const proposal = listMaintenanceProposals(f.cfg)[0]!;
    await reviewMemoryMaintenance(f.index, f.cfg, { id: proposal.id, revision: 1, planHash: proposal.revisions[0]!.planHash, decision: "reject", note: "独立原生审核" });
    const file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${proposal.id}.json`), before = fs.readFileSync(file);
    assert.equal((await convertEvolution(f.cfg, input)).status, "converted");
    assert.deepEqual(fs.readFileSync(file), before);
    const disabled = { ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, enabled: false } }, native = snapshot(f.cfg.output);
    assert.equal((await statusEvolutionConversion(disabled, input.operationId)).status, "converted");
    assert.deepEqual(snapshot(f.cfg.output), native);
    await assert.rejects(() => convertEvolution(disabled, input));
}));
test("prepared后中断同ID恢复，来源变化时拒绝续写而保留现场", () => fixture(async (f) => {
    const input = await accepted(f);
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-prepared")
            throw new Error("synthetic"); } }));
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "prepared");
    await assert.rejects(() => convertEvolution(f.cfg, { ...input, operationId: "3".repeat(32) }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift");
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => convertEvolution(f.cfg, input));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("取消写目标前后分开观察，不回滚已保存目标，不自动重放", () => fixture(async (f) => {
    const input = await accepted(f), controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-proposal")
            controller.abort(); } })));
    const before = snapshot(f.cfg.output);
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "target-written-receipt-missing");
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.equal((await convertEvolution(f.cfg, input)).status, "converted");
    assert.equal(listMaintenanceProposals(f.cfg).length, 1);
}));
test("回执存在但目标丢失显示未知且不补造，冲突目标保留原样", () => fixture(async (f) => {
    const input = await accepted(f), result = await convertEvolution(f.cfg, input), file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${result.proposalId}.json`), original = fs.readFileSync(file);
    fs.unlinkSync(file);
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "outcome-unknown");
    assert.equal((await convertEvolution(f.cfg, input)).status, "outcome-unknown");
    assert.equal(fs.existsSync(file), false);
    const proposal = JSON.parse(original.toString());
    proposal.revisions[0].plan.rationale += "changed";
    proposal.revisions[0].planHash = maintenancePlanHash(proposal.revisions[0].plan);
    fs.writeFileSync(file, JSON.stringify(proposal));
    const before = fs.readFileSync(file);
    await assert.rejects(() => statusEvolutionConversion(f.cfg, input.operationId));
    await assert.rejects(() => convertEvolution(f.cfg, input));
    assert.deepEqual(fs.readFileSync(file), before);
}));
test("审核摘要/准备/目标硬链接、额外字段、换授权均拒绝", () => fixture(async (f) => {
    const input = await accepted(f), reviewFile = path.join(f.cfg.output, evolutionReviewPath(f.analysisId, f.suggestion.id)), original = fs.readFileSync(reviewFile);
    fs.linkSync(reviewFile, path.join(f.base, "review-alias"));
    await assert.rejects(() => convertEvolution(f.cfg, input));
    fs.unlinkSync(path.join(f.base, "review-alias"));
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "before-proposal") {
            const r = JSON.parse(original.toString());
            r.note = "changed";
            const { reviewHash, ...body } = r;
            r.reviewHash = evolutionGovernanceHash(body);
            fs.writeFileSync(reviewFile, JSON.stringify(r));
        } } }));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    fs.writeFileSync(reviewFile, original);
    const record = readEvolutionConversion(f.cfg.output, input.operationId)!;
    assert.ok(record.prepared);
    fs.writeFileSync(path.join(f.cfg.output, evolutionConversionDirectory(input.operationId), "extra.json"), "{}");
    await assert.rejects(() => convertEvolution(f.cfg, input));
}));
test("CLI严格参数与完整建议查看/审核/转换/状态贯通", () => fixture(async (f) => {
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    for (const args of [["evolution-review", "--config", config], ["evolution-status", "--config", config, "--operation-id", "../x"], ["evolution-inspect", "--config", config, "--id", f.suggestion.id], ["evolution-plan", "--config", config, "--review-hash", "a".repeat(64)]])
        await assert.rejects(() => projectMain(args));
    const writer = mock.method(process.stdout, "write", () => true);
    try {
        assert.equal(await projectMain(["evolution-inspect", "--config", config, "--analysis-id", f.analysisId, "--id", f.suggestion.id]), 0);
        assert.equal(await projectMain(["evolution-review", "--config", config, "--analysis-id", f.analysisId, "--id", f.suggestion.id, "--expected-hash", f.suggestion.suggestionHash, "--decision", "accept", "--note", reviewInput(f).note, "--operation-id", "1".repeat(32)]), 0);
        const inspected = await inspectEvolutionSuggestion(f.cfg, f.analysisId, f.suggestion.id);
        assert.equal(await projectMain(["evolution-convert", "--config", config, "--analysis-id", f.analysisId, "--id", f.suggestion.id, "--expected-hash", f.suggestion.suggestionHash, "--review-hash", inspected.review!.reviewHash, "--operation-id", "2".repeat(32)]), 0);
        const before = snapshot(f.cfg.output);
        assert.equal(await projectMain(["evolution-status", "--config", config, "--operation-id", "2".repeat(32)]), 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    finally {
        writer.mock.restore();
    }
}));
test("转换目标仍须原生独立审核和D应用，真实回执才显示applied", () => fixture(async (f) => {
    const input = await accepted(f), result = await convertEvolution(f.cfg, input), proposal = loadMaintenanceProposal(f.cfg, result.proposalId)!, initial = proposal.revisions[0]!;
    const approved = await reviewMemoryMaintenance(f.index, f.cfg, { id: proposal.id, revision: 1, planHash: initial.planHash, decision: "accept", note: "合成原生维护独立批准" });
    await applyMemoryMaintenance(f.index, f.cfg, { kind: "knowledge", id: proposal.id, revision: 1, planHash: initial.planHash, approvalHash: approved.proposal.reviews[0]!.approvalHash, operationId: "4".repeat(32) });
    const before = snapshot(f.cfg.output), status = await statusEvolutionConversion(f.cfg, input.operationId);
    assert.equal(status.status, "converted");
    assert.equal((status.native as {
        state: string;
    }).state, "applied");
    assert.equal((await convertEvolution(f.cfg, input)).status, "converted");
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("审核和prepared/回执都纳入保护闭包，未完成转换经备份新目录恢复仍可继续", () => fixture(async (f) => {
    const input = await accepted(f);
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-proposal")
            throw new Error("synthetic receipt loss"); } }));
    const inspected = inspectProjectStorage(f.cfg);
    assert.equal(inspected.closure.complete, true, JSON.stringify(inspected.blockers));
    assert.ok(inspected.files.some(file => file.path.startsWith("knowledge/evolution-reviews/") && file.category === "authority" && file.protected));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "backup-plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const restoredCfg = { ...f.cfg, output: restored.directory }, before = snapshot(restored.directory);
    assert.equal((await statusEvolutionConversion(restoredCfg, input.operationId)).status, "target-written-receipt-missing");
    assert.deepEqual(snapshot(restored.directory), before);
    assert.equal((await convertEvolution(restoredCfg, input)).status, "converted");
    assert.equal(listMaintenanceProposals(restoredCfg).length, 1);
    assert.equal(inspectProjectStorage(restoredCfg).closure.complete, true);
}));
test("X重复转换沿用事件/反例和原生组，审核后来源产物变化阻止转换", () => fixture(async (f) => {
    const relative = "audits/synthetic.txt", file = path.join(f.cfg.output, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "synthetic");
    const event = appendEvents(f.cfg, [{ kind: "audit", repositories: ["root"], source: relative, occurredAt: "2026-11-07T00:00:00.000Z", summary: "合成审查", outcome: "unverified", evidence: ["F:root/app.ts"], artifact: { path: relative, hash: hash("synthetic") } }])[0]!;
    const draft = { title: "合成经验", problem: "边界", conditions: ["仅教学"], solution: "核对金额", contraindications: ["不代表真实业务测试"], repositories: ["root"], sourceEvents: [event.id], evidence: ["F:root/app.ts"], scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) };
    saveExperiences(f.cfg, { version: 2, appliedOperations: [], revisions: ["c", "d"].map(id => ({ ...draft, title: draft.title + id, id: id.repeat(24), revision: 1, decision: "candidate", origin: "human", lifecycle: "active", createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成", project: projectIdentity(f.cfg), ...bindExperience(draft, f.index, f.cfg) })) });
    for (const id of ["c", "d"])
        await reviewExperience(f.index, f.cfg, { id: id.repeat(24), revision: 1, decision: "accept", note: "合成X人审接口演练" });
    f.analysisId = (await planEvolution(f.cfg)).analysisId;
    f.suggestion = (await inspectEvolution(f.cfg)).analysis!.suggestions.find(s => s.type === "exact-duplicate" && s.references[0]!.startsWith("X:"))!;
    const input = await accepted(f), ledger = loadExperiences(f.cfg), result = await convertEvolution(f.cfg, input), proposal = loadMaintenanceProposal(f.cfg, result.proposalId)!;
    assert.equal(proposal.revisions[0]!.plan.kind, "experience");
    assert.deepEqual(proposal.revisions[0]!.plan.proposedDraft!.contraindications, draft.contraindications);
    assert.deepEqual(loadExperiences(f.cfg), ledger);
    f.analysisId = (await planEvolution(f.cfg)).analysisId;
    f.suggestion = (await inspectEvolution(f.cfg)).analysis!.suggestions.find(s => s.references[0]!.startsWith("X:"))!;
    const next = await reviewEvolution(f.cfg, { ...reviewInput(f), operationId: "5".repeat(32) });
    fs.appendFileSync(file, " changed");
    await assert.rejects(() => convertEvolution(f.cfg, { analysisId: f.analysisId, suggestionId: f.suggestion.id, expectedHash: f.suggestion.suggestionHash, reviewHash: next.review.reviewHash, operationId: "6".repeat(32) }));
}));
test("同建议原生完整组新增后拒绝，未裁剪关系异常可审核但不能猜测转换动作", () => fixture(async (f) => {
    const input = await accepted(f), ledger = loadKnowledgeLedger(f.cfg), last = ledger.revisions.at(-1)!;
    ledger.revisions.push({ ...last, id: "c".repeat(24), revision: 1, title: "新增同正文" });
    saveKnowledgeLedger(f.cfg, ledger);
    await assert.rejects(() => convertEvolution(f.cfg, input));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
    ledger.revisions.at(-1)!.supersedes = ["b".repeat(24)];
    ledger.revisions.find(r => r.id === "b".repeat(24) && r.revision === 2)!.lifecycle = "archived";
    saveKnowledgeLedger(f.cfg, ledger);
    f.analysisId = (await planEvolution(f.cfg)).analysisId;
    f.suggestion = (await inspectEvolution(f.cfg)).analysis!.suggestions.find(s => s.type === "relation-anomaly")!;
    const r = await reviewEvolution(f.cfg, { ...reviewInput(f), operationId: "7".repeat(32) });
    await assert.rejects(() => convertEvolution(f.cfg, { analysisId: f.analysisId, suggestionId: f.suggestion.id, expectedHash: f.suggestion.suggestionHash, reviewHash: r.review.reviewHash, operationId: "8".repeat(32) }));
}));
test("保存建议投影裁剪来源不能用于人审，明确拒绝而不补造完整正文", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg);
    ledger.revisions.find(r => r.id === "a".repeat(24) && r.revision === 2)!.supersedes = ["f".repeat(24)];
    saveKnowledgeLedger(f.cfg, ledger);
    f.analysisId = (await planEvolution(f.cfg)).analysisId;
    f.suggestion = (await inspectEvolution(f.cfg)).analysis!.suggestions.find(s => s.type === "relation-anomaly")!;
    await assert.rejects(() => reviewEvolution(f.cfg, reviewInput(f)), /完整来源/);
    assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/evolution-reviews")), false);
}));
test("只读查询期间审核变更/预算耗尽不伪装当前，参数/容量错误不写入", () => fixture(async (f) => {
    const input = await accepted(f), file = path.join(f.cfg.output, evolutionReviewPath(f.analysisId, f.suggestion.id)), before = fs.readFileSync(file);
    await assert.rejects(() => inspectEvolutionSuggestion(f.cfg, f.analysisId, f.suggestion.id, { beforeVerify: () => { const review = JSON.parse(before.toString()); review.note = "changed"; const { reviewHash, ...body } = review; review.reviewHash = evolutionGovernanceHash(body); fs.writeFileSync(file, JSON.stringify(review)); } }));
    fs.writeFileSync(file, before);
    const cfg = { ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, maxInputBytes: 4096 } };
    await assert.rejects(() => inspectEvolutionSuggestion(cfg, f.analysisId, f.suggestion.id));
    const budget = new EvolutionGovernanceBudget();
    assert.throws(() => budget.charge(128000001));
    const unchanged = snapshot(f.cfg.output);
    await assert.rejects(() => reviewEvolution(f.cfg, { ...reviewInput(f), note: "x".repeat(4001) }));
    await assert.rejects(() => convertEvolution(f.cfg, { ...input, operationId: "../" }));
    assert.deepEqual(snapshot(f.cfg.output), unchanged);
}));
test("空转换目录明确未完成，普通状态查询不创建目录也不接管旧尝试", () => fixture(async (f) => {
    const input = await accepted(f);
    const before = snapshot(f.cfg.output);
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "not-found");
    assert.deepEqual(snapshot(f.cfg.output), before);
    fs.mkdirSync(path.join(f.cfg.output, evolutionConversionDirectory(input.operationId)), { recursive: true });
    assert.equal((await statusEvolutionConversion(f.cfg, input.operationId)).status, "incomplete");
    await assert.rejects(() => convertEvolution(f.cfg, input));
    assert.equal(listMaintenanceProposals(f.cfg).length, 0);
}));
test("prepared可精确续写；result写后响应失败重试无额外写，原生目标硬链接拒绝", () => fixture(async (f) => {
    const input = await accepted(f);
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-prepared")
            throw new Error("stop"); } }));
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-result")
            throw new Error("response lost"); } }));
    const before = snapshot(f.cfg.output);
    assert.equal((await convertEvolution(f.cfg, input)).status, "converted");
    assert.deepEqual(snapshot(f.cfg.output), before);
    const record = readEvolutionConversion(f.cfg.output, input.operationId)!, file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${record.prepared.proposal.id}.json`);
    fs.linkSync(file, path.join(f.base, "target-alias"));
    await assert.rejects(() => statusEvolutionConversion(f.cfg, input.operationId));
}));
test("revalidate只生成需人工完整草稿的计划，旧来源锚点与正文保留", () => fixture(async (f) => {
    const before = loadKnowledgeLedger(f.cfg);
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// explicit change");
    f.index = await buildProjectIndex(f.cfg);
    f.analysisId = (await planEvolution(f.cfg)).analysisId;
    f.suggestion = (await inspectEvolution(f.cfg)).analysis!.suggestions.find(s => s.type === "revalidate")!;
    const input = await accepted(f), result = await convertEvolution(f.cfg, input), plan = loadMaintenanceProposal(f.cfg, result.proposalId)!.revisions[0]!.plan;
    assert.equal(plan.action, "revalidate");
    assert.equal(plan.proposedDraft, null);
    assert.equal(plan.sources[0]!.current, false);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), before);
    assert.equal(plan.sources[0]!.record.statement, "金额下界为1，仅用于测试。");
}));
test("不同建议不能复用审核requestId，截断的准备记录保持损坏而不自动重写", () => fixture(async (f) => {
    await accepted(f);
    const built = await planEvolution(f.cfg), next = (await inspectEvolution(f.cfg)).analysis!.suggestions[0]!;
    await assert.rejects(() => reviewEvolution(f.cfg, { ...reviewInput(f), analysisId: built.analysisId, suggestionId: next.id, expectedHash: next.suggestionHash }));
    const input = await accepted(f);
    await assert.rejects(() => convertEvolution(f.cfg, input, { fault: point => { if (point === "after-prepared")
            throw new Error("synthetic"); } }));
    const file = path.join(f.cfg.output, evolutionConversionDirectory(input.operationId), "prepared.json");
    fs.writeFileSync(file, '{"partial":');
    const before = fs.readFileSync(file);
    await assert.rejects(() => statusEvolutionConversion(f.cfg, input.operationId));
    await assert.rejects(() => convertEvolution(f.cfg, input));
    assert.deepEqual(fs.readFileSync(file), before);
}));
