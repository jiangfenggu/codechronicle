/**
 * MEMORY-5a 应用服务：显式配置后在 index/sync 发布成功末尾运行本地净差异分析。
 * 同一目标链只容纳一个未完成触发；重启仅报告中断，显式 resume 才会继续纯本地计算。
 * Java 对照：服务编排事务边界，Repository 保存日志；Git/文件系统没有跨资源 ACID 事务，故发布前复核。
 */
import * as fs from "node:fs";
import { taskSignal } from "../cancellation";
import { safeJoin, withProjectLock } from "./paths";
import { analyzeCommitTrigger } from "./commit-trigger-analysis";
import { assertTriggerInput, readTriggerInput, triggerSettings } from "./commit-trigger-input";
import { loadTrigger, loadTriggerTarget, readTriggerRecord, targetKey, triggerDigest, triggerId, triggerList, triggerPath, TRIGGER_ROOT, writeTriggerRecord, TriggerReadBudget, parseTriggerBaseline } from "./commit-trigger-store";
import type { TriggerAccepted, TriggerHooks, TriggerRecord } from "./commit-trigger-types";
import type { ProjectConfig } from "./types";
import { projectIdentity } from "./identity";

type TriggerOutcome = { repository: string; targetRef: string; status: string; reason?: string; triggerId?: string; expectedHash?: string };
function checkCapacity(cfg: ProjectConfig) {
    if (triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`).length >= 1000) throw new Error("trigger-history-capacity");
}
/** 每个目标的检查回执按内容去重；日志容量满时拒绝，不能删除旧失败腾位置。 */
function saveCheck(cfg: ProjectConfig, outcome: TriggerOutcome) {
    const key = triggerDigest(outcome), relative = `${TRIGGER_ROOT}/checks/${key}.json`;
    if (fs.existsSync(safeJoin(cfg.output, relative))) {
        const old = readTriggerRecord(cfg.output, relative, 16000);
        if (old.record.kind !== "check" || triggerDigest(old.record.data) !== key) throw new Error("trigger-check-conflict");
        return;
    }
    if (triggerList(cfg.output, `${TRIGGER_ROOT}/checks`, 1000).length >= 1000) throw new Error("trigger-check-capacity");
    writeTriggerRecord(cfg.output, relative, "check", null, outcome, 16000);
}

async function execute(cfg: ProjectConfig, accepted: TriggerAccepted, hooks: TriggerHooks) {
    const loaded = loadTrigger(cfg.output, accepted.triggerId);
    if (loaded.status === "complete") return loaded;
    if (loaded.attemptCount >= 20) throw new Error("trigger-attempt-capacity");
    const attempt = loaded.attemptCount + 1, dir = `${triggerPath(accepted.triggerId)}/attempts/${String(attempt).padStart(4, "0")}`;
    let total = loaded.totalBytes, previous = loaded.acceptedHash;
    const stage = (kind: TriggerRecord["kind"], data: unknown, max: number) => {
        const bytes = Buffer.byteLength(JSON.stringify({ version: 1, kind, previousHash: previous, createdAt: new Date().toISOString(), data }, null, 2) + "\n");
        if (total + bytes + (kind === "failure" ? 0 : 16000) > 64000000) throw new Error("trigger-output-capacity");
        const result = writeTriggerRecord(cfg.output, `${dir}/${kind}.json`, kind, previous, data, max);
        total += bytes; previous = result;
    };
    stage("running", { triggerId: accepted.triggerId, attempt, executor: "memory5a-local-analysis-v1" }, 16000);
    try {
        taskSignal()?.throwIfAborted();
        const input = await readTriggerInput(cfg, accepted, accepted.predecessorSHA);
        assertTriggerInput(accepted, input);
        const { analysis, drafts } = await analyzeCommitTrigger(cfg, accepted, input);
        stage("analysis", analysis, 32000000);
        stage("drafts", drafts, accepted.budget.maxDraftBytes + 4096);
        await hooks.beforePublish?.();
        taskSignal()?.throwIfAborted();
        await input.read.snapshot.verify();
        const final = await readTriggerInput(cfg, accepted, accepted.predecessorSHA);
        assertTriggerInput(accepted, final);
        // 同步阶段检查后再落完成回执；没有另一个可提前推进的可变“成功指针”。
        taskSignal()?.throwIfAborted();
        stage("result", { status: "complete", execution: "local-only-no-import-no-validation" }, 16000);
    } catch (error) {
        stage("failure", { status: taskSignal()?.aborted ? "interrupted" : "failed", reason: "local-analysis-not-published" }, 16000);
        throw error;
    }
    // 完成回执已经发布；后续只读失败不得再追加矛盾的 failure。
    return loadTrigger(cfg.output, accepted.triggerId);
}

/**
 * 内部入口：调用者已经持有项目锁。关闭时直接返回，不创建目录或读取 Git。
 * index 已成功发布；触发失败分别记录并返回，绝不把 index 标成失败或回退索引。
 */
export async function processIndexedCommitsLocked(cfg: ProjectConfig, hooks: TriggerHooks = {}): Promise<TriggerOutcome[]> {
    if (!cfg.memoryEvolution?.onIndexedCommit) return [];
    const { budget } = triggerSettings(cfg), outcomes: TriggerOutcome[] = [];
    for (const target of budget.targets) {
        let outcome: TriggerOutcome = { ...target, status: "blocked", reason: "trigger-preflight-failed" };
        try {
            const state = loadTriggerTarget(cfg.output, target.repository, target.targetRef);
            const input = await readTriggerInput(cfg, target, state?.cursor.commitSHA);
            if (state && (state.baseline.projectId !== input.baseline.projectId || state.baseline.repositoryHash !== input.baseline.repositoryHash || state.cursor.policyHash !== input.baseline.policyHash)) throw new Error("trigger-policy-or-identity-changed");
            if (state?.pending) {
                outcome = { ...target, status: "blocked", reason: "pending-trigger-explicit-resume-required", triggerId: state.pending.accepted.triggerId, expectedHash: state.pending.acceptedHash };
            } else if (!state) {
                if (triggerList(cfg.output, `${TRIGGER_ROOT}/targets`).length >= 1000) throw new Error("trigger-target-capacity");
                await input.read.snapshot.verify();
                // 第一次开启只封存当前分支；不隐式回溯全历史。
                const current = await readTriggerInput(cfg, target);
                if (triggerDigest(current.baseline) !== triggerDigest(input.baseline)) throw new Error("trigger-baseline-changed");
                writeTriggerRecord(cfg.output, `${TRIGGER_ROOT}/targets/${targetKey(target.repository, target.targetRef)}.json`, "baseline", null, input.baseline, 16000);
                outcome = { ...target, status: "baseline-initialized" };
            } else if (state.cursor.commitSHA === input.baseline.commitSHA) {
                outcome = { ...target, status: "duplicate", reason: "no-new-commit" };
            } else {
                checkCapacity(cfg);
                const boundBaseline = { ...input.baseline, ...(state.activeGenerationId ? { generationId: state.activeGenerationId } : {}) };
                const accepted: TriggerAccepted = { ...boundBaseline, triggerId: triggerId(boundBaseline), predecessorSHA: state.cursor.commitSHA,
                    predecessorHash: state.cursorHash, input: input.read.input, budget };
                await input.read.snapshot.verify();
                const acceptedHash = writeTriggerRecord(cfg.output, `${triggerPath(accepted.triggerId)}/accepted.json`, "accepted", state.cursorHash, accepted);
                outcome = { ...target, status: "accepted", triggerId: accepted.triggerId, expectedHash: acceptedHash };
                await hooks.afterAccepted?.();
                const result = await execute(cfg, accepted, hooks);
                outcome = { ...outcome, status: result.status };
            }
        } catch (error) {
            const reason = error instanceof Error && /^trigger-[a-z-]+$/.test(error.message) ? error.message : "trigger-local-analysis-failed";
            outcome = { ...outcome, status: taskSignal()?.aborted ? "interrupted" : outcome.triggerId ? "failed" : "blocked", reason };
        }
        // 磁盘故障连检查回执都无法保存时，调用方能看到明确信息；不谎称已持久化。
        try { saveCheck(cfg, outcome); } catch { outcome = { ...outcome, status: "failed", reason: "trigger-check-not-persisted" }; }
        outcomes.push(outcome);
        if (taskSignal()?.aborted) break;
    }
    return outcomes;
}

/** CLI 显式处理已有当前索引，不建库、不联网。 */
export async function runCommitTriggers(cfg: ProjectConfig, hooks: TriggerHooks = {}) {
    triggerSettings(cfg);
    return withProjectLock(cfg.output, () => processIndexedCommitsLocked(cfg, hooks));
}
/** 显式恢复纯本地分析，沿用原 accepted；任何输入漂移拒绝，失败历史原样保留。 */
export async function resumeCommitTrigger(cfg: ProjectConfig, id: string, expectedHash: string, hooks: TriggerHooks = {}) {
    const { budget } = triggerSettings(cfg);
    return withProjectLock(cfg.output, async () => {
        const loaded = loadTrigger(cfg.output, id), accepted = loaded.accepted;
        if (accepted.projectId !== projectIdentity(cfg) || loaded.acceptedHash !== expectedHash || !budget.targets.some(target => target.repository === accepted.repository && target.targetRef === accepted.targetRef)) throw new Error("trigger-resume-binding-invalid");
        const state = loadTriggerTarget(cfg.output, accepted.repository, accepted.targetRef);
        if (loaded.status === "complete") return loaded;
        if (state?.pending?.accepted.triggerId !== id) throw new Error("trigger-resume-not-pending");
        assertTriggerInput(accepted, await readTriggerInput(cfg, accepted, accepted.predecessorSHA));
        return execute(cfg, accepted, hooks);
    });
}
/** 只读状态：历史完成与当前输入分开；关闭开关也可看历史，不创建锁或目录。 */
export async function inspectCommitTriggers(cfg: ProjectConfig, id?: string, accountRead?: (bytes: number) => void) {
    const budget = new TriggerReadBudget(accountRead);
    if (id) {
        const loaded = loadTrigger(cfg.output, id, budget);
        if (loaded.accepted.projectId !== projectIdentity(cfg)) throw new Error("trigger-project-mismatch");
        let freshness = "stale";
        try { const target = loadTriggerTarget(cfg.output, loaded.accepted.repository, loaded.accepted.targetRef); if ((target?.activeGenerationId ?? null) !== (loaded.accepted.generationId ?? null)) throw new Error("historical-generation"); assertTriggerInput(loaded.accepted, await readTriggerInput(cfg, loaded.accepted, loaded.accepted.predecessorSHA, accountRead)); freshness = "current"; } catch { /* 独立保留历史结果。 */ }
        return { freshness, ...loaded, execution: "read-only-no-replay" };
    }
    const checks = triggerList(cfg.output, `${TRIGGER_ROOT}/checks`, 1000, budget).map(name => {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("trigger-check-layout-invalid");
        const row = readTriggerRecord(cfg.output, `${TRIGGER_ROOT}/checks/${name}`, 16000, budget);
        if (row.record.kind !== "check" || `${triggerDigest(row.record.data)}.json` !== name) throw new Error("trigger-check-invalid");
        return row.record;
    });
    const triggers = triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`, 1000, budget).map(key => {
        const loaded = loadTrigger(cfg.output, key, budget);
        if (loaded.accepted.projectId !== projectIdentity(cfg)) throw new Error("trigger-project-mismatch");
        return { triggerId: key, status: loaded.status, repository: loaded.accepted.repository, targetRef: loaded.accepted.targetRef, commitSHA: loaded.accepted.commitSHA, expectedHash: loaded.acceptedHash, attempts: loaded.attemptCount };
    });
    const targets = triggerList(cfg.output, `${TRIGGER_ROOT}/targets`, 1000, budget).map(name => {
        if (!/^[a-f0-9]{64}\.json$/.test(name)) throw new Error("trigger-target-layout-invalid");
        const file = readTriggerRecord(cfg.output, `${TRIGGER_ROOT}/targets/${name}`, 16000, budget);
        const value = parseTriggerBaseline(file.record.data);
        if (value.projectId !== projectIdentity(cfg)) throw new Error("trigger-project-mismatch");
        if (name !== `${targetKey(value.repository, value.targetRef)}.json`) throw new Error("trigger-target-key-invalid");
        const state = loadTriggerTarget(cfg.output, value.repository, value.targetRef, budget);
        return { repository: value.repository, targetRef: value.targetRef, state };
    });
    return { status: targets.length || triggers.length || checks.length ? "observed" : "not-built", targets, triggers, checks, execution: "read-only-no-replay" };
}
