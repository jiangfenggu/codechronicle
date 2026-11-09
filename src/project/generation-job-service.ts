/**
 * 服务维护任务的授权和格式登记。只有首次明确受理会登记新格式；GET和重复请求不调用。
 * 生成事实与任务生命周期分开，网络开关关闭后仍能查询已经发生的结果。
 * register只在新受理调用，且持项目锁；队列/GET不能借格式缺失自动迁移其他材料。
 */
import { atomicWrite, safeJoin } from "./paths";
import { COMPATIBILITY_FILE, parseStorageCompatibilityMarker, assertWritableStorage } from "./storage-compatibility";
import { acquireLock } from "./lock";
import { generationJson } from "./generation-store";
import { candidateDigest } from "./candidate-validation";
import { generationModel } from "./generation-validation";
import { projectIdentity } from "./identity";
import { JobError } from "./job-store";
import type { GenerationJobInput } from "./generation-job-input";
import type { GenerationJobBinding } from "./generation-job-binding";
import type { GenerationHooks } from "./generation-types";
import type { ProjectConfig } from "./types";

export interface GenerationJobControl extends Pick<GenerationHooks, "accountRead" | "beforeWrite" | "beforeRequest"> { binding: GenerationJobBinding }

/** sessionCheck是内存委托，类似Java Runnable；不能序列化cookie/凭证进任务日志。 */
export function authorizeGenerationJob(cfg: ProjectConfig, input: GenerationJobInput, web: boolean, sessionCheck: () => void = () => {}): void {
    if (web) {
        sessionCheck();
        if (!cfg.web?.allowTasks) throw new JobError(403, "web-tasks-disabled");
        if (input.action === "generation-run" && !cfg.web.allowGeneration) throw new JobError(403, "web-generation-disabled");
    }
    if (!cfg.server?.allowedActions.includes(input.action)) throw new JobError(403, "job-action-disabled");
    if (!cfg.memoryEvolution?.enabled) throw new JobError(403, "generation-evolution-disabled");
    if (input.action === "generation-plan" || input.action === "generation-run") generationModel(cfg);
    if ("request" in input) {
        const selected = input.action === "generation-plan" ? input.request.selection : input.request;
        if (selected.projectId !== projectIdentity(cfg)) throw new JobError(409, "generation-job-project-mismatch");
    }
}

/** 在服务独占下登记必要格式，保存旧要求；不迁移任何账本或修改已有任务记录。 */
export function registerGenerationJobFormats(cfg: ProjectConfig, occupied: () => boolean = () => false): void {
    const previous = generationJson(cfg.output, COMPATIBILITY_FILE, undefined, 16000), marker = previous ? parseStorageCompatibilityMarker(previous.value) : null;
    const next = parseStorageCompatibilityMarker({ version: 1, kind: "project-storage-compatibility", projectId: projectIdentity(cfg), schemaEpoch: Math.max(3, marker?.schemaEpoch ?? 1), minReaderEpoch: Math.max(3, marker?.minReaderEpoch ?? 1), minWriterEpoch: Math.max(3, marker?.minWriterEpoch ?? 1),
        formats: { ...(marker?.formats ?? {}), "service-submission": 2, "service-job-submission": 2, "service-job-native": 1 } });
    if (candidateDigest(marker) === candidateDigest(next)) return;
    // 首次登记改变原生兼容材料；不能在另一个任务正在取证时悄悄改其输入。
    // 后续已登记时不取锁，任务仍可进入队列；跨进程竞争由项目锁兜底。
    if (occupied()) throw new JobError(429, "generation-job-format-registration-busy");
    const release = acquireLock(safeJoin(cfg.output, ".project.lock"));
    try {
        assertWritableStorage(cfg.output, cfg.projectId);
        const current = generationJson(cfg.output, COMPATIBILITY_FILE, undefined, 16000);
        if ((current?.hash ?? null) !== (previous?.hash ?? null)) throw new JobError(409, "generation-job-format-changed");
        atomicWrite(safeJoin(cfg.output, COMPATIBILITY_FILE), JSON.stringify(next, null, 2) + "\n");
    } finally { release(); }
}
