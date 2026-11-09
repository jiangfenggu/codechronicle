/**
 * 显式接受新触发基线。只读preview绑定旧链完整性和当前原生Git；accept保留历史并建立新世代。
 * Java对照：乐观锁expectedHash +不可变命令ID；接受基线不是审核知识、补全历史或重放任务。
 */
import * as fs from "node:fs";
import { atomicWrite, safeJoin, withProjectLock } from "./paths";
import { readCacheFile } from "./cache-storage";
import { projectIdentity } from "./identity";
import { readTriggerInput, triggerSettings } from "./commit-trigger-input";
import { loadTriggerTarget, readTriggerGenerations, triggerDigest } from "./commit-trigger-store";
import { writeEvolution } from "./evolution-store";
import { COMPATIBILITY_FILE, parseStorageCompatibilityMarker, STORAGE_EPOCH } from "./storage-compatibility";
import { GENERATION_ROOT, generationIdentity, generationPreviewHash, parseGenerationPreview } from "./trigger-generation-validation";
import type { TriggerGeneration, TriggerGenerationPreview } from "./trigger-generation-types";
import type { ProjectConfig } from "./types";
import { taskSignal } from "../cancellation";

/** 内部capture复用相同原生检查；新基线不要求旧提交可达，但必须把无法证明的间隙明确保留。 */
async function captureGeneration(cfg: ProjectConfig, repository: string, targetRef: string) {
    const { budget } = triggerSettings(cfg);
    if (!budget.targets.some(t => t.repository === repository && t.targetRef === targetRef)) throw new Error("trigger-generation-target-not-declared");
    const state = loadTriggerTarget(cfg.output, repository, targetRef);
    if (!state) throw new Error("trigger-generation-initial-baseline-required");
    const input = await readTriggerInput(cfg, { repository, targetRef });
    if (state.baseline.projectId !== input.baseline.projectId) throw new Error("trigger-generation-project-changed");
    let gap: TriggerGenerationPreview["gap"] = { state: "none", commits: [], truncated: false };
    if (state.cursor.commitSHA !== input.baseline.commitSHA) {
        gap = { state: "unproven", commits: [], truncated: false };
        if (state.baseline.repositoryHash === input.baseline.repositoryHash) {
            const exists = await input.native.git.triggerRead(input.native.repo.root, ["cat-file", "-e", `${state.cursor.commitSHA}^{commit}`], 4096, [0, 1, 128]);
            if (exists.code === 0) {
                const ancestor = await input.native.git.triggerRead(input.native.repo.root, ["merge-base", "--is-ancestor", state.cursor.commitSHA, input.baseline.commitSHA], 4096, [0, 1]);
                if (ancestor.code === 0) {
                    const text = (await input.native.git.triggerRead(input.native.repo.root, ["rev-list", "--topo-order", `--max-count=${budget.maxCommits + 1}`, `${state.cursor.commitSHA}..${input.baseline.commitSHA}`], Math.min(1000000, budget.maxComparisonBytes))).stdout;
                    const commits = text.trim().split(/\r?\n/).filter(Boolean);
                    gap = { state: "unanalysed", commits: commits.slice(0, budget.maxCommits), truncated: commits.length > budget.maxCommits };
                }
            }
        }
    }
    const body: Omit<TriggerGenerationPreview, "expectedHash"> = { version: 1, kind: "trigger-generation-preview", projectId: input.baseline.projectId, repository, targetRef,
        previousGenerationHash: state.generationHash, previousStateHash: state.stateHash, previousCommit: state.cursor.commitSHA,
        pending: state.pending ? { triggerId: state.pending.accepted.triggerId, status: state.pending.status } : null, baseline: input.baseline, gap };
    const preview = parseGenerationPreview({ ...body, expectedHash: generationPreviewHash(body) });
    return { preview, input };
}
export async function previewTriggerGeneration(cfg: ProjectConfig, repository: string, targetRef: string) {
    const result = await captureGeneration(cfg, repository, targetRef);
    await result.input.read.snapshot.verify();
    if ((await captureGeneration(cfg, repository, targetRef)).preview.expectedHash !== result.preview.expectedHash) throw new Error("trigger-generation-preview-changed");
    return result.preview;
}

