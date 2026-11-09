/** 真实临时Git→v3副本→新世代→证据草稿→独立检查→原生candidate→人审；全为合成材料。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Git } from "../git";
import { loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger, loadKnowledgeLedger, knowledgeMemoryCandidates } from "./domain-store";
import { saveExperiences, loadExperiences } from "./experience-store";
import { reviewKnowledge } from "./domain";
import { reviewExperience } from "./experience";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planMemoryUpgrade, runMemoryUpgrade } from "./memory-upgrade";
import { runCommitTriggers } from "./commit-trigger";
import { loadTrigger, triggerList, TRIGGER_ROOT } from "./commit-trigger-store";
import { previewTriggerGeneration, acceptTriggerGeneration } from "./trigger-generation";
import { planCandidates, reviewCandidates, importCandidates, inspectCandidates, candidateImportStatus } from "./candidate-service";
import { readCandidateBundle } from "./candidate-store";
import { parseCandidateRequest } from "./candidate-validation";
import { projectIdentity } from "./identity";
import { loadEvents } from "./events";
import { recordArtifactEvents } from "./events";
import { hash } from "./paths";
import { inspectProjectStorage } from "./storage-inspect";
import { snapshotProjectBackup } from "./project-backup-snapshot";
import { BackupBudget } from "./project-backup-files";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { candidateOperationDirectory, candidateDirectory } from "./candidate-store";
import { withCancellation } from "../cancellation";
import { projectMain } from "./cli";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { CandidateRequest, CandidateImportCommand } from "./candidate-types";

const gitExe = process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git", git = new Git(gitExe, 30000);
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f))]; }).sort();
interface Fixture { base: string; cfg: ProjectConfig; config: string; index: ProjectIndex; request: (kind?: "knowledge" | "experience", title?: string) => CandidateRequest }
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-import-test-"));
    try {
        const root = path.join(base, "source"), output = path.join(base, "native"), config = path.join(base, "original.json"); fs.mkdirSync(root);
        await git.raw(root, ["init", "-b", "main"]); await git.raw(root, ["config", "user.name", "Synthetic"]); await git.raw(root, ["config", "user.email", "synthetic@example.invalid"]); await git.raw(root, ["config", "core.autocrlf", "false"]);
        const change = async (n: number) => { fs.writeFileSync(path.join(root, "app.ts"), `export const minimum=${n};\n// <script>synthetic text</script> ${"中😀".repeat(250)}\n`); await git.raw(root, ["add", "."]); await git.raw(root, ["commit", "-m", "synthetic-only"]); };
        await change(1);
        fs.writeFileSync(config, JSON.stringify({ root, output, gitExe, memoryEvolution: { enabled: true, onIndexedCommit: true, commitTrigger: { targets: [{ repository: "root", targetRef: "refs/heads/main" }], maxCommits: 20, maxDiffChars: 12000, maxDraftBytes: 1000000, maxComparisonBytes: 8000000 } } }));
        const original = loadProjectConfig(config); await buildProjectIndex(original); saveKnowledgeLedger(original, { version: 2, revisions: [], appliedOperations: [] }); saveExperiences(original, { version: 2, revisions: [], appliedOperations: [] }); await runCommitTriggers(original);
        const backupPlan = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
        const backup = await runProjectBackup({ plan: backupPlan.directory, expectedHash: backupPlan.planHash, output: path.join(base, "backup") });
        const upgrade = await planMemoryUpgrade({ config, kind: "both", backup: backup.directory, output: path.join(base, "upgrade-plan") });
        const upgraded = await runMemoryUpgrade({ plan: upgrade.directory, expectedHash: upgrade.planHash, output: path.join(base, "v3") });
        const cfg = { ...original, output: upgraded.directory }, v3config = path.join(base, "v3.json"); fs.writeFileSync(v3config, JSON.stringify(cfg));
        const preview = await previewTriggerGeneration(cfg, "root", "refs/heads/main"); await acceptTriggerGeneration(cfg, { repository: "root", targetRef: "refs/heads/main", expectedHash: preview.expectedHash, operationId: "1".repeat(32), reason: "合成v3副本明确新基线" });
        await change(2); const index = await buildProjectIndex(cfg); const outcomes = await runCommitTriggers(cfg); assert.equal(outcomes[0]!.status, "complete", JSON.stringify(outcomes));
        const id = triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`)[0]!, trigger = loadTrigger(cfg.output, id);
        const request = (kind: "knowledge" | "experience" = "knowledge", title = "合成边界规则"): CandidateRequest => {
            const evidence = ["F:root/app.ts"], event = loadEvents(cfg).find(e => e.commit?.sha === trigger.accepted.commitSHA)!;
            const refs = kind === "experience" ? [...evidence, event.source] : evidence;
            return { version: 1, projectId: projectIdentity(cfg), kind, repository: "root", sourceTriggerId: id, sourceAcceptedHash: trigger.acceptedHash, sourceResultHash: trigger.resultHash!, evidenceReferences: refs, eventReferences: kind === "experience" ? [event.id] : [],
                drafts: kind === "knowledge" ? [{ kind: "rule", title, statement: "最小值为2；仅合成材料。", evidence, uncertainties: ["未验证业务效果"] }] : [{ title, problem: "边界变化", conditions: ["仅合成项目"], solution: "核对最小值", contraindications: ["不是部署证明"], repositories: ["root"], sourceEvents: [event.id], evidence: refs }], budget: { maxEntries: 20, maxEvidenceBytes: 1000000, maxDraftBytes: 1000000, maxInputBytes: 128000000 } };
        };
        await action({ base, cfg, config: v3config, index, request });
    } finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("candidate-import-test-")); fs.rmSync(base, { recursive: true, force: true }); }
}
async function ready(f: Fixture, kind: "knowledge" | "experience" = "knowledge", id = "a".repeat(32)) {
    const plan = await planCandidates(f.cfg, f.request(kind));
    const review = await reviewCandidates(f.cfg, { bundleId: plan.bundleId, expectedHash: plan.planHash, decision: "accept", note: "合成独立检查，仅同意导入candidate", operationId: "b".repeat(32) });
    const command: CandidateImportCommand = { version: 1, projectId: projectIdentity(f.cfg), kind, bundleId: plan.bundleId, planHash: plan.planHash, reviewHash: review.reviewHash, operationId: id };
    return { plan, review, command };
}
test("5b2完整原生闭环：封存全文、独立accept不写K、导入仅candidate、人审才accepted", () => fixture(async f => {
    const source = snapshot(f.cfg.root), before = fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), { plan, command } = await ready(f);
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/domain.json")), before);
    const bundle = readCandidateBundle(f.cfg.output, plan.bundleId).bundle; assert.equal(bundle.evidence.files[0]!.text, fs.readFileSync(path.join(f.cfg.root, "app.ts"), "utf8"));
    const result = await importCandidates(f.cfg, command); assert.equal(result.status, "committed");
    const ledger = loadKnowledgeLedger(f.cfg), row = ledger.revisions[0]!; assert.equal(row.decision, "candidate"); assert.equal(ledger.candidateImports!.length, 1);
    assert.equal(knowledgeMemoryCandidates(f.index, f.cfg, "minimum").length, 0);
    await reviewKnowledge(f.index, f.cfg, { id: row.id, revision: 1, decision: "accept", note: "合成原生独立人审" });
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.at(-1)!.decision, "accepted");
    const count = loadKnowledgeLedger(f.cfg).revisions.length; await importCandidates(f.cfg, command); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, count); assert.equal(candidateImportStatus(f.cfg, command.operationId).laterRevisions, true);
    assert.deepEqual(snapshot(f.cfg.root), source);
}));
test("5b2 X完整事件和C/F证据导入后原生人审，条件与反例保持", () => fixture(async f => {
    const { command, plan } = await ready(f, "experience"); const bundle = readCandidateBundle(f.cfg.output, plan.bundleId).bundle; assert.equal(bundle.evidence.events.length, 1); assert.equal(bundle.evidence.commits.length, 1);
    await importCandidates(f.cfg, command); const ledger = loadExperiences(f.cfg), row = ledger.revisions[0]!; assert.equal(row.decision, "candidate");
    await reviewExperience(f.index, f.cfg, { id: row.id, revision: 1, decision: "accept", note: "合成独立经验人审" });
    assert.deepEqual(loadExperiences(f.cfg).revisions.at(-1)!.contraindications, ["不是部署证明"]); assert.deepEqual(loadExperiences(f.cfg).candidateImports, ledger.candidateImports);
}));
test("5b2 unknown系统字段、跨范围、未读引用、scope-only与预算在首次写前拒绝", () => fixture(async f => {
    const request = f.request(), before = snapshot(f.cfg.output);
    for (const change of [{ decision: "accepted" }, { id: "x" }, { anchors: [] }, { origin: "human" }, { scenarioRule: { version: 1, mode: "scope-only" } }, { evidence: ["F:other/app.ts"] }]) await assert.rejects(() => planCandidates(f.cfg, { ...request, drafts: [{ ...request.drafts[0], ...change }] }));
    assert.throws(() => parseCandidateRequest({ ...request, extra: "Gold" }));
    await assert.rejects(() => planCandidates(f.cfg, { ...request, budget: { ...request.budget, maxInputBytes: 4096 } }));
    await assert.rejects(() => planCandidates(f.cfg, { ...request, evidenceReferences: ["F:root/not-read.ts"], drafts: [{ ...request.drafts[0], evidence: ["F:root/not-read.ts"] }] }));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
for (const phase of ["prepared", "before-replace", "after-replace", "before-result"] as const) test(`5b2 ${phase}故障精确恢复，不重写候选或追加第二份回执`, () => fixture(async f => {
    const { command } = await ready(f); await assert.rejects(() => importCandidates(f.cfg, command, { point: point => { if (point === phase) throw new Error("synthetic failure"); } }));
    const first = candidateImportStatus(f.cfg, command.operationId); assert.equal(first.status, ["after-replace", "before-result"].includes(phase) ? "committed" : "prepared-not-committed");
    const result = await importCandidates(f.cfg, command); assert.equal(result.status, "committed"); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1); assert.equal(loadKnowledgeLedger(f.cfg).candidateImports!.length, 1);
}));
test("5b2拒绝/过期检查、已有ID、同操作不同内容与跨K/X复用拒绝", () => fixture(async f => {
    const plan = await planCandidates(f.cfg, f.request()); const review = await reviewCandidates(f.cfg, { bundleId: plan.bundleId, expectedHash: plan.planHash, decision: "reject", note: "合成拒绝", operationId: "b".repeat(32) });
    const command = { version: 1, projectId: projectIdentity(f.cfg), kind: "knowledge", bundleId: plan.bundleId, planHash: plan.planHash, reviewHash: review.reviewHash, operationId: "a".repeat(32) };
    await assert.rejects(() => importCandidates(f.cfg, command));
    const nextPlan = await planCandidates(f.cfg, f.request("knowledge", "另一规则")), nextReview = await reviewCandidates(f.cfg, { bundleId: nextPlan.bundleId, expectedHash: nextPlan.planHash, decision: "accept", note: "合成", operationId: "c".repeat(32) });
    const next = { ...command, bundleId: nextPlan.bundleId, planHash: nextPlan.planHash, reviewHash: nextReview.reviewHash };
    await importCandidates(f.cfg, next); await assert.rejects(() => importCandidates(f.cfg, { ...next, kind: "experience" }));
    await assert.rejects(() => planCandidates(f.cfg, f.request("knowledge", "另一规则")), /already-owned/);
}));
test("5b2资料变化和取消保留prepared，冲突不重绑；inspect/status只读", () => fixture(async f => {
    const { command, plan } = await ready(f), controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => importCandidates(f.cfg, command, { point: p => { if (p === "prepared") controller.abort(); } })));
    assert.equal(candidateImportStatus(f.cfg, command.operationId).status, "prepared-not-committed");
    const ledger = loadKnowledgeLedger(f.cfg); fs.writeFileSync(path.join(f.cfg.output, "knowledge/domain.json"), JSON.stringify(ledger, null, 2) + "\n\n");
    assert.equal(candidateImportStatus(f.cfg, command.operationId).status, "conflict"); await assert.rejects(() => importCandidates(f.cfg, command));
    const before = snapshot(f.cfg.output); assert.equal((await inspectCandidates(f.cfg, plan.bundleId)).freshness, "stale"); candidateImportStatus(f.cfg, command.operationId); assert.deepEqual(snapshot(f.cfg.output), before);
    for (const args of [["evolution-candidate-import", "--config", f.config], ["evolution-candidate-inspect", "--config", f.config, "--id", plan.bundleId, "--output", f.base], ["evolution-candidate-status", "--config", f.config, "--operation-id", command.operationId, "extra"]]) await assert.rejects(() => projectMain(args));
}));
test("5b2正式来源闭包与完整备份恢复可核对非空导入回执，缺prepared阻断", () => fixture(async f => {
    const { command, plan } = await ready(f); await importCandidates(f.cfg, command);
    const storage = inspectProjectStorage(f.cfg); assert.equal(storage.closure.complete, true, JSON.stringify(storage.blockers));
    const selected = snapshotProjectBackup(f.cfg, "authority", new BackupBudget()).selected;
    assert.ok(selected.includes(`${candidateOperationDirectory(command.operationId)}/prepared.json`)); assert.ok(selected.includes(`${candidateDirectory(plan.bundleId)}/review.json`));
    const bp = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "import-backup-plan") });
    const backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "import-backup") });
    const restore = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "restore-plan") }), restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.base, "restored") });
    assert.equal(candidateImportStatus({ ...f.cfg, output: restored.directory }, command.operationId).status, "committed");
    const file = path.join(f.cfg.output, candidateOperationDirectory(command.operationId), "prepared.json"); fs.renameSync(file, path.join(f.base, "preserved-prepared.json"));
    assert.equal(inspectProjectStorage(f.cfg).closure.complete, false); assert.throws(() => candidateImportStatus(f.cfg, command.operationId));
}));
test("5b2跨K/X部分完成独立报告，提交后取消不回滚；后续独立计划可继续", () => fixture(async f => {
    const k = await ready(f), xPlan = await planCandidates(f.cfg, f.request("experience"));
    const xReview = await reviewCandidates(f.cfg, { bundleId: xPlan.bundleId, expectedHash: xPlan.planHash, decision: "accept", note: "合成X检查", operationId: "c".repeat(32) });
    const x = { ...k.command, kind: "experience", bundleId: xPlan.bundleId, planHash: xPlan.planHash, reviewHash: xReview.reviewHash, operationId: "d".repeat(32) };
    const controller = new AbortController();
    await assert.rejects(() => withCancellation(controller.signal, () => importCandidates(f.cfg, k.command, { point: phase => { if (phase === "after-replace") { controller.abort(); controller.signal.throwIfAborted(); } } })));
    assert.equal(candidateImportStatus(f.cfg, k.command.operationId).status, "committed");
    await assert.rejects(() => importCandidates(f.cfg, x)); assert.equal(candidateImportStatus(f.cfg, x.operationId).status, "not-started");
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1); assert.equal(loadExperiences(f.cfg).revisions.length, 0);
    const newer = await planCandidates(f.cfg, f.request("experience")), approved = await reviewCandidates(f.cfg, { bundleId: newer.bundleId, expectedHash: newer.planHash, decision: "accept", note: "重新核对当前账本的合成X检查", operationId: "e".repeat(32) });
    await importCandidates(f.cfg, { ...x, bundleId: newer.bundleId, planHash: newer.planHash, reviewHash: approved.reviewHash }); assert.equal(loadExperiences(f.cfg).revisions.length, 1);
}));
test("5b2原始全文多字节预算精确，发布前源码变化拒绝，关系与事件不越界", () => fixture(async f => {
    const request = f.request(), bytes = Buffer.byteLength(fs.readFileSync(path.join(f.cfg.root, "app.ts"), "utf8"));
    assert.ok(bytes > 1024);
    await assert.rejects(() => planCandidates(f.cfg, { ...request, budget: { ...request.budget, maxEvidenceBytes: bytes - 1 } }), /evidence-byte-budget/);
    const exact = await planCandidates(f.cfg, { ...request, budget: { ...request.budget, maxEvidenceBytes: bytes } });
    assert.equal(readCandidateBundle(f.cfg.output, exact.bundleId).bundle.coverage.evidenceBytes, bytes);
    await assert.rejects(() => planCandidates(f.cfg, { ...request, drafts: [{ ...request.drafts[0], conflicts: ["f".repeat(24)] }] }), /relation/);
    await assert.rejects(() => planCandidates(f.cfg, { ...request, eventReferences: ["E:" + "0".repeat(32)] }), /event/);
    await assert.rejects(() => planCandidates(f.cfg, request, { point: phase => { if (phase === "before-plan") fs.writeFileSync(path.join(f.cfg.root, "app.ts"), "explicit synthetic drift\n"); } }));
    assert.equal(fs.readdirSync(path.join(f.cfg.output, "evolution/candidate-bundles")).length, 1);
}));
test("5b2已提交后投影失败可恢复，原生人审后的原候选/回执保持；损坏结果不冒充提交", () => fixture(async f => {
    const { command } = await ready(f);
    const failedProjection = await importCandidates(f.cfg, command, { point: phase => { if (phase === "before-projection") throw new Error("synthetic projection error"); } });
    assert.equal(failedProjection.projection, "pending-explicit-recovery");
    const original = loadKnowledgeLedger(f.cfg).revisions[0]!; await reviewKnowledge(f.index, f.cfg, { id: original.id, revision: 1, decision: "reject", note: "合成后续人审，不由导入决定" });
    await importCandidates(f.cfg, command); const native = loadKnowledgeLedger(f.cfg); assert.equal(native.revisions.length, 2); assert.equal(native.revisions.at(-1)!.decision, "rejected"); assert.deepEqual(native.revisions[0], original);
    const file = path.join(f.cfg.output, candidateOperationDirectory(command.operationId), "result.json"), raw = JSON.parse(fs.readFileSync(file, "utf8")); raw.receiptHash = "0".repeat(64); fs.writeFileSync(file, JSON.stringify(raw));
    const before = snapshot(f.cfg.output); assert.throws(() => candidateImportStatus(f.cfg, command.operationId)); assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("5b2事件产物漂移、硬链接和孤立command冲突拒绝，未提交原账本保持", () => fixture(async f => {
    const artifact = path.join(f.cfg.output, "audits", "candidate-test", "report.json"); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, '{"material":"synthetic"}');
    recordArtifactEvents(f.cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "合成来源", outcome: "not-validated", evidence: ["F:root/app.ts"] }]);
    const event = loadEvents(f.cfg).find(e => e.kind === "audit")!, request = f.request("experience"); request.eventReferences = [event.id]; request.evidenceReferences = ["F:root/app.ts"]; request.drafts = [{ ...(request.drafts[0] as import("./experience-store").ExperienceDraft), sourceEvents: [event.id], evidence: request.evidenceReferences }];
    const plan = await planCandidates(f.cfg, request), approved = await reviewCandidates(f.cfg, { bundleId: plan.bundleId, expectedHash: plan.planHash, decision: "accept", note: "合成产物检查", operationId: "8".repeat(32) });
    const command: CandidateImportCommand = { version: 1, projectId: projectIdentity(f.cfg), kind: "experience", bundleId: plan.bundleId, planHash: plan.planHash, reviewHash: approved.reviewHash, operationId: "9".repeat(32) };
    const before = fs.readFileSync(path.join(f.cfg.output, "knowledge/experiences.json"));
    fs.writeFileSync(artifact, '{"material":"changed"}'); await assert.rejects(() => importCandidates(f.cfg, command)); assert.deepEqual(fs.readFileSync(path.join(f.cfg.output, "knowledge/experiences.json")), before);
    fs.writeFileSync(artifact, '{"material":"synthetic"}');
    const dir = path.join(f.cfg.output, candidateOperationDirectory(command.operationId)); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "command.json"), JSON.stringify(command));
    assert.equal(candidateImportStatus(f.cfg, command.operationId).status, "incomplete"); await assert.rejects(() => importCandidates(f.cfg, { ...command, planHash: "0".repeat(64) }));
    const bundleFile = path.join(f.cfg.output, candidateDirectory(plan.bundleId), "bundle.json"), link = path.join(f.base, "linked-bundle.json"); fs.linkSync(bundleFile, link); await assert.rejects(() => importCandidates(f.cfg, command)); fs.unlinkSync(link);
    await importCandidates(f.cfg, command); assert.equal(loadExperiences(f.cfg).revisions.length, 1);
}));
