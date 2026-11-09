/** MEMORY-2c 原生关系意图测试；合成临时原生账本、人审/维护接口和真实文件恢复，不使用外部服务。 */
import { test, mock } from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as assert from "node:assert/strict";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger, bindEvidence } from "./domain-store";
import { reviewKnowledge } from "./domain";
import { parseScenarioRule } from "./scenario-rules";
import { planMemoryMaintenance, reviewMemoryMaintenance, buildManualMaintenancePlanForReferences } from "./memory-maintenance";
import { applyMemoryMaintenance } from "./memory-apply";
import { listMaintenanceProposals, loadMaintenanceProposal, maintenancePlanHash } from "./maintenance-store";
import { planEvolution, inspectEvolution } from "./evolution-service";
import { previewEvolutionRelation, saveEvolutionRelation, reviewEvolutionRelation, convertEvolutionRelation, inspectEvolutionRelation, statusEvolutionRelation } from "./evolution-relation";
import { readRelationRecord, readRelationConversion, relationIntentDirectory, relationConversionDirectory } from "./evolution-relation-store";
import { parseRelationPreview } from "./evolution-relation-validation";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { projectMain } from "./cli";
import { withCancellation } from "../cancellation";
import { hash } from "./paths";
import { randomUUID } from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { WebGovernance } from "./web-governance";
import { ProjectQueryService } from "./query-service";
import { startProjectServer } from "./server";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { EvolutionRelationSelection } from "./evolution-relation-types";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
    selection: EvolutionRelationSelection;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "evolution-relation-"));
    try {
        const root = path.join(base, "source");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "app.ts"), "export const minimum=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), memoryEvolution: { enabled: true }, memoryGovernance: { maintenance: { enabled: true } } }), index = await buildProjectIndex(cfg), evidence = ["F:root/app.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: ["a", "b"].map(id => ({ id: id.repeat(24), revision: 1, kind: "rule", title: "合成规则 " + id, statement: "合成规则，不证明业务效果。", evidence, anchors: bindEvidence(index, evidence), uncertainties: ["仅测试"], decision: "candidate", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "明确人工合成候选", lifecycle: "active", scenarioRule: parseScenarioRule({ version: 1, mode: "scope-only" }) })) });
        for (const id of ["a", "b"])
            await reviewKnowledge(index, cfg, { id: id.repeat(24), revision: 1, decision: "accept", note: "测试夹具原生审核接口" });
        const apply = async (options: {
            action: "supersede" | "archive";
            id: string;
            targetId?: string;
        }, operationId: string) => { const p = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", ...options })).proposals[0]!, r = await reviewMemoryMaintenance(index, cfg, { id: p.proposal.id, revision: 1, planHash: p.latest.planHash, decision: "accept", note: "合成原生手工维护" }); await applyMemoryMaintenance(index, cfg, { kind: "knowledge", id: p.proposal.id, revision: 1, planHash: p.latest.planHash, approvalHash: r.proposal.reviews[0]!.approvalHash, operationId }); };
        await apply({ action: "supersede", id: "a".repeat(24), targetId: "b".repeat(24) }, "1".repeat(32));
        await apply({ action: "archive", id: "b".repeat(24) }, "2".repeat(32));
        const built = await planEvolution(cfg), analysis = (await inspectEvolution(cfg)).analysis!, suggestion = analysis.suggestions.find(s => s.type === "relation-anomaly")!;
        await action({ base, cfg, index, selection: { analysisId: built.analysisId, suggestionId: suggestion.id, expectedHash: suggestion.suggestionHash, ownerRef: `K:${"a".repeat(24)}:3`, targetRef: `K:${"b".repeat(24)}:3`, action: "remove-relation", relation: "supersedes" } });
    }
    finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("evolution-relation-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(r => r.isFile()).map(r => { const file = path.join(r.parentPath, r.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function saved(f: Fixture) { const preview = await previewEvolutionRelation(f.cfg, f.selection); return (await saveEvolutionRelation(f.cfg, f.selection, preview.previewHash)).intent; }
async function confirmed(f: Fixture) { const intent = await saved(f), r = await reviewEvolutionRelation(f.cfg, { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: " 合成明确撤销替代意图，非原生批准。 ", operationId: "3".repeat(32) }); return { intent, input: { intentId: intent.intentId, expectedHash: intent.intentHash, reviewHash: r.review.reviewHash, operationId: "4".repeat(32) } }; }
test("只读关系预览复用原生手工计划、完整来源与影响，保存意图不生成提案", () => fixture(async (f) => {
    const before = snapshot(f.cfg.output), source = snapshot(f.cfg.root), count = listMaintenanceProposals(f.cfg).length, p = await previewEvolutionRelation(f.cfg, f.selection);
    assert.equal(p.plan.action, "remove-relation");
    assert.equal(p.plan.validationErrors.length, 0);
    assert.deepEqual(p.plan.proposedDraft!.supersedes, []);
    assert.equal(p.plan.impact.potentiallyReselected.length, 2);
    assert.deepEqual(snapshot(f.cfg.output), before);
    const original = buildManualMaintenancePlanForReferences(f.index, f.cfg, { kind: "knowledge", action: "remove-relation", references: [f.selection.ownerRef, f.selection.targetRef], relation: "supersedes" });
    assert.equal(maintenancePlanHash(original), p.planHash);
    const intent = (await saveEvolutionRelation(f.cfg, f.selection, p.previewHash)).intent;
    assert.equal(intent.intentId, p.previewHash.slice(0, 32));
    assert.equal(listMaintenanceProposals(f.cfg).length, count);
    const saved = snapshot(f.cfg.output);
    assert.equal((await saveEvolutionRelation(f.cfg, f.selection, p.previewHash)).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), saved);
    assert.deepEqual(snapshot(f.cfg.root), source);
}));
test("方向/动作独立摘要，结构错误与旧修订/X来源不能创建意图", () => fixture(async (f) => {
    const first = await previewEvolutionRelation(f.cfg, f.selection), reverse = await previewEvolutionRelation(f.cfg, { ...f.selection, ownerRef: f.selection.targetRef, targetRef: f.selection.ownerRef });
    assert.notEqual(first.previewHash, reverse.previewHash);
    assert.ok(reverse.plan.validationErrors.length > 0);
    const conflict = await previewEvolutionRelation(f.cfg, { ...f.selection, action: "conflict", relation: "conflicts" });
    assert.notEqual(conflict.previewHash, first.previewHash);
    for (const selection of [{ ...f.selection, targetRef: f.selection.ownerRef }, { ...f.selection, ownerRef: f.selection.ownerRef.replace(":3", ":2") }, { ...f.selection, targetRef: f.selection.targetRef.replace("K:", "X:") }, { ...f.selection, action: "conflict", relation: "supersedes" }])
        await assert.rejects(() => previewEvolutionRelation(f.cfg, selection as EvolutionRelationSelection));
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => saveEvolutionRelation(f.cfg, f.selection, reverse.previewHash));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("关系意图确认独立保存，驳回/换请求/换摘要拒绝，原生提案仍须C/D", () => fixture(async (f) => {
    const { intent, input } = await confirmed(f), record = readRelationRecord(f.cfg.output, intent.intentId)!;
    assert.equal(record.review!.note, " 合成明确撤销替代意图，非原生批准。 ");
    const ledger = loadKnowledgeLedger(f.cfg), count = listMaintenanceProposals(f.cfg).length;
    const before = snapshot(f.cfg.output);
    assert.equal((await reviewEvolutionRelation(f.cfg, { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: record.review!.note, operationId: record.review!.operationId })).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => reviewEvolutionRelation(f.cfg, { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "reject", note: "改为驳回", operationId: record.review!.operationId }));
    const converted = await convertEvolutionRelation(f.cfg, input), p = loadMaintenanceProposal(f.cfg, converted.proposalId)!;
    assert.equal(p.reviews.length, 0);
    assert.equal(listMaintenanceProposals(f.cfg).length, count + 1);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
    const approved = await reviewMemoryMaintenance(f.index, f.cfg, { id: p.id, revision: 1, planHash: p.revisions[0]!.planHash, decision: "accept", note: "独立原生维护批准" });
    await applyMemoryMaintenance(f.index, f.cfg, { kind: "knowledge", id: p.id, revision: 1, planHash: p.revisions[0]!.planHash, approvalHash: approved.proposal.reviews[0]!.approvalHash, operationId: "5".repeat(32) });
    const status = await statusEvolutionRelation(f.cfg, input.operationId);
    assert.equal(status.status, "converted");
    assert.equal((status.native as {
        state: string;
    }).state, "applied");
    assert.equal((await convertEvolutionRelation(f.cfg, input)).status, "converted");
}));
test("关系意图驳回不生成目标，原生计划阻断不被意图接受清除", () => fixture(async (f) => {
    const intent = await saved(f), r = await reviewEvolutionRelation(f.cfg, { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "reject", note: "暂不采用", operationId: "3".repeat(32) });
    await assert.rejects(() => convertEvolutionRelation(f.cfg, { intentId: intent.intentId, expectedHash: intent.intentHash, reviewHash: r.review.reviewHash, operationId: "4".repeat(32) }));
    const reverse = { ...f.selection, ownerRef: f.selection.targetRef, targetRef: f.selection.ownerRef }, preview = await previewEvolutionRelation(f.cfg, reverse), other = (await saveEvolutionRelation(f.cfg, reverse, preview.previewHash)).intent;
    const review = await reviewEvolutionRelation(f.cfg, { intentId: other.intentId, expectedHash: other.intentHash, decision: "accept", note: "接受明确意图但原生仍有阻断", operationId: "6".repeat(32) }), converted = await convertEvolutionRelation(f.cfg, { intentId: other.intentId, expectedHash: other.intentHash, reviewHash: review.review.reviewHash, operationId: "7".repeat(32) }), proposal = loadMaintenanceProposal(f.cfg, converted.proposalId)!;
    assert.ok(proposal.revisions[0]!.plan.validationErrors.length);
    await assert.rejects(() => reviewMemoryMaintenance(f.index, f.cfg, { id: proposal.id, revision: 1, planHash: proposal.revisions[0]!.planHash, decision: "accept", note: "不能绕过阻断" }));
}));
test("保存/审核/转换前来源漂移拒绝；旧意图查看只读过期，缺失不建库", () => fixture(async (f) => {
    const p = await previewEvolutionRelation(f.cfg, f.selection);
    await assert.rejects(() => saveEvolutionRelation(f.cfg, f.selection, p.previewHash, { beforeWrite: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift") }));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "knowledge/evolution-relations")), false);
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => previewEvolutionRelation(f.cfg, f.selection));
    const missing = { ...f.cfg, output: path.join(f.base, "missing") };
    assert.equal((await inspectEvolutionRelation(missing, "f".repeat(32))).status, "not-found");
    assert.equal(fs.existsSync(missing.output), false);
}));
test("prepared后中断可续写，写目标后丢失回执可恢复且保留后续原生人审", () => fixture(async (f) => {
    const { input } = await confirmed(f);
    await assert.rejects(() => convertEvolutionRelation(f.cfg, input, { fault: p => { if (p === "after-prepared")
            throw new Error("fault"); } }));
    assert.equal((await statusEvolutionRelation(f.cfg, input.operationId)).status, "prepared");
    await assert.rejects(() => convertEvolutionRelation(f.cfg, { ...input, operationId: "6".repeat(32) }));
    await assert.rejects(() => convertEvolutionRelation(f.cfg, input, { fault: p => { if (p === "after-proposal")
            throw new Error("receipt loss"); } }));
    assert.equal((await statusEvolutionRelation(f.cfg, input.operationId)).status, "target-written-receipt-missing");
    const op = readRelationConversion(f.cfg.output, input.operationId)!;
    await reviewMemoryMaintenance(f.index, f.cfg, { id: op.prepared.proposal.id, revision: 1, planHash: op.prepared.proposal.revisions[0]!.planHash, decision: "reject", note: "独立原生驳回" });
    const file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${op.prepared.proposal.id}.json`), bytes = fs.readFileSync(file);
    assert.equal((await convertEvolutionRelation(f.cfg, input)).status, "converted");
    assert.deepEqual(fs.readFileSync(file), bytes);
    const before = snapshot(f.cfg.output);
    assert.equal((await convertEvolutionRelation(f.cfg, { ...input, operationId: "6".repeat(32) })).operationId, input.operationId);
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("取消不回滚已写目标，目标缺失保持未知，冲突与损坏不自动修复", () => fixture(async (f) => {
    const { input } = await confirmed(f), controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => convertEvolutionRelation(f.cfg, input, { fault: p => { if (p === "after-proposal")
            controller.abort(); } })));
    assert.equal((await statusEvolutionRelation(f.cfg, input.operationId)).status, "target-written-receipt-missing");
    const result = await convertEvolutionRelation(f.cfg, input), file = path.join(f.cfg.output, `knowledge/maintenance/proposals/${result.proposalId}.json`), raw = fs.readFileSync(file);
    fs.unlinkSync(file);
    assert.equal((await statusEvolutionRelation(f.cfg, input.operationId)).status, "outcome-unknown");
    assert.equal((await convertEvolutionRelation(f.cfg, input)).status, "outcome-unknown");
    assert.equal(fs.existsSync(file), false);
    const p = JSON.parse(raw.toString());
    p.revisions[0].plan.rationale += "changed";
    p.revisions[0].planHash = maintenancePlanHash(p.revisions[0].plan);
    fs.writeFileSync(file, JSON.stringify(p));
    await assert.rejects(() => statusEvolutionRelation(f.cfg, input.operationId));
}));
test("意图/转换硬链接、未知字段和半写文件拒绝，空目录明确未完成", () => fixture(async (f) => {
    const intent = await saved(f), file = path.join(f.cfg.output, relationIntentDirectory(intent.intentId), "intent.json");
    fs.linkSync(file, path.join(f.base, "alias"));
    await assert.rejects(() => inspectEvolutionRelation(f.cfg, intent.intentId));
    fs.unlinkSync(path.join(f.base, "alias"));
    const raw = fs.readFileSync(file);
    fs.writeFileSync(file, '{"partial":');
    await assert.rejects(() => inspectEvolutionRelation(f.cfg, intent.intentId));
    fs.writeFileSync(file, raw);
    fs.writeFileSync(path.join(path.dirname(file), "unknown.json"), "{}");
    await assert.rejects(() => inspectEvolutionRelation(f.cfg, intent.intentId));
    const id = "f".repeat(32);
    fs.mkdirSync(path.join(f.cfg.output, relationConversionDirectory(id)), { recursive: true });
    assert.equal((await statusEvolutionRelation(f.cfg, id)).status, "incomplete");
}));
test("存储严格闭包保护关系意图和未完成转换，备份恢复可只读核对并显式恢复", () => fixture(async (f) => {
    const { input } = await confirmed(f);
    await assert.rejects(() => convertEvolutionRelation(f.cfg, input, { fault: p => { if (p === "after-proposal")
            throw new Error("crash"); } }));
    const storage = inspectProjectStorage(f.cfg);
    assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    assert.ok(storage.files.some(file => file.path.startsWith("knowledge/evolution-relations/") && file.category === "authority" && file.protected));
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "bp") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), r = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const cfg = { ...f.cfg, output: r.directory }, before = snapshot(cfg.output);
    assert.equal((await statusEvolutionRelation(cfg, input.operationId)).status, "target-written-receipt-missing");
    assert.deepEqual(snapshot(cfg.output), before);
    assert.equal((await convertEvolutionRelation(cfg, input)).status, "converted");
    assert.equal(inspectProjectStorage(cfg).closure.complete, true);
}));
test("原生不同种类/历史定位/范围与失效来源门禁保持，伪方向摘要不能放行", () => fixture(async (f) => {
    const preview = await previewEvolutionRelation(f.cfg, f.selection), changed = structuredClone(preview);
    changed.selection.relation = "conflicts";
    const { previewHash, ...body } = changed;
    changed.previewHash = evolutionGovernanceHash(body);
    assert.throws(() => parseRelationPreview(changed));
    const ledger = loadKnowledgeLedger(f.cfg), b = ledger.revisions.find(r => r.id === "b".repeat(24) && r.revision === 3)!;
    b.kind = "concept";
    saveKnowledgeLedger(f.cfg, ledger);
    assert.throws(() => buildManualMaintenancePlanForReferences(f.index, f.cfg, { kind: "knowledge", action: "conflict", references: [f.selection.ownerRef, f.selection.targetRef] }));
    b.kind = "rule";
    b.applicability = "historical";
    saveKnowledgeLedger(f.cfg, ledger);
    assert.throws(() => buildManualMaintenancePlanForReferences(f.index, f.cfg, { kind: "knowledge", action: "conflict", references: [f.selection.ownerRef, f.selection.targetRef] }));
    b.applicability = "current";
    b.evidence = ["F:other/app.ts"];
    b.anchors = [{ evidence: b.evidence[0]!, fingerprint: "0".repeat(64) }];
    saveKnowledgeLedger(f.cfg, ledger);
    assert.throws(() => buildManualMaintenancePlanForReferences(f.index, f.cfg, { kind: "knowledge", action: "conflict", references: [f.selection.ownerRef, f.selection.targetRef] }));
}));
test("CLI preview/save/inspect/review/convert/status贯通，参数重复/错用严格拒绝", () => fixture(async (f) => {
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    for (const args of [["evolution-relation-preview", "--config", config], ["evolution-relation-inspect", "--config", config, "--intent-id", "../x"], ["index", "--owner-ref", f.selection.ownerRef]])
        await assert.rejects(() => projectMain(args));
    const writer = mock.method(process.stdout, "write", () => true);
    try {
        const preview = await previewEvolutionRelation(f.cfg, f.selection), selection = ["--config", config, "--analysis-id", f.selection.analysisId, "--id", f.selection.suggestionId, "--owner-ref", f.selection.ownerRef, "--target-ref", f.selection.targetRef, "--action", "remove-relation", "--relation", "supersedes"];
        assert.equal(await projectMain(["evolution-relation-preview", ...selection, "--expected-hash", f.selection.expectedHash]), 0);
        assert.equal(await projectMain(["evolution-relation-save", ...selection, "--expected-hash", preview.previewHash, "--suggestion-hash", f.selection.expectedHash]), 0);
        const intent = readRelationRecord(f.cfg.output, preview.previewHash.slice(0, 32))!.intent;
        assert.equal(await projectMain(["evolution-relation-review", "--config", config, "--intent-id", intent.intentId, "--expected-hash", intent.intentHash, "--decision", "accept", "--note", "合成CLI确认", "--operation-id", "3".repeat(32)]), 0);
        const review = readRelationRecord(f.cfg.output, intent.intentId)!.review!;
        assert.equal(await projectMain(["evolution-relation-convert", "--config", config, "--intent-id", intent.intentId, "--expected-hash", intent.intentHash, "--review-hash", review.reviewHash, "--operation-id", "4".repeat(32)]), 0);
        const before = snapshot(f.cfg.output);
        assert.equal(await projectMain(["evolution-relation-inspect", "--config", config, "--intent-id", intent.intentId]), 0);
        assert.equal(await projectMain(["evolution-relation-status", "--config", config, "--operation-id", "4".repeat(32)]), 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    finally {
        writer.mock.restore();
    }
}));
test("循环建议只能按明确方向预览，孤立/裁剪目标及超预算保守拒绝", () => fixture(async (f) => {
    const ledger = loadKnowledgeLedger(f.cfg), a = ledger.revisions.find(r => r.id === "a".repeat(24) && r.revision === 3)!, b = ledger.revisions.find(r => r.id === "b".repeat(24) && r.revision === 3)!;
    b.lifecycle = "active";
    b.supersedes = [a.id];
    saveKnowledgeLedger(f.cfg, ledger);
    let built = await planEvolution(f.cfg), analysis = (await inspectEvolution(f.cfg)).analysis!, suggestion = analysis.suggestions.find(s => s.reason.includes("循环"))!;
    const selection = { ...f.selection, analysisId: built.analysisId, suggestionId: suggestion.id, expectedHash: suggestion.suggestionHash };
    const removal = await previewEvolutionRelation(f.cfg, selection);
    assert.equal(removal.plan.action, "remove-relation");
    assert.deepEqual(removal.plan.proposedDraft!.supersedes, []);
    const add = await previewEvolutionRelation(f.cfg, { ...selection, action: "supersede", relation: "supersedes" });
    assert.ok(add.plan.validationErrors.length > 0);
    a.supersedes!.push("f".repeat(24));
    saveKnowledgeLedger(f.cfg, ledger);
    built = await planEvolution(f.cfg);
    analysis = (await inspectEvolution(f.cfg)).analysis!;
    suggestion = analysis.suggestions.find(s => s.reason.includes("不存在"))!;
    await assert.rejects(() => previewEvolutionRelation(f.cfg, { ...selection, analysisId: built.analysisId, suggestionId: suggestion.id, expectedHash: suggestion.suggestionHash }));
    await assert.rejects(() => previewEvolutionRelation({ ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, maxInputBytes: 4096 } }, selection));
}));
test("已保存意图新审核/未写目标转换遇漂移拒绝，结果后应答丢失精确重试只读", () => fixture(async (f) => {
    const { intent, input } = await confirmed(f);
    await assert.rejects(() => convertEvolutionRelation(f.cfg, input, { fault: p => { if (p === "after-result")
            throw new Error("response lost"); } }));
    const before = snapshot(f.cfg.output);
    assert.equal((await convertEvolutionRelation(f.cfg, input)).replayed, true);
    assert.deepEqual(snapshot(f.cfg.output), before);
    fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift");
    assert.equal((await inspectEvolutionRelation(f.cfg, intent.intentId)).status, "stale");
    const disabled = { ...f.cfg, memoryEvolution: { ...f.cfg.memoryEvolution!, enabled: false } };
    assert.equal((await statusEvolutionRelation(disabled, input.operationId)).status, "converted");
    await assert.rejects(() => reviewEvolutionRelation(disabled, { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: "new", operationId: "6".repeat(32) }));
}));
test("Web关系预览只读/当前性/预算，保存确认转换分开且K未应用", () => fixture(async (f) => {
    f.cfg.web = { enabled: true, allowReview: true, allowApply: false, allowTasks: false, sessionIdleMs: 1000, sessionMaxMs: 1000, maxSessions: 1, maxGraphNodes: 100, maxGraphEdges: 100, maxQueryBytes: 2000000, maxReadBytes: 256000000 };
    const q = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output), preview = await q.query("relation-preview", f.selection as unknown as Record<string, string>);
    assert.deepEqual(snapshot(f.cfg.output), before);
    const p = (preview.data as {
        preview: {
            previewHash: string;
        };
    }).preview, g = new WebGovernance(f.cfg), save = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash }, saved = await g.relation("relation-save", save);
    assert.equal(saved.authority, "committed");
    const intent = readRelationRecord(f.cfg.output, saved.outcome!.intentId)!.intent;
    const review = { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: "合成Web明确意图", operationId: "3".repeat(32) }, reviewed = await g.relation("relation-review", review);
    assert.equal(reviewed.authority, "committed");
    const ledger = loadKnowledgeLedger(f.cfg), conversion = { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, reviewHash: reviewed.outcome!.reviewHash!, operationId: "4".repeat(32) }, result = await g.relation("relation-convert", conversion);
    assert.equal(result.outcome!.nativeState, "converted");
    assert.equal(loadMaintenanceProposal(f.cfg, result.outcome!.proposalId!)!.reviews.length, 0);
    assert.deepEqual(loadKnowledgeLedger(f.cfg), ledger);
    const after = snapshot(f.cfg.output);
    await g.relation("relation-save", save);
    await g.relation("relation-review", review);
    await g.relation("relation-convert", conversion);
    await g.inspectRelation(conversion.requestId);
    assert.deepEqual(snapshot(f.cfg.output), after);
    await assert.rejects(() => g.relation("relation-review", { ...review, note: "different" }));
    await assert.rejects(() => q.query("relation-intent", { intentId: intent.intentId }, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, relationIntentDirectory(intent.intentId), "review.json"), " ") }));
}));
test("Web原生已写但日志丢失可只读确认，转换缺回执用新请求/原操作恢复", () => fixture(async (f) => {
    f.cfg = parseProjectConfig({ ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_RELATION_TOKEN" }, web: { enabled: true, allowReview: true } });
    const p = await previewEvolutionRelation(f.cfg, f.selection), save = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash }, g = new WebGovernance(f.cfg, { atStage: s => { if (s === "before-result")
            throw new Error("lost"); } });
    await assert.rejects(() => g.relation("relation-save", save));
    const reader = new WebGovernance(f.cfg), result = await reader.inspectRelation(save.requestId);
    assert.equal(result.authority, "committed");
    assert.equal(result.journalStatus, "outcome-unknown");
    const before = snapshot(f.cfg.output);
    await reader.relation("relation-save", save);
    assert.deepEqual(snapshot(f.cfg.output), before);
    const intent = readRelationRecord(f.cfg.output, result.outcome!.intentId)!.intent, r = await reader.relation("relation-review", { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: "合成确认", operationId: "3".repeat(32) }), input = { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, reviewHash: r.outcome!.reviewHash!, operationId: "4".repeat(32) }, fault = new WebGovernance(f.cfg, { atStage: s => { if (s === "after-commit")
            throw new Error("receipt loss"); } });
    assert.equal((await fault.relation("relation-convert", input)).outcome!.nativeState, "target-written-receipt-missing");
    assert.equal((await reader.relation("relation-convert", input)).status, "outcome-unknown");
    assert.equal((await reader.relation("relation-convert", { ...input, requestId: randomUUID() })).status, "completed");
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
}));
test("Web受理/运行中断不重放，停机和关闭开关禁止新写但保留查询", () => fixture(async (f) => {
    f.cfg = parseProjectConfig({ ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_RELATION_TOKEN" }, web: { enabled: true, allowReview: true } });
    const p = await previewEvolutionRelation(f.cfg, f.selection);
    for (const stage of ["accepted", "running"]) {
        const input = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash }, g = new WebGovernance(f.cfg, { atStage: s => { if (s === stage)
                throw new Error("interrupt"); } });
        await assert.rejects(() => g.relation("relation-save", input));
        const reader = new WebGovernance(f.cfg), before = snapshot(f.cfg.output);
        assert.equal((await reader.inspectRelation(input.requestId)).status, "outcome-unknown");
        await reader.relation("relation-save", input);
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    let stopped: WebGovernance;
    stopped = new WebGovernance(f.cfg, { atStage: s => { if (s === "before-commit")
            stopped.stop(); } });
    assert.notEqual((await stopped.relation("relation-save", { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash })).authority, "committed");
    await stopped.drain();
    const g = new WebGovernance(f.cfg), input = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash };
    await g.relation("relation-save", input);
    f.cfg.web!.allowReview = false;
    assert.equal((await g.inspectRelation(input.requestId)).authority, "committed");
    await assert.rejects(() => g.relation("relation-save", { ...input, requestId: randomUUID() }));
}));
test("Web关系记录进入备份，已写目标缺回执恢复后仍查询/显式继续", () => fixture(async (f) => {
    f.cfg = parseProjectConfig({ ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_RELATION_TOKEN" }, web: { enabled: true, allowReview: true } });
    const p = await previewEvolutionRelation(f.cfg, f.selection), g = new WebGovernance(f.cfg), s = await g.relation("relation-save", { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash }), intent = readRelationRecord(f.cfg.output, s.outcome!.intentId)!.intent, r = await g.relation("relation-review", { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept", note: "合成", operationId: "3".repeat(32) }), input = { requestId: randomUUID(), intentId: intent.intentId, expectedHash: intent.intentHash, reviewHash: r.outcome!.reviewHash!, operationId: "4".repeat(32) };
    await new WebGovernance(f.cfg, { atStage: s => { if (s === "after-commit")
            throw new Error("crash"); } }).relation("relation-convert", input);
    const config = path.join(f.base, "config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const bp = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "plan") }), b = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "backup") }), rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "rp") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
    const cfg = { ...f.cfg, output: restored.directory }, reader = new WebGovernance(cfg), before = snapshot(cfg.output);
    assert.equal((await reader.inspectRelation(input.requestId)).outcome!.nativeState, "target-written-receipt-missing");
    assert.deepEqual(snapshot(cfg.output), before);
    assert.equal((await reader.relation("relation-convert", { ...input, requestId: randomUUID() })).status, "completed");
}));
test("HTTP关系治理强制会话/Origin/CSRF及严格DTO，预览/命令GET不写入或调用executor", () => fixture(async (f) => {
    f.cfg = parseProjectConfig({ ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_RELATION_TOKEN" }, web: { enabled: true, allowReview: true } });
    const old = process.env.CC_RELATION_TOKEN, token = "synthetic-relation-token-at-least-32-characters";
    process.env.CC_RELATION_TOKEN = token;
    let calls = 0;
    const server = await startProjectServer(f.cfg, async () => { calls++; return null; }), port = (server.server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    let cookie = "", csrf = "";
    const send = (route: string, value?: unknown, headers: Record<string, string> = {}, raw?: string) => new Promise<{
        status: number;
        body: any;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const text = raw ?? (value === undefined ? undefined : JSON.stringify(value)), req = http.request({ host: "127.0.0.1", port, path: "/ui-api/v1/" + route, method: text === undefined ? "GET" : "POST", headers: { Origin: origin, ...cookie ? { Cookie: cookie, "X-CSRF-Token": csrf } : {}, ...text ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) } : {}, ...headers } }, res => { const chunks: Buffer[] = []; res.on("data", c => chunks.push(c)); res.on("end", () => resolve({ status: res.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString()), headers: res.headers })); }); req.on("error", reject); req.end(text); });
    try {
        const route = "relation-preview?" + new URLSearchParams(f.selection as unknown as Record<string, string>).toString();
        assert.equal((await send(route)).status, 401);
        const login = await send("session", { token });
        cookie = login.headers["set-cookie"]![0]!.split(";")[0]!;
        csrf = login.body.csrfToken;
        const before = snapshot(f.cfg.output), p = (await send(route)).body.data.preview;
        assert.deepEqual(snapshot(f.cfg.output), before);
        const input = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash };
        assert.equal((await send("commands/relation-save", input, { "X-CSRF-Token": "bad" })).status, 403);
        assert.equal((await send("commands/relation-save", input, { Origin: "http://bad.invalid" })).status, 403);
        assert.equal((await send("commands/relation-save", { ...input, actor: "admin" })).status, 400);
        assert.equal((await send("commands/relation-save", {}, {}, '{"requestId":"a","requestId":"b"}')).status, 400);
        assert.equal((await send("commands/relation-save", input)).body.authority, "committed");
        const after = snapshot(f.cfg.output);
        assert.equal((await send(`relation-commands/${input.requestId}`)).body.status, "completed");
        assert.deepEqual(snapshot(f.cfg.output), after);
        assert.equal(calls, 0);
    }
    finally {
        await server.close();
        if (old === undefined)
            delete process.env.CC_RELATION_TOKEN;
        else
            process.env.CC_RELATION_TOKEN = old;
    }
}));
test("Web关系日志硬链接/链篡改和伪造状态拒绝，预算不足不写入", () => fixture(async (f) => {
    f.cfg = parseProjectConfig({ ...f.cfg, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_RELATION_TOKEN" }, web: { enabled: true, allowReview: true } });
    const p = await previewEvolutionRelation(f.cfg, f.selection), g = new WebGovernance(f.cfg), input = { requestId: randomUUID(), selection: f.selection, expectedPreviewHash: p.previewHash };
    for (const bad of [{ ...input, actor: "admin" }, { ...input, requestId: "../" }, { ...input, selection: { ...f.selection, targetRef: f.selection.ownerRef } }])
        await assert.rejects(() => g.relation("relation-save", bad));
    await g.relation("relation-save", input);
    const file = path.join(f.cfg.output, `service-relation-commands/${input.requestId}/result.json`), original = fs.readFileSync(file);
    fs.linkSync(file, path.join(f.base, "alias-log"));
    await assert.rejects(() => g.inspectRelation(input.requestId));
    fs.unlinkSync(path.join(f.base, "alias-log"));
    const r = JSON.parse(original.toString());
    r.previousHash = "0".repeat(64);
    fs.writeFileSync(file, JSON.stringify(r));
    await assert.rejects(() => new WebGovernance(f.cfg).inspectRelation(input.requestId));
    fs.writeFileSync(file, original);
    const tiny = { ...f.cfg, web: { ...f.cfg.web!, maxReadBytes: 1024 } };
    await assert.rejects(() => new WebGovernance(tiny).inspectRelation(input.requestId));
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, true);
}));
test("已保存意图审核前资料变化拒绝，发布钩子不能替换授权或重放请求", () => fixture(async (f) => {
    const intent = await saved(f), input = { intentId: intent.intentId, expectedHash: intent.intentHash, decision: "accept" as const, note: "合成", operationId: "3".repeat(32) };
    await assert.rejects(() => reviewEvolutionRelation(f.cfg, input, { beforeWrite: () => fs.appendFileSync(path.join(f.cfg.root, "app.ts"), "// drift") }));
    assert.equal(readRelationRecord(f.cfg.output, intent.intentId)!.review, null);
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => reviewEvolutionRelation(f.cfg, input));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("不同关系意图不能复用审核请求，原生关联相同也不把新意图当旧批准", () => fixture(async (f) => {
    const first = await confirmed(f), reverse = { ...f.selection, ownerRef: f.selection.targetRef, targetRef: f.selection.ownerRef }, p = await previewEvolutionRelation(f.cfg, reverse), second = (await saveEvolutionRelation(f.cfg, reverse, p.previewHash)).intent;
    assert.notEqual(first.intent.intentHash, second.intentHash);
    await assert.rejects(() => reviewEvolutionRelation(f.cfg, { intentId: second.intentId, expectedHash: second.intentHash, decision: "accept", note: "第二意图", operationId: "3".repeat(32) }));
    await assert.rejects(() => convertEvolutionRelation(f.cfg, { ...first.input, intentId: second.intentId, expectedHash: second.intentHash }));
}));
