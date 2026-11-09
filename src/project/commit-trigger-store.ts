/**
 * 提交触发的只追加 Repository。水位由 baseline + 完成回执链推导，不能因“受理”提前前移。
 * 阶段独占创建、原字节相连；只读查询不修复半写文件、不接续执行。
 */
import { GENERATION_ROOT, parseTriggerGeneration } from "./trigger-generation-validation";
import * as fs from "node:fs";
import * as path from "node:path";
import { safeJoin, hash } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { writeEvolution } from "./evolution-store";
import { evolutionExact } from "./evolution-validation";
import { parseEvolutionInput } from "./evolution-validation";
import { parseEvolutionConfig } from "./evolution-config";
import { validateTriggerAnalysis, validateTriggerDrafts } from "./commit-trigger-validation";
import type { TriggerRecord, TriggerAccepted, TriggerBaseline } from "./commit-trigger-types";

/** 多份历史共享总预算，避免“每文件有界”却总共读取无界；Web 可委托外层计量。 */
export class TriggerReadBudget {
    private bytes = 0;
    private entries = 0;
    private readonly started = performance.now();
    constructor(private readonly account?: (bytes: number) => void) {}
    charge(bytes: number) {
        this.account?.(bytes);
        if ((this.bytes += bytes) > 64000000 || performance.now() - this.started > 30000) throw new Error("trigger-read-budget");
    }
    entry() { if (++this.entries > 12000) throw new Error("trigger-enumeration-budget"); this.charge(0); }
}
export const TRIGGER_ROOT = "evolution/commit-triggers";
export const triggerDigest = (value: unknown) => hash(JSON.stringify(value));
export const triggerSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
export const commitSha = (value: unknown): value is string => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const targetKey = (repository: string, targetRef: string) => triggerDigest([repository, targetRef]);
export function triggerPath(id: string): string {
    if (!triggerSha(id)) throw new Error("trigger-id-invalid");
    return `${TRIGGER_ROOT}/triggers/${id}`;
}
export function triggerId(value: TriggerBaseline & { generationId?: string }): string {
    if (value.generationId) return triggerDigest(["commit-trigger-v2", value.generationId, value.projectId, value.repository, value.targetRef, value.commitSHA, value.indexHash, value.policyHash]);
    return triggerDigest(["commit-trigger-v1", value.projectId, value.repository, value.targetRef, value.commitSHA, value.indexHash, value.policyHash]);
}

