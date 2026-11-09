/** MEMORY-5a 合成 Git 仓库验收；不会修改业务源码、调用外部服务或产生人工审核。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Git } from "../git";
import { withCancellation } from "../cancellation";
import { parseProjectConfig } from "./config";
import { parseEvolutionConfig } from "./evolution-config";
import { buildProjectIndex } from "./index";
import { bindEvidence, saveKnowledgeLedger } from "./domain-store";
import { inspectCommitTriggers, runCommitTriggers, resumeCommitTrigger } from "./commit-trigger";
import { loadTrigger, loadTriggerTarget, triggerList, triggerPath, TRIGGER_ROOT } from "./commit-trigger-store";
import { hash } from "./paths";
import { projectMain } from "./cli";
import { storageCategory } from "./storage-inventory";
import { inspectProjectStorage } from "./storage-inspect";
import { snapshotProjectBackup } from "./project-backup-snapshot";
import { BackupBudget } from "./project-backup-files";
import { ProjectQueryService } from "./query-service";
import { WEB_DEFAULTS } from "./web-config";
import type { ProjectConfig } from "./types";
import { previewTriggerGeneration, acceptTriggerGeneration } from "./trigger-generation";
import { inspectStorageCompatibility } from "./storage-compatibility";

const git = new Git(process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git", 30000);
const trigger = { targets: [{ repository: "root", targetRef: "refs/heads/main" }], maxCommits: 10, maxDiffChars: 12000, maxDraftBytes: 1000000, maxComparisonBytes: 8000000 };
async function fixture(action: (f: { base: string; cfg: ProjectConfig; change: (value?: string) => Promise<void>; indexOnly: () => Promise<void> }) => Promise<void>, options: Record<string, unknown> = {}) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "commit-trigger-test-")), root = path.join(base, "source");
    try {
        fs.mkdirSync(root);
        await git.raw(root, ["init", "-b", "main"]);
        await git.raw(root, ["config", "user.name", "Synthetic Test"]);
        await git.raw(root, ["config", "user.email", "synthetic@example.invalid"]);
        await git.raw(root, ["config", "core.autocrlf", "false"]);
        const change = async (value = "export const value=2;\n") => {
            fs.writeFileSync(path.join(root, "app.ts"), value);
            await git.raw(root, ["add", "--all"]);
            await git.raw(root, ["commit", "-m", "synthetic-only"]);
        };
        await change("export const value=1;\n");
        const cfg = parseProjectConfig({ root, output: path.join(base, "out"), gitExe: process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git", memoryEvolution: { enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, ...options } } });
        const indexOnly = async () => { await buildProjectIndex({ ...cfg, memoryEvolution: { ...cfg.memoryEvolution!, onIndexedCommit: false, commitTrigger: undefined } }); };
        await indexOnly();
        await action({ base, cfg, change, indexOnly });
    } finally {
        assert.equal(path.dirname(base), os.tmpdir());
        assert.ok(path.basename(base).startsWith("commit-trigger-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
const sourceBytes = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f))]; }).sort();
function only(cfg: ProjectConfig) { const ids = triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`); assert.equal(ids.length, 1); return loadTrigger(cfg.output, ids[0]!); }

test("5a 默认关闭；目标、预算、独立开关严格校验", async () => {
    assert.equal(parseEvolutionConfig({})!.onIndexedCommit, false);
    for (const raw of [ { onIndexedCommit: true }, { enabled: false, onIndexedCommit: true, commitTrigger: trigger }, { enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, maxCommits: 0 } }, { enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, maxDraftBytes: null } }, { enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, targets: [...trigger.targets, ...trigger.targets] } }, { enabled: true, allowGeneration: true }, { enabled: true, commitTrigger: trigger }, { enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, arbitrary: true } } ]) assert.throws(() => parseEvolutionConfig(raw));
    await fixture(async ({ cfg, base }) => {
        const before = sourceBytes(cfg.output);
        const result = await inspectCommitTriggers({ ...cfg, output: path.join(base, "absent") });
        assert.equal(result.status, "not-built");
        assert.equal(fs.existsSync(path.join(base, "absent")), false);
        assert.deepEqual(sourceBytes(cfg.output), before);
        assert.equal(fs.existsSync(path.join(cfg.output, TRIGGER_ROOT)), false);
    });
});
test("5a 初次仅建基线；本地差异和完整K引用草稿；原账本/源码不写入", () => fixture(async ({ cfg, change, indexOnly }) => {
    const first = await runCommitTriggers(cfg); assert.equal(first[0]!.status, "baseline-initialized");
    const index = JSON.parse(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"));
    const evidence = ["F:root/app.ts"];
    saveKnowledgeLedger(cfg, { version: 2, appliedOperations: [], revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "合成规则", statement: "值为1", evidence, anchors: bindEvidence(index, evidence), uncertainties: [], decision: "accepted", origin: "human", rationale: "仅测试材料", createdAt: new Date().toISOString(), lifecycle: "active" }] });
    const ledger = fs.readFileSync(path.join(cfg.output, "knowledge/domain.json"));
    await change(); await indexOnly(); const source = sourceBytes(cfg.root);
    const outcome = await runCommitTriggers(cfg); assert.equal(outcome[0]!.status, "complete", JSON.stringify(outcome));
    const item = only(cfg);
    assert.equal(item.status, "complete"); assert.equal((item.drafts as unknown[]).length, 1);
    assert.deepEqual(sourceBytes(cfg.root), source);
    assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/domain.json")), ledger);
    assert.equal((await inspectCommitTriggers(cfg, item.accepted.triggerId) as { freshness: string }).freshness, "current");
    assert.equal(storageCategory(`${TRIGGER_ROOT}/triggers/x/accepted.json`), "governance");
}));
test("5a index 生命周期自动接入；同HEAD重建不产生新trigger", () => fixture(async ({ cfg, change }) => {
    await buildProjectIndex(cfg, { commitTriggers: true }); await change(); await buildProjectIndex(cfg, { commitTriggers: true });
    const item = only(cfg), before = sourceBytes(path.join(cfg.output, TRIGGER_ROOT, "triggers"));
    await buildProjectIndex(cfg, { commitTriggers: true });
    assert.deepEqual(sourceBytes(path.join(cfg.output, TRIGGER_ROOT, "triggers")), before);
    assert.equal(only(cfg).accepted.triggerId, item.accepted.triggerId);
    assert.equal((await runCommitTriggers(cfg))[0]!.status, "duplicate");
}));
test("5a dirty与staged均阻断，索引发布成功但不建立触发基线", () => fixture(async ({ cfg }) => {
    fs.writeFileSync(path.join(cfg.root, "app.ts"), "dirty\n");
    await buildProjectIndex(cfg, { commitTriggers: true });
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-dirty-worktree");
    await git.raw(cfg.root, ["add", "app.ts"]);
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-dirty-worktree");
    assert.equal(loadTriggerTarget(cfg.output, "root", "refs/heads/main"), null);
}));
test("5a 分支不符、未索引HEAD、busy、浅历史拒绝", () => fixture(async ({ cfg, change, indexOnly }) => {
    await git.raw(cfg.root, ["checkout", "-b", "topic"]);
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-target-not-checked-out");
    await git.raw(cfg.root, ["checkout", "main"]);
    fs.writeFileSync(path.join(cfg.root, ".git", "MERGE_HEAD"), await git.headSha(cfg.root));
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-git-busy");
    fs.unlinkSync(path.join(cfg.root, ".git", "MERGE_HEAD"));
    await change();
    assert.equal((await runCommitTriggers(cfg))[0]!.status, "blocked");
    fs.writeFileSync(path.join(cfg.root, ".git", "shallow"), (await git.headSha(cfg.root)) + "\n");
    await indexOnly();
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-shallow-history");
}));
test("5a 受理后中断不重放；显式resume复核原输入并保存独立尝试", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly();
    await runCommitTriggers(cfg, { afterAccepted: () => { throw new Error("synthetic crash"); } });
    const item = only(cfg); assert.equal(item.status, "accepted");
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "pending-trigger-explicit-resume-required");
    assert.equal(only(cfg).attemptCount, 0);
    await assert.rejects(() => resumeCommitTrigger(cfg, item.accepted.triggerId, "0".repeat(64)));
    assert.equal((await resumeCommitTrigger(cfg, item.accepted.triggerId, item.acceptedHash)).status, "complete");
    assert.equal((await resumeCommitTrigger(cfg, item.accepted.triggerId, item.acceptedHash)).attemptCount, 1);
}));
test("5a 发布前失败保留analysis/drafts，水位不前移；显式恢复追加尝试", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); const before = loadTriggerTarget(cfg.output, "root", "refs/heads/main")!;
    await change(); await indexOnly();
    await runCommitTriggers(cfg, { beforePublish: () => { throw new Error("synthetic failure"); } });
    const failed = only(cfg); assert.equal(failed.status, "failed"); assert.ok(failed.analysis);
    assert.equal(loadTriggerTarget(cfg.output, "root", "refs/heads/main")!.cursor.commitSHA, before.cursor.commitSHA);
    const bytes = sourceBytes(path.join(cfg.output, triggerPath(failed.accepted.triggerId), "attempts", "0001"));
    const result = await resumeCommitTrigger(cfg, failed.accepted.triggerId, failed.acceptedHash);
    assert.equal(result.status, "complete"); assert.equal(result.attemptCount, 2);
    assert.deepEqual(sourceBytes(path.join(cfg.output, triggerPath(failed.accepted.triggerId), "attempts", "0001")), bytes);
}));
test("5a 取消保留中断，配置/账本/身份漂移不能恢复", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly();
    const controller = new AbortController();
    const outcome = await withCancellation(controller.signal, () => runCommitTriggers(cfg, { beforePublish: () => controller.abort() }));
    assert.equal(outcome[0]!.status, "interrupted");
    const item = only(cfg); assert.equal(item.status, "interrupted");
    const identity = path.join(cfg.output, "knowledge/project-identity.json"), original = fs.readFileSync(identity);
    const raw = JSON.parse(original.toString()); raw.id = "different-project"; fs.writeFileSync(identity, JSON.stringify(raw));
    await assert.rejects(() => resumeCommitTrigger(cfg, item.accepted.triggerId, item.acceptedHash));
    fs.writeFileSync(identity, original);
    const changed = { ...cfg, memoryEvolution: { ...cfg.memoryEvolution!, maxSuggestions: 1 } };
    await assert.rejects(() => resumeCommitTrigger(changed, item.accepted.triggerId, item.acceptedHash));
    assert.equal(only(cfg).attemptCount, 1);
}));
test("5a 删除、重命名、二进制、排除路径与diff截断覆盖如实记录", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg);
    fs.renameSync(path.join(cfg.root, "app.ts"), path.join(cfg.root, "renamed.ts"));
    fs.writeFileSync(path.join(cfg.root, "binary.bin"), Buffer.from([0, 1, 2]));
    fs.writeFileSync(path.join(cfg.root, ".env"), "SYNTHETIC_SECRET=never-in-diff\n");
    await change("export const text='中文😀'.repeat(100);\n");
    await indexOnly(); const outcome = await runCommitTriggers(cfg); assert.equal(outcome[0]!.status, "complete", JSON.stringify(outcome));
    const analysis = only(cfg).analysis as { diff: string; coverage: { binary: string[]; excluded: number; diffTruncated: boolean } };
    assert.ok(analysis.coverage.binary.includes("binary.bin")); assert.ok(analysis.coverage.excluded > 0); assert.equal(analysis.coverage.diffTruncated, true);
    assert.ok(!JSON.stringify(analysis).includes("SYNTHETIC_SECRET")); assert.ok(analysis.diff.length <= 20);
}, { maxDiffChars: 20 }));
test("5a 历史重写阻断，提交预算失败不推进水位", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await change("export const value=3;\n"); await indexOnly();
    const outcome = await runCommitTriggers(cfg); assert.equal(outcome[0]!.status, "failed");
    assert.equal(only(cfg).status, "failed");
    await git.raw(cfg.root, ["checkout", "--orphan", "replacement"]);
    await git.raw(cfg.root, ["commit", "-m", "synthetic rewritten root"]);
    await git.raw(cfg.root, ["branch", "-M", "main"]);
    await indexOnly();
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-rewritten-history");
}, { maxCommits: 1 }));
test("5a 只读检查不写入；损坏/额外文件拒绝，CLI参数反例", () => fixture(async ({ cfg, change, indexOnly, base }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const item = only(cfg), before = sourceBytes(cfg.output);
    await inspectCommitTriggers(cfg); await inspectCommitTriggers(cfg, item.accepted.triggerId);
    assert.deepEqual(sourceBytes(cfg.output), before);
    fs.writeFileSync(path.join(cfg.output, triggerPath(item.accepted.triggerId), "unknown.json"), "{}");
    await assert.rejects(() => inspectCommitTriggers(cfg, item.accepted.triggerId));
    const config = path.join(base, "config.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    for (const args of [["evolution-trigger-resume", "--config", config], ["evolution-trigger-run", "--config", config, "--id", item.accepted.triggerId], ["evolution-trigger-inspect", "--config", config, "--config", config], ["evolution-trigger-inspect", "--config", config, "extra"]]) await assert.rejects(() => projectMain(args));
}));
test("5a 非显式index调用不触发；同目标连续成功链推进；原历史保持", () => fixture(async ({ cfg, change, indexOnly }) => {
    await buildProjectIndex(cfg);
    assert.equal(fs.existsSync(path.join(cfg.output, TRIGGER_ROOT)), false);
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const first = only(cfg), before = sourceBytes(path.join(cfg.output, triggerPath(first.accepted.triggerId)));
    await change("export const value=3;\n"); await indexOnly(); await runCommitTriggers(cfg);
    const state = loadTriggerTarget(cfg.output, "root", "refs/heads/main")!;
    assert.equal(state.completed, 2); assert.equal(state.cursor.commitSHA, await git.headSha(cfg.root));
    assert.deepEqual(sourceBytes(path.join(cfg.output, triggerPath(first.accepted.triggerId))), before);
}));
test("5a 多仓库只推进发生提交的目标，未声明仓库不生成触发", () => fixture(async ({ cfg, base }) => {
    const parent = path.join(base, "multi"); fs.mkdirSync(parent);
    for (const name of ["a", "b", "unlisted"]) await git.raw(base, ["clone", "--no-hardlinks", "--", cfg.root, path.join(parent, name)]);
    const multi = parseProjectConfig({ ...cfg, root: parent, output: path.join(base, "multi-out"), memoryEvolution: { ...cfg.memoryEvolution, commitTrigger: { ...trigger, targets: [{ repository: "a", targetRef: "refs/heads/main" }, { repository: "b", targetRef: "refs/heads/main" }] } } });
    await buildProjectIndex(multi, { commitTriggers: true });
    const repo = path.join(parent, "a"); fs.writeFileSync(path.join(repo, "app.ts"), "export const value=99;\n");
    await git.raw(repo, ["add", "app.ts"]); await git.raw(repo, ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "commit", "-m", "synthetic multi"]);
    await buildProjectIndex(multi, { commitTriggers: true });
    const item = only(multi); assert.equal(item.accepted.repository, "a");
    assert.equal(loadTriggerTarget(multi.output, "b", "refs/heads/main")!.completed, 0);
    assert.equal(loadTriggerTarget(multi.output, "unlisted", "refs/heads/main"), null);
}));
test("5a 储存保护与authority备份保留完整触发链及失败记录", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly();
    await runCommitTriggers(cfg, { beforePublish: () => { throw new Error("synthetic failure for backup"); } });
    const stored = inspectProjectStorage(cfg);
    const files = stored.files.filter(file => file.kind === "file" && file.path.startsWith(TRIGGER_ROOT + "/"));
    assert.ok(files.length >= 5); assert.ok(files.every(file => file.protected));
    const backup = snapshotProjectBackup(cfg, "authority", new BackupBudget());
    for (const file of files) assert.ok(backup.selected.includes(file.path), file.path);
    assert.equal(only(cfg).status, "failed");
}));
test("5a Web查询分页只读；变更覆盖和草稿不能混入其他快照", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const item = only(cfg), query = new ProjectQueryService({ ...cfg, web: { ...WEB_DEFAULTS, enabled: true, maxReadBytes: 64000000 } }), before = sourceBytes(cfg.output);
    const list = await query.query("commit-triggers", { limit: "1" }); assert.equal(list.coverage.total, 1);
    const detail = await query.query("commit-triggers", { id: item.accepted.triggerId, section: "coverage" });
    assert.equal((detail.data as Record<string, unknown>).status, "complete"); assert.equal((detail.data as Record<string, unknown>).freshness, "current");
    assert.deepEqual(sourceBytes(cfg.output), before);
    await assert.rejects(() => query.query("commit-triggers", { section: "drafts" }));
    await assert.rejects(() => query.query("commit-triggers", { id: "../escape" }));
    await assert.rejects(() => query.query("commit-triggers", { id: item.accepted.triggerId }, { beforeVerify: () => fs.writeFileSync(path.join(cfg.root, "app.ts"), "changed during query\n") }));
}));
test("5a 受理后账本或目标ref变动拒绝发布且不推进水位", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly();
    const outcome = await runCommitTriggers(cfg, { beforePublish: async () => { await git.raw(cfg.root, ["update-ref", "refs/heads/main", "HEAD~1"]); } });
    assert.equal(outcome[0]!.status, "failed"); assert.equal(only(cfg).status, "failed");
    assert.equal(loadTriggerTarget(cfg.output, "root", "refs/heads/main")!.completed, 0);
}));
test("5a symlink/junction与硬链接不能绕过触发文件校验", () => fixture(async ({ cfg, change, indexOnly, base }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const item = only(cfg), file = path.join(cfg.output, triggerPath(item.accepted.triggerId), "accepted.json"), linked = path.join(base, "hardlink.json");
    fs.linkSync(file, linked); assert.throws(() => only(cfg), /hardlink/); fs.unlinkSync(linked);
    const directory = path.join(cfg.output, triggerPath(item.accepted.triggerId), "attempts");
    const original = path.join(base, "preserved-attempts");
    fs.renameSync(directory, original); fs.symlinkSync(original, directory, process.platform === "win32" ? "junction" : "dir");
    assert.throws(() => only(cfg));
}));
test("5a 真实重命名/删除保留旧路径，空净差异仍明确列出提交", () => fixture(async ({ cfg, indexOnly }) => {
    await runCommitTriggers(cfg);
    fs.renameSync(path.join(cfg.root, "app.ts"), path.join(cfg.root, "中文 文件.ts"));
    await git.raw(cfg.root, ["add", "--all"]); await git.raw(cfg.root, ["commit", "-m", "synthetic rename"]);
    await indexOnly(); assert.equal((await runCommitTriggers(cfg))[0]!.status, "complete");
    const analysis = only(cfg).analysis as { changes: { status: string; previousPath?: string; path: string }[] };
    assert.deepEqual(analysis.changes, [{ status: "R100", previousPath: "app.ts", path: "中文 文件.ts" }]);
    fs.unlinkSync(path.join(cfg.root, "中文 文件.ts")); await git.raw(cfg.root, ["add", "--all"]); await git.raw(cfg.root, ["commit", "-m", "synthetic delete"]);
    await indexOnly(); assert.equal((await runCommitTriggers(cfg))[0]!.status, "complete");
    await git.raw(cfg.root, ["commit", "--allow-empty", "-m", "synthetic empty"]);
    await indexOnly(); assert.equal((await runCommitTriggers(cfg))[0]!.status, "complete");
    const state = loadTriggerTarget(cfg.output, "root", "refs/heads/main")!;
    assert.equal(state.completed, 3);
    const id = triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`).find(id => loadTrigger(cfg.output, id).accepted.commitSHA === state.cursor.commitSHA)!;
    const empty = loadTrigger(cfg.output, id).analysis as { commits: string[]; changes: unknown[]; diff: string };
    assert.equal(empty.commits.length, 1); assert.deepEqual(empty.changes, []); assert.equal(empty.diff, "");
}));
test("5a Git替换历史、无效完整ref和原生账本变化不能绕过核验", () => fixture(async ({ cfg, change, indexOnly }) => {
    assert.throws(() => parseEvolutionConfig({ enabled: true, onIndexedCommit: true, commitTrigger: { ...trigger, targets: [{ repository: "root", targetRef: "refs/heads/main..other" }] } }));
    await runCommitTriggers(cfg); const first = await git.headSha(cfg.root);
    await change(); await indexOnly();
    await git.raw(cfg.root, ["update-ref", `refs/replace/${first}`, await git.headSha(cfg.root)]);
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "trigger-replaced-history");
    await git.raw(cfg.root, ["update-ref", "-d", `refs/replace/${first}`]);
    await runCommitTriggers(cfg, { afterAccepted: () => { throw new Error("synthetic crash"); } });
    const item = only(cfg);
    saveKnowledgeLedger(cfg, { version: 1, revisions: [] });
    await assert.rejects(() => resumeCommitTrigger(cfg, item.accepted.triggerId, item.acceptedHash));
    assert.equal(only(cfg).attemptCount, 0);
}));
test("5a submodule变更只记覆盖，不读取或执行子项目正文", () => fixture(async ({ cfg, base, indexOnly }) => {
    const source = path.join(base, "sub-source"); fs.mkdirSync(source);
    await git.raw(source, ["init", "-b", "main"]);
    await git.raw(source, ["config", "user.name", "Synthetic"]); await git.raw(source, ["config", "user.email", "synthetic@example.invalid"]);
    fs.writeFileSync(path.join(source, "sub.ts"), "synthetic-sub-one\n"); await git.raw(source, ["add", "."]); await git.raw(source, ["commit", "-m", "sub-one"]);
    await git.raw(cfg.root, ["-c", "protocol.file.allow=always", "submodule", "add", "--", source, "sub"]);
    await git.raw(cfg.root, ["commit", "-m", "synthetic submodule baseline"]); await indexOnly(); await runCommitTriggers(cfg);
    const sub = path.join(cfg.root, "sub"); fs.writeFileSync(path.join(sub, "sub.ts"), "DO_NOT_READ_SUBMODULE_BODY\n");
    await git.raw(sub, ["add", "."]); await git.raw(sub, ["-c", "user.name=Synthetic", "-c", "user.email=synthetic@example.invalid", "commit", "-m", "sub-two"]);
    await git.raw(cfg.root, ["add", "sub"]); await git.raw(cfg.root, ["commit", "-m", "synthetic submodule change"]);
    await indexOnly(); const result = await runCommitTriggers(cfg); assert.equal(result[0]!.status, "complete", JSON.stringify(result));
    const analysis = only(cfg).analysis as { coverage: { submodules: string[] } };
    assert.deepEqual(analysis.coverage.submodules, ["sub"]); assert.ok(!JSON.stringify(analysis).includes("DO_NOT_READ_SUBMODULE_BODY"));
}));
test("5a running阶段中断可显式恢复；解析成功结果不接受额外自授字段", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const item = only(cfg), dir = path.join(cfg.output, triggerPath(item.accepted.triggerId), "attempts", "0001");
    // 合成崩溃现场：保留running，把尚未发布的阶段移到夹具外部；不修改实际用户数据。
    const preserved = path.join(cfg.output, "synthetic-preserved"); fs.mkdirSync(preserved);
    for (const name of ["analysis.json", "drafts.json", "result.json"]) fs.renameSync(path.join(dir, name), path.join(preserved, name));
    assert.equal(only(cfg).status, "interrupted");
    assert.equal((await runCommitTriggers(cfg))[0]!.reason, "pending-trigger-explicit-resume-required");
    const recovered = await resumeCommitTrigger(cfg, item.accepted.triggerId, item.acceptedHash); assert.equal(recovered.attemptCount, 2);
    const resultFile = path.join(cfg.output, triggerPath(item.accepted.triggerId), "attempts", "0002", "result.json");
    const raw = JSON.parse(fs.readFileSync(resultFile, "utf8")); raw.data.testPassed = true; fs.writeFileSync(resultFile, JSON.stringify(raw));
    assert.throws(() => only(cfg));
}));
test("5b2 新世代保留旧pending与遗漏，之后的新提交从新基线继续", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly();
    await runCommitTriggers(cfg, { afterAccepted: () => { throw new Error("synthetic crash"); } });
    const pending = only(cfg), before = sourceBytes(path.join(cfg.output, triggerPath(pending.accepted.triggerId)));
    const preview = await previewTriggerGeneration(cfg, "root", "refs/heads/main");
    assert.equal(preview.pending!.triggerId, pending.accepted.triggerId); assert.equal(preview.gap.state, "unanalysed");
    const input = { repository: "root", targetRef: "refs/heads/main", expectedHash: preview.expectedHash, operationId: "1".repeat(32), reason: "合成显式新基线，保留旧pending与覆盖缺口" };
    const accepted = await acceptTriggerGeneration(cfg, input);
    assert.equal((await acceptTriggerGeneration(cfg, input)).generationId, accepted.generationId);
    await assert.rejects(() => acceptTriggerGeneration(cfg, { ...input, reason: "changed reason" }));
    assert.deepEqual(sourceBytes(path.join(cfg.output, triggerPath(pending.accepted.triggerId))), before);
    const state = loadTriggerTarget(cfg.output, "root", "refs/heads/main")!; assert.equal(state.pending, null); assert.equal(state.history[0]!.pending!.status, "accepted");
    await assert.rejects(() => resumeCommitTrigger(cfg, pending.accepted.triggerId, pending.acceptedHash));
    await change("export const value=3;\n"); await indexOnly();
    assert.equal((await runCommitTriggers(cfg))[0]!.status, "complete");
    assert.equal(loadTriggerTarget(cfg.output, "root", "refs/heads/main")!.completed, 1);
    assert.equal(inspectStorageCompatibility(cfg.output).writable, true); assert.equal(inspectProjectStorage(cfg).closure.complete, true);
}));
test("5b2 策略变化需精确preview；旧结果保留，查询preview不写入", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg);
    const changed = { ...cfg, memoryEvolution: { ...cfg.memoryEvolution!, maxSuggestions: 99 } }, before = sourceBytes(cfg.output);
    const preview = await previewTriggerGeneration(changed, "root", "refs/heads/main"); assert.deepEqual(sourceBytes(cfg.output), before);
    await assert.rejects(() => acceptTriggerGeneration(changed, { repository: "root", targetRef: "refs/heads/main", expectedHash: "0".repeat(64), operationId: "2".repeat(32), reason: "合成" }));
    await acceptTriggerGeneration(changed, { repository: "root", targetRef: "refs/heads/main", expectedHash: preview.expectedHash, operationId: "2".repeat(32), reason: "合成策略变更" });
    assert.equal((await runCommitTriggers(changed))[0]!.status, "duplicate");
    const state = loadTriggerTarget(cfg.output, "root", "refs/heads/main")!; assert.equal(state.history[0]!.completed, 1); assert.equal(state.completed, 0);
}));
test("5b2 重写历史新基线标unproven，旧链文件改变不能被新世代掩盖", () => fixture(async ({ cfg, change, indexOnly }) => {
    await runCommitTriggers(cfg); await change(); await indexOnly(); await runCommitTriggers(cfg); const old = only(cfg);
    await git.raw(cfg.root, ["checkout", "--orphan", "replacement"]); await git.raw(cfg.root, ["commit", "-m", "synthetic rewritten"]); await git.raw(cfg.root, ["branch", "-M", "main"]); await indexOnly();
    const preview = await previewTriggerGeneration(cfg, "root", "refs/heads/main"); assert.equal(preview.gap.state, "unproven");
    await acceptTriggerGeneration(cfg, { repository: "root", targetRef: "refs/heads/main", expectedHash: preview.expectedHash, operationId: "3".repeat(32), reason: "合成重写历史，未覆盖保持未知" });
    const file = path.join(cfg.output, triggerPath(old.accepted.triggerId), "accepted.json"), value = JSON.parse(fs.readFileSync(file, "utf8")); value.createdAt = new Date().toISOString(); fs.writeFileSync(file, JSON.stringify(value));
    assert.throws(() => loadTriggerTarget(cfg.output, "root", "refs/heads/main"));
}));
