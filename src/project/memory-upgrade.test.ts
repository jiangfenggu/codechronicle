/** MEMORY-5b-1：合成原生账本、完整备份与新目录迁移；不调用真实模型或执行业务代码。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger, loadKnowledgeLedger, parseKnowledgeLedger } from "./domain-store";
import { bindExperience, saveExperiences, loadExperiences, parseExperienceLedger } from "./experience-store";
import { reviewKnowledge, extractKnowledge } from "./domain";
import { reviewExperience, extractExperiences } from "./experience";
import { recordArtifactEvents, loadEvents } from "./events";
import { projectIdentity, initializeProjectIdentity } from "./identity";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { planMemoryUpgrade, runMemoryUpgrade, inspectMemoryUpgrade } from "./memory-upgrade";
import { memoryUpgradeRoot, readMemoryUpgrade, parseMemoryUpgradePlan } from "./memory-upgrade-store";
import { candidateImportHash } from "./candidate-import-record";
import { assertWritableStorage, inspectStorageCompatibility, COMPATIBILITY_FILE, RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import { planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import { applyMemoryMaintenance } from "./memory-apply";
import { inspectProjectStorage } from "./storage-inspect";
import { migrateMemory } from "./memory-migration";
import { hash } from "./paths";
import { projectMain } from "./cli";
import type { MemoryCandidateImport, ProjectConfig, ProjectIndex } from "./types";
import type { MemoryUpgradeHooks } from "./memory-upgrade-types";
import { DatabaseSync } from "node:sqlite";
import { planProjectMigration, runProjectMigration } from "./project-migration";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { memoryV3Candidate } from "./memory-upgrade-store";
import { acquireServiceTransition } from "./service-lifecycle";
import { withProjectLock } from "./paths";

interface Fixture { base: string; cfg: ProjectConfig; config: string; backup: string; index: ProjectIndex }
const snapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(root, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "memory-v3-test-"));
    try {
        const root = path.join(base, "source"), output = path.join(base, "native"), config = path.join(base, "config.json");
        fs.mkdirSync(root); fs.writeFileSync(path.join(root, "payment.ts"), "export const minimum = 1;\n");
        fs.writeFileSync(config, JSON.stringify({ root, output, memoryGovernance: { maintenance: { enabled: true } } }));
        const cfg = loadProjectConfig(config), index = await buildProjectIndex(cfg), evidence = ["F:root/payment.ts"];
        saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "合成付款规则", statement: "最小值为1", evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "accepted", origin: "human", rationale: "合成材料", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" }] });
        const artifact = path.join(output, "audits", "fixture", "report.json"); fs.mkdirSync(path.dirname(artifact), { recursive: true }); fs.writeFileSync(artifact, '{"material":"synthetic"}');
        recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "payment minimum 合成审查", outcome: "not-validated", evidence }]);
        const draft = { title: "合成边界经验", problem: "最小值边界", conditions: ["合成项目"], solution: "核对最小值", contraindications: ["非真实验证"], repositories: ["root"], sourceEvents: [loadEvents(cfg)[0]!.id], evidence };
        saveExperiences(cfg, { version: 2, appliedOperations: [], revisions: [{ ...draft, ...bindExperience(draft, index, cfg), id: "b".repeat(24), revision: 1, project: projectIdentity(cfg), decision: "accepted", origin: "human", rationale: "合成材料", createdAt: "2026-11-07T00:00:00.000Z", lifecycle: "active" }] });
        const bp = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
        const backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(base, "backup") });
        await action({ base, cfg, config, backup: backup.directory, index });
    } finally {
        assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("memory-v3-test-")); fs.rmSync(base, { recursive: true, force: true });
    }
}
async function upgrade(f: Fixture, kind = "both", hooks: MemoryUpgradeHooks = {}) {
    const plan = await planMemoryUpgrade({ config: f.config, kind, backup: f.backup, output: path.join(f.base, "upgrade-plan") });
    const result = await runMemoryUpgrade({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "upgraded") }, hooks);
    return { ...result, cfg: { ...f.cfg, output: result.directory }, plan };
}
/** 构造测试专用回执；随机摘要不作为正式导入证明，仅测试原生纯parser和普通写入保留约束。 */
function receipt(kind: "knowledge" | "experience", revision: { id: string; revision: number }, projectId: string): MemoryCandidateImport {
    const data: Omit<MemoryCandidateImport, "recordHash"> = { version: 1, operationId: (kind === "knowledge" ? "c" : "d").repeat(32), projectId, kind,
        sourceTriggerId: "1".repeat(64), sourceAcceptedHash: "2".repeat(64), sourceResultHash: "3".repeat(64), draftBundleHash: "4".repeat(64), reviewHash: "5".repeat(64), planHash: "6".repeat(64), expectedLedgerHash: "7".repeat(64),
        outputRevisions: [`${kind === "knowledge" ? "K" : "X"}:${revision.id}:1`], outputRecordHashes: [hash(JSON.stringify(revision))] };
    return { ...data, recordHash: candidateImportHash(data) };
}
test("v3严格外壳与回执：旧版本未知字段、错项目、假accepted、缺引用、重写正文均拒绝", () => fixture(async f => {
    const row = { ...loadKnowledgeLedger(f.cfg).revisions[0]!, decision: "candidate" as const, origin: "model" as const };
    const rec = receipt("knowledge", row, projectIdentity(f.cfg)), ledger = { version: 3 as const, revisions: [row], appliedOperations: [], candidateImports: [rec] };
    assert.strictEqual(parseKnowledgeLedger(ledger, projectIdentity(f.cfg)), ledger);
    for (const version of [1, 2]) assert.throws(() => parseKnowledgeLedger({ ...ledger, version }));
    assert.throws(() => parseKnowledgeLedger({ version: 3, revisions: [], appliedOperations: [] }));
    assert.throws(() => parseKnowledgeLedger(ledger, "another-project"));
    for (const change of [{ decision: "accepted" }, { statement: "rewritten" }, { anchors: [] }, { lifecycle: "archived" }, { operationId: "e".repeat(32) }]) assert.throws(() => parseKnowledgeLedger({ ...ledger, revisions: [{ ...row, ...change }] }));
    for (const change of [{ outputRevisions: [] }, { outputRevisions: ["K:" + row.id + ":2"] }, { recordHash: "0".repeat(64) }, { extra: true }]) assert.throws(() => parseKnowledgeLedger({ ...ledger, candidateImports: [{ ...rec, ...change }] }));
    assert.throws(() => parseKnowledgeLedger({ ...ledger, candidateImports: [rec, rec] }));
    assert.throws(() => parseExperienceLedger(ledger, projectIdentity(f.cfg)));
}));
test("v3双账本副本升级保留全部修订/回执，原输出/源码/完整备份字节不变", () => fixture(async f => {
    const original = snapshot(f.cfg.output), source = snapshot(f.cfg.root), backup = snapshot(f.backup), k = loadKnowledgeLedger(f.cfg), x = loadExperiences(f.cfg);
    const result = await upgrade(f);
    assert.equal(result.status, "complete"); assert.deepEqual(snapshot(f.cfg.output), original); assert.deepEqual(snapshot(f.cfg.root), source); assert.deepEqual(snapshot(f.backup), backup);
    assert.deepEqual(loadKnowledgeLedger(result.cfg), { ...k, version: 3, candidateImports: [] }); assert.deepEqual(loadExperiences(result.cfg), { ...x, version: 3, candidateImports: [] });
    const marker = inspectStorageCompatibility(result.directory); assert.equal(marker.writable, true); assert.equal(JSON.parse(fs.readFileSync(path.join(result.directory, COMPATIBILITY_FILE), "utf8")).schemaEpoch, 3);
    assert.equal(inspectMemoryUpgrade(result.directory).status, "complete"); assert.equal(fs.existsSync(path.join(result.directory, RESTORE_IN_PROGRESS_FILE)), false);
    const before = snapshot(result.directory); inspectMemoryUpgrade(result.directory); assert.deepEqual(snapshot(result.directory), before);
}));
test("v3单账本迁移不改变另一账本，不自动降级或重复升级", () => fixture(async f => {
    const x = fs.readFileSync(path.join(f.cfg.output, "knowledge/experiences.json")), result = await upgrade(f, "knowledge");
    assert.deepEqual(fs.readFileSync(path.join(result.directory, "knowledge/experiences.json")), x);
    assert.equal(loadExperiences(result.cfg).version, 2);
    await assert.rejects(() => migrateMemory(result.cfg, "knowledge"), /不能降级/);
    assert.throws(() => saveKnowledgeLedger(f.cfg, { ...loadKnowledgeLedger(f.cfg), version: 3, candidateImports: [] }), /显式副本/);
    assert.throws(() => saveKnowledgeLedger(result.cfg, { version: 2, revisions: loadKnowledgeLedger(result.cfg).revisions, appliedOperations: [] }), /副本|v3/);
}));
test("v3升级后K/X提取、人审、修订仍工作，非空导入回执及原candidate保持", () => fixture(async f => {
    const result = await upgrade(f), cfg = result.cfg, index = await buildProjectIndex(cfg), project = projectIdentity(cfg);
    const k = loadKnowledgeLedger(cfg), x = loadExperiences(cfg);
    k.revisions[0] = { ...k.revisions[0]!, decision: "candidate", origin: "model" }; x.revisions[0] = { ...x.revisions[0]!, decision: "candidate", origin: "model" };
    k.candidateImports = [receipt("knowledge", k.revisions[0]!, project)]; x.candidateImports = [receipt("experience", x.revisions[0]!, project)];
    // 合成导入状态只用于验证既有写入口；不把这段fixture包装为已实现的导入接口。
    fs.writeFileSync(path.join(cfg.output, "knowledge/domain.json"), JSON.stringify(k)); fs.writeFileSync(path.join(cfg.output, "knowledge/experiences.json"), JSON.stringify(x));
    const kr = await reviewKnowledge(index, cfg, { id: k.revisions[0]!.id, revision: 1, decision: "accept", note: "合成审核接口验收" });
    const xr = await reviewExperience(index, cfg, { id: x.revisions[0]!.id, revision: 1, decision: "accept", note: "合成审核接口验收" });
    assert.equal(kr.decision, "accepted"); assert.equal(xr.decision, "accepted");
    const evidence = ["F:root/payment.ts"];
    let calls = 0; await extractKnowledge(index, cfg, "payment minimum", async () => ++calls === 1 ? '{"readFiles":[]}' : JSON.stringify({ entries: [{ kind: "rule", title: "新合成规则", statement: "核对最小值", evidence, uncertainties: [] }] }));
    calls = 0; await extractExperiences(index, cfg, "root", "payment minimum", async () => ++calls === 1 ? '{"readFiles":[]}' : JSON.stringify({ entries: [{ title: "新合成经验", problem: "边界", conditions: ["合成"], solution: "核对最小值", contraindications: [], repositories: ["root"], sourceEvents: [loadEvents(cfg)[0]!.id], evidence }] }));
    const afterK = loadKnowledgeLedger(cfg), afterX = loadExperiences(cfg);
    assert.equal(afterK.version, 3); assert.equal(afterX.version, 3); assert.deepEqual(afterK.candidateImports, k.candidateImports); assert.deepEqual(afterX.candidateImports, x.candidateImports);
    assert.deepEqual(afterK.revisions[0], k.revisions[0]); assert.deepEqual(afterX.revisions[0], x.revisions[0]);
    assert.equal(afterK.revisions.at(-1)!.lifecycle, "active"); assert.equal(afterX.revisions.at(-1)!.lifecycle, "active");
    // 本测试刻意注入纯格式回执，无正式prepared来源；5b-2必须阻断其备份闭包，不把合成摘要当导入证明。
    const closure = inspectProjectStorage(cfg); assert.equal(closure.closure.complete, false);
    assert.ok(!closure.blockers.some(reason => reason.includes("experience-extractions")));
    assert.throws(() => saveKnowledgeLedger(cfg, { ...afterK, candidateImports: [] })); assert.throws(() => saveExperiences(cfg, { ...afterX, candidateImports: [] }));
    assert.equal(inspectMemoryUpgrade(cfg.output).operations[0]!.stages[0]!.current, "subsequently-changed-v3");
}));
test("v3原生C/D维护应用保留导入回执和原候选，维护后仍可完整备份恢复", () => fixture(async f => {
    const result = await upgrade(f), cfg = result.cfg, index = await buildProjectIndex(cfg);
    const p = (await planMemoryMaintenance(index, cfg, { kind: "knowledge", action: "archive", id: "a".repeat(24) })).proposals[0]!;
    const review = await reviewMemoryMaintenance(index, cfg, { id: p.proposal.id, revision: 1, planHash: p.latest.planHash, decision: "accept", note: "合成维护接口" });
    await applyMemoryMaintenance(index, cfg, { kind: "knowledge", id: p.proposal.id, revision: 1, planHash: p.latest.planHash, approvalHash: review.proposal.reviews[0]!.approvalHash, operationId: "e".repeat(32) });
    const ledger = loadKnowledgeLedger(cfg); assert.equal(ledger.version, 3); assert.deepEqual(ledger.candidateImports, []); assert.equal(ledger.appliedOperations!.length, 1);
    const config = path.join(f.base, "upgraded-config.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    const b = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "new-backup-plan") });
    const backup = await runProjectBackup({ plan: b.directory, expectedHash: b.planHash, output: path.join(f.base, "new-backup") });
    assert.equal(inspectProjectBackup(backup.directory).status, "complete");
    const restore = planProjectRestore({ backup: backup.directory, output: path.join(f.base, "restore-plan") });
    const restored = await runProjectRestore({ plan: restore.directory, expectedHash: restore.planHash, output: path.join(f.base, "restored") });
    assert.deepEqual(loadKnowledgeLedger({ ...cfg, output: restored.directory }), ledger);
    assert.equal(inspectMemoryUpgrade(restored.directory).status, "complete");
    const storage = inspectProjectStorage(cfg); assert.ok(storage.files.filter(file => file.path.startsWith("storage/memory-upgrades/")).every(file => file.protected));
}));
for (const phase of ["before-copy", "copied", "source-preserved", "candidate-verified", "installed", "before-publish", "verified"] as const) test(`v3副本${phase}中断保留阶段和隔离标记，原目录不变`, () => fixture(async f => {
    const before = snapshot(f.cfg.output), controller = new AbortController();
    await assert.rejects(() => upgrade(f, "both", { signal: controller.signal, point: stage => { if (stage === phase) controller.abort(); } }));
    const output = path.join(f.base, "upgraded"); assert.ok(fs.existsSync(path.join(output, RESTORE_IN_PROGRESS_FILE))); assert.throws(() => assertWritableStorage(output));
    const inspection = inspectMemoryUpgrade(output); assert.equal(inspection.status, "incomplete"); assert.equal(inspection.operations[0]!.failure, "interrupted");
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("v3过期备份、错摘要、已有输出、v1目标、未知命令参数均拒绝", () => fixture(async f => {
    const p = await planMemoryUpgrade({ config: f.config, kind: "both", backup: f.backup, output: path.join(f.base, "plan") });
    await assert.rejects(() => runMemoryUpgrade({ plan: p.directory, expectedHash: "0".repeat(64), output: path.join(f.base, "bad") }));
    await assert.rejects(() => runMemoryUpgrade({ plan: p.directory, expectedHash: p.planHash, output: f.cfg.output }));
    fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "explicit drift");
    await assert.rejects(() => runMemoryUpgrade({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "stale") }));
    await assert.rejects(() => planMemoryUpgrade({ config: f.config, kind: "knowledge", backup: f.backup, output: path.join(f.base, "stale-plan") }));
    assert.equal(fs.existsSync(path.join(f.base, "stale")), false);
    for (const args of [["memory-upgrade-run", "--plan", p.directory], ["memory-upgrade-inspect", "--output", f.cfg.output, "--config", f.config], ["memory-upgrade-plan", "--config", f.config, "--kind", "both", "--backup", f.backup, "--output", "x", "--output", "y"]]) await assert.rejects(() => projectMain(args));
    assert.throws(() => parseMemoryUpgradePlan({ ...JSON.parse(fs.readFileSync(path.join(p.directory, "plan.json"), "utf8")), extra: true }));
}));
test("v3历史摘要、原candidate、链接或额外阶段损坏时只读检查拒绝，不修复", () => fixture(async f => {
    const result = await upgrade(f), dir = path.join(result.directory, memoryUpgradeRoot(result.operationId));
    fs.writeFileSync(path.join(dir, "extra.json"), "{}"); const before = snapshot(result.directory);
    assert.throws(() => inspectMemoryUpgrade(result.directory)); assert.deepEqual(snapshot(result.directory), before);
    fs.unlinkSync(path.join(dir, "extra.json"));
    const candidate = path.join(dir, "candidate-knowledge.json"), bytes = fs.readFileSync(candidate);
    fs.writeFileSync(candidate, bytes.toString().replace('"version": 3', '"version": 2')); assert.throws(() => readMemoryUpgrade(result.directory, result.operationId)); fs.writeFileSync(candidate, bytes);
    const link = path.join(f.base, "linked.json"); fs.linkSync(candidate, link); assert.throws(() => inspectMemoryUpgrade(result.directory));
}));
test("v3已有非空C/D回执与多次修订升级原样保留，v1目标及容量边界明确拒绝", () => fixture(async f => {
    const k = loadKnowledgeLedger(f.cfg), first = k.revisions[0]!;
    k.revisions.push({ ...first, revision: 2, rationale: "合成后续修订" });
    k.appliedOperations = [{ operationId: "legacy-synthetic-operation", proposalRef: "synthetic-maintenance:1", planHash: "a".repeat(64), approvalHash: "b".repeat(64), outputRevisions: [`K:${first.id}:2`] }];
    const bytes = Buffer.from(JSON.stringify(k)), migrated = memoryV3Candidate(bytes, "knowledge", projectIdentity(f.cfg));
    const parsed = parseKnowledgeLedger(JSON.parse(migrated.target.toString()), projectIdentity(f.cfg));
    assert.deepEqual(parsed.revisions, k.revisions); assert.deepEqual(parsed.appliedOperations, k.appliedOperations); assert.deepEqual(parsed.candidateImports, []);
    assert.throws(() => memoryV3Candidate(Buffer.from('{"version":1,"revisions":[]}'), "knowledge", projectIdentity(f.cfg)), /requires-v2/);
    assert.throws(() => memoryV3Candidate(Buffer.alloc(8000001, 32), "knowledge", projectIdentity(f.cfg)), /source-size/);
}));
test("v3非空导入回执经过K/X维护应用仍保留，scope-only与操作ID冲突不能自授", () => fixture(async f => {
    const result = await upgrade(f), cfg = result.cfg, index = await buildProjectIndex(cfg);
    for (const kind of ["knowledge", "experience"] as const) {
        const ledger = kind === "knowledge" ? loadKnowledgeLedger(cfg) : loadExperiences(cfg);
        ledger.revisions[0] = { ...ledger.revisions[0]!, decision: "candidate", origin: "model" };
        const original = ledger.revisions[0]!, rec = receipt(kind, original, projectIdentity(cfg)); ledger.candidateImports = [rec];
        fs.writeFileSync(path.join(cfg.output, kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json"), JSON.stringify(ledger));
        const reviewer = kind === "knowledge" ? reviewKnowledge : reviewExperience;
        await reviewer(index, cfg, { id: original.id, revision: 1, decision: "accept", note: "合成独立审核" });
        const proposed = (await planMemoryMaintenance(index, cfg, { kind, action: "archive", id: original.id })).proposals[0]!;
        const reviewed = await reviewMemoryMaintenance(index, cfg, { id: proposed.proposal.id, revision: 1, planHash: proposed.latest.planHash, decision: "accept", note: "合成归档" });
        await applyMemoryMaintenance(index, cfg, { kind, id: proposed.proposal.id, revision: 1, planHash: proposed.latest.planHash, approvalHash: reviewed.proposal.reviews[0]!.approvalHash, operationId: (kind === "knowledge" ? "e" : "f").repeat(32) });
        const after = kind === "knowledge" ? loadKnowledgeLedger(cfg) : loadExperiences(cfg);
        assert.deepEqual(after.candidateImports, [rec]); assert.deepEqual(after.revisions[0], original); assert.equal(after.revisions.at(-1)!.lifecycle, "archived");
    }
    const ledger = loadKnowledgeLedger(cfg), rec = ledger.candidateImports![0]!;
    const conflict = { ...rec, operationId: ledger.appliedOperations![0]!.operationId }; conflict.recordHash = candidateImportHash(conflict);
    assert.throws(() => parseKnowledgeLedger({ ...ledger, candidateImports: [conflict] }));
}));
test("v3在最终verified之后资料变化也拒绝发布，失败副本guard保留", () => fixture(async f => {
    await assert.rejects(() => upgrade(f, "both", { point: phase => { if (phase === "verified") fs.writeFileSync(path.join(f.base, "upgraded", "unexpected.txt"), "synthetic drift"); } }), /final-copy/);
    assert.ok(fs.existsSync(path.join(f.base, "upgraded", RESTORE_IN_PROGRESS_FILE)));
    assert.equal(inspectMemoryUpgrade(path.join(f.base, "upgraded")).status, "incomplete");
}));
test("v3新副本拒绝epoch2能力读写；成功检查不依赖原目录在线", () => fixture(async f => {
    const result = await upgrade(f), code = fs.readFileSync(path.join(__dirname, "storage-compatibility.js"), "utf8");
    // 在隔离模块中限制旧能力矩阵，验证真实兼容门禁的判断；不是声称运行了另一安装包。
    const exports: Record<string, unknown> = {};
    const compatibility = code.replace("exports.STORAGE_EPOCH = 3", "exports.STORAGE_EPOCH = 2"); assert.notEqual(code, compatibility);
    runInNewContext(compatibility, { exports, require: createRequire(path.join(__dirname, "storage-compatibility.js")), Buffer, process });
    const legacy = (exports.inspectStorageCompatibility as (output: string) => { readable: boolean; writable: boolean })(result.directory);
    assert.equal(legacy.readable, false); assert.equal(legacy.writable, false);
    const moved = path.join(f.base, "original-offline"); fs.renameSync(f.cfg.output, moved);
    assert.equal(inspectMemoryUpgrade(result.directory).status, "complete");
}));
test("v3可与真实SQLite/WAL备份共存，后续SQLite-v2迁移不得降低epoch3", () => fixture(async f => {
    fs.mkdirSync(path.join(f.cfg.output, "rag"));
    const db = new DatabaseSync(path.join(f.cfg.output, "rag/vectors.sqlite"));
    try {
        db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1;");
        db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)").run("synthetic", "one", "input", "root/payment.ts", "file", 1, 1, 1, Buffer.from([0, 0, 128, 63]));
        const bp = planProjectBackup({ config: f.config, kind: "full-output", output: path.join(f.base, "wal-plan") });
        const backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "wal-backup") });
        const result = await upgrade({ ...f, backup: backup.directory });
        const config = path.join(f.base, "sqlite-config.json"); fs.writeFileSync(config, JSON.stringify({ ...result.cfg, storageMaintenance: { enabled: true, allowSqliteMaintenance: true } }));
        const nextBackupPlan = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "sqlite-backup-plan") });
        const nextBackup = await runProjectBackup({ plan: nextBackupPlan.directory, expectedHash: nextBackupPlan.planHash, output: path.join(f.base, "sqlite-backup") });
        const migration = await planProjectMigration({ config, target: "sqlite-v2", backup: nextBackup.directory, output: path.join(f.base, "sqlite-plan") });
        const next = await runProjectMigration({ plan: migration.directory, expectedHash: migration.planHash, output: path.join(f.base, "sqlite-v2") });
        const marker = JSON.parse(fs.readFileSync(path.join(next.directory, COMPATIBILITY_FILE), "utf8")); assert.equal(marker.schemaEpoch, 3); assert.equal(marker.minReaderEpoch, 3); assert.equal(marker.formats["knowledge-ledger"], 3);
        assert.equal(inspectMemoryUpgrade(next.directory).status, "complete");
    } finally { db.close(); }
}));
test("v3先K后X两次独立升级保留原历史与兼容矩阵，完整备份仍可校验", () => fixture(async f => {
    const first = await upgrade(f, "knowledge"), history = snapshot(path.join(first.directory, "storage/memory-upgrades"));
    const config = path.join(f.base, "first-config.json"); fs.writeFileSync(config, JSON.stringify(first.cfg));
    const bp = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "first-backup-plan") });
    const backup = await runProjectBackup({ plan: bp.directory, expectedHash: bp.planHash, output: path.join(f.base, "first-backup") });
    const plan = await planMemoryUpgrade({ config, kind: "experience", backup: backup.directory, output: path.join(f.base, "second-plan") });
    const second = await runMemoryUpgrade({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "second-output") });
    const report = inspectMemoryUpgrade(second.directory); assert.equal(report.status, "complete"); assert.equal(report.operations.length, 2);
    // 复制会改变mtime，只比较旧历史相对路径与原字节；原副本本身包含mtime也保持。
    assert.deepEqual(snapshot(path.join(first.directory, "storage/memory-upgrades")), history);
    const marker = JSON.parse(fs.readFileSync(path.join(second.directory, COMPATIBILITY_FILE), "utf8")); assert.equal(marker.formats["knowledge-ledger"], 3); assert.equal(marker.formats["experience-ledger"], 3);
    const bytes = fs.readFileSync(path.join(first.directory, memoryUpgradeRoot(first.operationId), "verified.json"));
    assert.deepEqual(fs.readFileSync(path.join(second.directory, memoryUpgradeRoot(first.operationId), "verified.json")), bytes);
    assert.equal(inspectProjectStorage({ ...first.cfg, output: second.directory }).closure.complete, true);
}));
test("v3活动锁/服务切换拒绝，目标junction和已有失败副本不被接管", () => fixture(async f => {
    const options = { config: f.config, kind: "both", backup: f.backup, output: path.join(f.base, "plan") };
    const release = acquireServiceTransition(f.cfg.output);
    try { await assert.rejects(() => planMemoryUpgrade(options)); } finally { release(); }
    await withProjectLock(f.cfg.output, async () => { await assert.rejects(() => planMemoryUpgrade(options)); });
    const plan = await planMemoryUpgrade(options), linked = path.join(f.base, "linked-output");
    fs.symlinkSync(f.cfg.output, linked, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(() => runMemoryUpgrade({ plan: plan.directory, expectedHash: plan.planHash, output: linked }));
    const failed = path.join(f.base, "failed");
    await assert.rejects(() => runMemoryUpgrade({ plan: plan.directory, expectedHash: plan.planHash, output: failed }, { point: stage => { if (stage === "copied") throw new Error("synthetic failure"); } }));
    const before = snapshot(failed); await assert.rejects(() => runMemoryUpgrade({ plan: plan.directory, expectedHash: plan.planHash, output: failed })); assert.deepEqual(snapshot(failed), before);
}));
test("v3迁移候选发布前原目录或候选字节变化均保留失败，不覆盖来源", () => fixture(async f => {
    await assert.rejects(() => upgrade(f, "both", { point: phase => { if (phase === "candidate-verified") fs.writeFileSync(path.join(f.cfg.output, "curated.md"), "explicit synthetic drift"); } }), /original-changed/);
    assert.equal(fs.readFileSync(path.join(f.cfg.output, "curated.md"), "utf8"), "explicit synthetic drift");
    assert.ok(fs.existsSync(path.join(f.base, "upgraded", RESTORE_IN_PROGRESS_FILE)));
}));
test("v3只有K账本且身份/兼容标记丢失时也不得重建随机身份", () => fixture(async f => {
    const result = await upgrade(f, "knowledge");
    // 在本次测试副本模拟事故，不动原项目；仅剩K时也必须保留身份缺失状态。
    for (const relative of ["knowledge/project-identity.json", "knowledge/experiences.json", "knowledge/engineering-events.json", COMPATIBILITY_FILE]) fs.unlinkSync(path.join(result.directory, relative));
    const before = snapshot(result.directory); assert.throws(() => initializeProjectIdentity(result.cfg), /v3必须保留已有项目身份/); assert.deepEqual(snapshot(result.directory), before);
}));