/** 固定目录有界读取，拒绝链接、硬链接、未知阶段和过量残留。 */
export function triggerList(root: string, relative: string, maximum = 1000, budget = new TriggerReadBudget()): string[] {
    assertCacheRoot(root);
    const names: string[] = [];
    let handle: fs.Dir;
    try { handle = fs.opendirSync(safeJoin(root, relative)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return names; throw error; }
    try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
            budget.entry();
            if (names.length >= maximum || entry.isSymbolicLink()) throw new Error("trigger-inventory-invalid-or-full");
            safeJoin(root, `${relative}/${entry.name}`);
            names.push(entry.name);
        }
    } finally { handle.closeSync(); }
    return names.sort();
}
export function readTriggerRecord(root: string, relative: string, maximum = 32000000, budget = new TriggerReadBudget()) {
    const stat = fs.lstatSync(safeJoin(root, relative));
    if (stat.nlink !== 1) throw new Error("trigger-hardlink");
    budget.charge(stat.size);
    const file = readCacheFile(root, relative, maximum);
    const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes));
    const row = evolutionExact(raw, "version,kind,previousHash,createdAt,data");
    if (row.version !== 1 || !["baseline", "accepted", "running", "analysis", "drafts", "result", "failure", "check"].includes(String(row.kind)) || row.previousHash !== null && !triggerSha(row.previousHash) || typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt))) throw new Error("trigger-record-invalid");
    return { record: row as unknown as TriggerRecord, hash: file.hash, bytes: file.bytes.length };
}
export function writeTriggerRecord(root: string, relative: string, kind: TriggerRecord["kind"], previousHash: string | null, data: unknown, max = 32000000) {
    fs.mkdirSync(path.dirname(safeJoin(root, relative)), { recursive: true });
    return writeEvolution(root, relative, { version: 1, kind, previousHash, createdAt: new Date().toISOString(), data }, max).sha256;
}
export function parseTriggerBaseline(raw: unknown): TriggerBaseline {
    const row = evolutionExact(raw, "projectId,repository,targetRef,repositoryHash,commitSHA,indexHash,policyHash");
    if (typeof row.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(row.projectId) || typeof row.repository !== "string" || !row.repository || typeof row.targetRef !== "string" || !row.targetRef.startsWith("refs/heads/") || !commitSha(row.commitSHA) || ![row.repositoryHash, row.indexHash, row.policyHash].every(triggerSha)) throw new Error("trigger-baseline-invalid");
    return row as unknown as TriggerBaseline;
}
export function parseTriggerAccepted(raw: unknown): TriggerAccepted {
    const row = evolutionExact(raw, "projectId,repository,targetRef,repositoryHash,commitSHA,indexHash,policyHash,triggerId,predecessorSHA,predecessorHash,input,budget" + (raw && typeof raw === "object" && Object.hasOwn(raw, "generationId") ? ",generationId" : ""));
    const { triggerId: id, predecessorSHA, predecessorHash, input, budget, generationId, ...baseline } = row;
    if (generationId !== undefined && !triggerSha(generationId)) throw new Error("trigger-generation-id-invalid");
    parseTriggerBaseline(baseline);
    if (id !== triggerId({ ...baseline as unknown as TriggerBaseline, ...(generationId ? { generationId: generationId as string } : {}) }) || !commitSha(predecessorSHA) || !triggerSha(predecessorHash)) throw new Error("trigger-accepted-invalid");
    const parsedInput = parseEvolutionInput(input);
    if (parsedInput.projectId !== row.projectId || parsedInput.options.scope !== row.repository || parsedInput.options.since !== undefined) throw new Error("trigger-input-scope-invalid");
    const config = parseEvolutionConfig({ enabled: true, onIndexedCommit: true, commitTrigger: budget })!.commitTrigger!;
    if (triggerDigest(config) !== triggerDigest(budget) || !config.targets.some(target => target.repository === row.repository && target.targetRef === row.targetRef)) throw new Error("trigger-budget-invalid");
    return row as unknown as TriggerAccepted;
}