/**
 * 兼容标记先声明新格式，再独占写世代。若二者之间失败，旧程序已被拒绝，新程序可用原输入重试。
 * expectedHash不包含本命令自己补写的兼容标记，但绑定源/配置/全部旧触发原字节。
 */
export async function acceptTriggerGeneration(cfg: ProjectConfig, input: { repository: string; targetRef: string; expectedHash: string; operationId: string; reason: string }) {
    if (!/^[a-f0-9]{32}$/.test(input.operationId) || !/^[a-f0-9]{64}$/.test(input.expectedHash) || !input.reason.trim() || input.reason.length > 4000) throw new Error("trigger-generation-command-invalid");
    return withProjectLock(cfg.output, async () => {
        const existing = readTriggerGenerations(cfg.output).find(g => g.record.operationId === input.operationId);
        if (existing) {
            const g = existing.record;
            if (g.preview.projectId !== projectIdentity(cfg) || g.preview.expectedHash !== input.expectedHash || g.preview.repository !== input.repository || g.preview.targetRef !== input.targetRef || g.reason !== input.reason) throw new Error("trigger-generation-operation-conflict");
            loadTriggerTarget(cfg.output, input.repository, input.targetRef);
            return { status: "accepted", generationId: g.generationId, generationHash: existing.hash, operationId: g.operationId, replayed: false, gap: g.preview.gap };
        }
        if (readTriggerGenerations(cfg.output).length >= 1000) throw new Error("trigger-generation-capacity");
        const captured = await captureGeneration(cfg, input.repository, input.targetRef);
        if (captured.preview.expectedHash !== input.expectedHash) throw new Error("trigger-generation-preview-stale");
        await captured.input.read.snapshot.verify(); taskSignal()?.throwIfAborted();
        let marker;
        try {
            const file = readCacheFile(cfg.output, COMPATIBILITY_FILE, 16000);
            if (fs.lstatSync(safeJoin(cfg.output, COMPATIBILITY_FILE)).nlink !== 1) throw new Error("trigger-generation-marker-hardlink");
            marker = parseStorageCompatibilityMarker(JSON.parse(file.bytes.toString("utf8")));
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        const nextMarker = parseStorageCompatibilityMarker({ version: 1, kind: "project-storage-compatibility", projectId: captured.preview.projectId,
            schemaEpoch: Math.max(marker?.schemaEpoch ?? 1, STORAGE_EPOCH), minReaderEpoch: Math.max(marker?.minReaderEpoch ?? 1, STORAGE_EPOCH), minWriterEpoch: Math.max(marker?.minWriterEpoch ?? 1, STORAGE_EPOCH),
            formats: { ...(marker?.formats ?? {}), "commit-trigger-generations": 1 } });
        if (triggerDigest(marker ?? null) !== triggerDigest(nextMarker)) atomicWrite(safeJoin(cfg.output, COMPATIBILITY_FILE), JSON.stringify(nextMarker, null, 2) + "\n");
        const current = await captureGeneration(cfg, input.repository, input.targetRef);
        if (current.preview.expectedHash !== input.expectedHash) throw new Error("trigger-generation-source-changed");
        await current.input.read.snapshot.verify(); taskSignal()?.throwIfAborted();
        const generation: TriggerGeneration = { version: 1, kind: "trigger-generation", generationId: generationIdentity(current.preview, input.operationId, input.reason), operationId: input.operationId, preview: current.preview, reason: input.reason, createdAt: new Date().toISOString() };
        fs.mkdirSync(safeJoin(cfg.output, GENERATION_ROOT), { recursive: true });
        const written = writeEvolution(cfg.output, `${GENERATION_ROOT}/${input.operationId}.json`, generation, 2000000);
        const loaded = loadTriggerTarget(cfg.output, input.repository, input.targetRef);
        if (loaded?.activeGenerationId !== generation.generationId || loaded.generationHash !== written.sha256) throw new Error("trigger-generation-publish-incomplete");
        return { status: "accepted", generationId: generation.generationId, generationHash: written.sha256, operationId: input.operationId, replayed: false, gap: current.preview.gap };
    });
}