/** 检查一份已保存触发，按阶段摘要验证；残缺/失败永远不会被解释为完成。 */
export function loadTrigger(root: string, id: string, budget = new TriggerReadBudget()) {
    const dir = triggerPath(id), top = triggerList(root, dir, 3, budget);
    if (top.some(name => !["accepted.json", "attempts"].includes(name)) || !top.includes("accepted.json")) throw new Error("trigger-layout-invalid");
    const acceptedFile = readTriggerRecord(root, `${dir}/accepted.json`, 32000000, budget), accepted = parseTriggerAccepted(acceptedFile.record.data);
    if (accepted.triggerId !== id || acceptedFile.record.kind !== "accepted" || acceptedFile.record.previousHash !== accepted.predecessorHash) throw new Error("trigger-identity-invalid");
    const names = triggerList(root, `${dir}/attempts`, 20, budget);
    let completed = false, latest: { status: string; hash: string; analysis: unknown; drafts: unknown } | null = null;
    let total = acceptedFile.bytes;
    const integrity = [["accepted.json", acceptedFile.hash]];
    for (const [i, name] of names.entries()) {
        if (name !== String(i + 1).padStart(4, "0") || completed) throw new Error("trigger-attempt-order-invalid");
        const attempt = `${dir}/attempts/${name}`, entries = triggerList(root, attempt, 6, budget);
        if (entries.some(file => !["running.json", "analysis.json", "drafts.json", "result.json", "failure.json"].includes(file))) throw new Error("trigger-stage-invalid");
        let previous = acceptedFile.hash, analysis: unknown = null, drafts: unknown = null, status = "interrupted", gap = false;
        for (const file of ["running.json", "analysis.json", "drafts.json", "result.json"]) {
            if (!entries.includes(file)) { gap = true; continue; }
            if (gap) throw new Error("trigger-stage-gap");
            const value = readTriggerRecord(root, `${attempt}/${file}`, 32000000, budget);
            integrity.push([`${name}/${file}`, value.hash]);
            if ((total += value.bytes) > 64000000 || value.record.previousHash !== previous || value.record.kind !== file.replace(".json", "")) throw new Error("trigger-chain-invalid");
            if (file === "running.json") {
                const run = evolutionExact(value.record.data, "triggerId,attempt,executor");
                if (run.triggerId !== id || run.attempt !== i + 1 || run.executor !== "memory5a-local-analysis-v1") throw new Error("trigger-executor-invalid");
            }
            if (file === "analysis.json") analysis = validateTriggerAnalysis(value.record.data, accepted);
            if (file === "drafts.json") drafts = validateTriggerDrafts(value.record.data, accepted, analysis);
            if (file === "result.json") {
                const result = evolutionExact(value.record.data, "status,execution");
                if (result.status !== "complete" || result.execution !== "local-only-no-import-no-validation") throw new Error("trigger-result-invalid");
                status = "complete";
            }
            previous = value.hash;
        }
        if (entries.includes("failure.json")) {
            const failed = readTriggerRecord(root, `${attempt}/failure.json`, 16000, budget), data = evolutionExact(failed.record.data, "status,reason");
            integrity.push([`${name}/failure.json`, failed.hash]);
            if ((total += failed.bytes) > 64000000) throw new Error("trigger-read-budget");
            if (failed.record.kind !== "failure" || failed.record.previousHash !== previous || !["failed", "interrupted"].includes(String(data.status)) || data.reason !== "local-analysis-not-published" || status === "complete") throw new Error("trigger-failure-invalid");
            status = String(data.status); previous = failed.hash;
        }
        completed = status === "complete";
        latest = { status, hash: previous, analysis, drafts };
    }
    return { accepted, acceptedHash: acceptedFile.hash, integrityHash: triggerDigest(integrity), totalBytes: total, attemptCount: names.length, status: latest?.status ?? "accepted", resultHash: completed ? latest!.hash : null, analysis: latest?.analysis ?? null, drafts: latest?.drafts ?? null };
}

/** 基线后只沿完成链前移；同一前驱出现多条触发视为冲突，不选“最新时间”。 */
export function loadTriggerTarget(root: string, repository: string, targetRef: string, budget = new TriggerReadBudget()) {
    const key = targetKey(repository, targetRef), relative = `${TRIGGER_ROOT}/targets/${key}.json`;
    let baselineFile;
    try { baselineFile = readTriggerRecord(root, relative, 16000, budget); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
    const baseline = parseTriggerBaseline(baselineFile.record.data);
    if (baselineFile.record.kind !== "baseline" || baselineFile.record.previousHash !== null || baseline.repository !== repository || baseline.targetRef !== targetRef) throw new Error("trigger-target-invalid");
    const loaded = triggerList(root, `${TRIGGER_ROOT}/triggers`, 1000, budget).map(id => loadTrigger(root, id, budget)).filter(item => item.accepted.repository === repository && item.accepted.targetRef === targetRef);
    const generations = readTriggerGenerations(root, budget).filter(g => g.record.preview.repository === repository && g.record.preview.targetRef === targetRef);
    const history: { generationId: string | null; generationHash: string | null; stateHash: string; cursor: TriggerBaseline; pending: ReturnType<typeof loadTrigger> | null; completed: number }[] = [];
    let activeBaseline = baseline, initialHash = baselineFile.hash, activeGenerationId: string | null = null, generationHash: string | null = null;
    const visitedGenerations = new Set<string>();
    for (;;) {
        const subset = loaded.filter(item => (item.accepted.generationId ?? null) === activeGenerationId);
        const state = resolveTriggerChain(activeBaseline, initialHash, subset);
        const stateHash = triggerDigest([initialHash, subset.map(t => [t.accepted.triggerId, t.integrityHash]).sort((a, b) => a[0]! < b[0]! ? -1 : 1)]);
        const next = generations.filter(g => g.record.preview.previousGenerationHash === generationHash);
        if (next.length > 1) throw new Error("trigger-generation-fork");
        if (!next.length) {
            if (generations.length !== visitedGenerations.size || loaded.some(t => t.accepted.generationId && !visitedGenerations.has(t.accepted.generationId))) throw new Error("trigger-generation-orphan");
            return { baseline: activeBaseline, ...state, activeGenerationId, generationHash, stateHash, history };
        }
        const gen = next[0]!, preview = gen.record.preview;
        if (visitedGenerations.has(gen.record.generationId) || preview.projectId !== baseline.projectId || preview.previousStateHash !== stateHash || preview.previousCommit !== state.cursor.commitSHA || JSON.stringify(preview.pending) !== JSON.stringify(state.pending ? { triggerId: state.pending.accepted.triggerId, status: state.pending.status } : null)) throw new Error("trigger-generation-closed-chain-changed");
        history.push({ generationId: activeGenerationId, generationHash, stateHash, cursor: state.cursor, pending: state.pending, completed: state.completed });
        visitedGenerations.add(gen.record.generationId); activeBaseline = preview.baseline; initialHash = gen.hash; activeGenerationId = gen.record.generationId; generationHash = gen.hash;
    }
}
/** 读取新增世代，不访问配置/源码；旧链原字节仍由原生loadTrigger校验。 */
export function readTriggerGenerations(root: string, budget = new TriggerReadBudget()) {
    return triggerList(root, GENERATION_ROOT, 1000, budget).map(name => {
        if (!/^[a-f0-9]{32}\.json$/.test(name)) throw new Error("trigger-generation-layout");
        const relative = `${GENERATION_ROOT}/${name}`, stat = fs.lstatSync(safeJoin(root, relative));
        if (stat.nlink !== 1) throw new Error("trigger-generation-hardlink");
        budget.charge(stat.size); const file = readCacheFile(root, relative, 2000000), record = parseTriggerGeneration(JSON.parse(file.bytes.toString("utf8")));
        if (name !== `${record.operationId}.json`) throw new Error("trigger-generation-operation-mismatch");
        return { record, hash: file.hash };
    });
}
function resolveTriggerChain(baseline: TriggerBaseline, baselineHash: string, loaded: ReturnType<typeof loadTrigger>[]) {
    let cursor = baseline, cursorHash = baselineHash;
    const visited = new Set<string>();
    for (;;) {
        const next = loaded.filter(item => item.accepted.predecessorHash === cursorHash);
        if (next.length > 1) throw new Error("trigger-watermark-fork");
        if (!next.length) {
            if (loaded.length !== visited.size) throw new Error("trigger-watermark-orphan");
            return { cursor, cursorHash, pending: null, completed: visited.size };
        }
        const item = next[0]!;
        if (visited.has(item.accepted.triggerId) || item.accepted.predecessorSHA !== cursor.commitSHA || item.accepted.projectId !== baseline.projectId || item.accepted.repositoryHash !== baseline.repositoryHash) throw new Error("trigger-watermark-invalid");
        visited.add(item.accepted.triggerId);
        if (!item.resultHash) {
            if (loaded.length !== visited.size) throw new Error("trigger-pending-orphan");
            return { cursor, cursorHash, pending: item, completed: visited.size - 1 };
        }
        cursor = item.accepted; cursorHash = item.resultHash;
    }
}
