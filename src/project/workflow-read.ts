/**
 * MEMORY-5c-1 只读材料图：先固定目录/文件，再用原生读取器解释，最后QuerySnapshot复核。
 * Java对照：请求作用域的ReadSession，Map避免同一次报告反复加载同一依赖。
 * 所有嵌套读取计入父请求预算；不存在自动建库、恢复、生成或审核分支。
 */
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { EvolutionGovernanceBudget, EvolutionGovernanceBudgetError } from "./evolution-governance-store";
import { candidateId, candidateDigest } from "./candidate-validation";
import { readCandidateBundle, candidateDirectory, candidateOperationDirectory } from "./candidate-store";
import { readCandidateOperation } from "./candidate-import";
import { candidateImportStatus } from "./candidate-service";
import { generationDirectory, readGeneration } from "./generation-store";
import { inspectMaterializations } from "./generation-materialize";
import { loadTrigger, loadTriggerTarget, readTriggerGenerations, triggerPath, targetKey, TRIGGER_ROOT, TriggerReadBudget } from "./commit-trigger-store";
import { GENERATION_ROOT } from "./trigger-generation-validation";
import { captureCandidate } from "./candidate-input";
import { verifyGenerationCurrent } from "./generation-input";
import type { CandidateBundle } from "./candidate-types";
import { parseKnowledgeLedger, knowledgeIsCurrent, knowledgeBaseRevisions } from "./domain-store";
import { parseExperienceLedger, experienceIsCurrent, experienceValidation } from "./experience-store";
import { parseEventLedger } from "./events";
import type { MemoryCandidateImport } from "./types";
import { taskSignal } from "../cancellation";
import { CandidateWebStore } from "./candidate-web-store";
import { inspectCandidateWeb } from "./candidate-web-native";
import { JOB_UUID, parseServiceJob, parseWebSubmission } from "./job-store";
import { readGenerationJobNative } from "./generation-job-native";

export class WorkflowRead {
    readonly budget: EvolutionGovernanceBudget;
    readonly runs = new Map<string, ReturnType<typeof readGeneration>>();
    readonly bundles = new Map<string, ReturnType<typeof readCandidateBundle>>();
    readonly operations = new Map<string, ReturnType<typeof readCandidateOperation>>();
    readonly triggers = new Map<string, ReturnType<typeof loadTrigger>>();
    readonly statuses = new Map<string, ReturnType<typeof candidateImportStatus>>();
    private targetBound = false;
    private sourceFilesBound = new Set<string>();
    private totalEntries = 0;
    private readonly commands = new Map<string, ReturnType<typeof inspectCandidateWeb>>();
    constructor(readonly snapshot: QuerySnapshot) {
        this.budget = new EvolutionGovernanceBudget(n => snapshot.accountNativeReads(n));
        if (!snapshot.projectId) throw new QueryError(409, "workflow-project-required");
    }
    id(value: string): string { if (!candidateId(value)) throw new QueryError(400, "workflow-id-invalid"); return value; }
    /** 每份目录名都计数，未知文件不能用过滤规避上限；实际内容由原生严格parser验证。 */
    list(relative: string, kind: "file" | "directory", maximum: number) {
        const names = this.snapshot.list(relative, maximum, kind);
        if ((this.totalEntries += names.length) > 5000) throw new QueryError(413, "workflow-entry-budget");
        return names;
    }
    files(relative: string, maximum: number) {
        for (const name of this.list(relative, "file", maximum)) this.snapshot.read(`${relative}/${name}`, 32000000);
    }
    private project(projectId: string) { if (projectId !== this.snapshot.projectId) throw new QueryError(409, "workflow-project-mismatch"); }
    /** 原生读取与外层文件快照必须是同一字节版本，防止先后两次读取拼接不同材料。 */
    private hash(relative: string, expected: string | null) {
        if (this.snapshot.files.get(relative)?.sha256 !== expected) throw new QueryError(409, "workflow-snapshot-changed");
    }
    private source(bindings: { relative: string; bytes: number }[]) {
        for (const binding of bindings) if (!this.sourceFilesBound.has(binding.relative)) {
            this.sourceFilesBound.add(binding.relative); this.snapshot.read(binding.relative, Math.max(binding.bytes, 32000000));
        }
    }
    trigger(id: string) {
        if (!/^[a-f0-9]{64}$/.test(id)) throw new QueryError(400, "workflow-trigger-id-invalid");
        const cached = this.triggers.get(id); if (cached) return cached;
        const dir = triggerPath(id);
        this.snapshot.read(`${dir}/accepted.json`);
        const integrity = [["accepted.json", this.snapshot.files.get(`${dir}/accepted.json`)!.sha256]];
        for (const attempt of this.list(`${dir}/attempts`, "directory", 20)) {
            this.files(`${dir}/attempts/${attempt}`, 5);
            for (const name of ["running", "analysis", "drafts", "result", "failure"]) {
                const binding = this.snapshot.files.get(`${dir}/attempts/${attempt}/${name}.json`);
                if (binding?.sha256) integrity.push([`${attempt}/${name}.json`, binding.sha256]);
            }
        }
        const result = loadTrigger(this.snapshot.cfg.output, id, new TriggerReadBudget(n => this.budget.charge(n)));
        if (candidateDigest(integrity) !== result.integrityHash) throw new QueryError(409, "workflow-trigger-snapshot-changed");
        this.snapshot.bind(`workflow-trigger-files-${id}`, result.integrityHash, () => loadTrigger(this.snapshot.cfg.output, id, new TriggerReadBudget(n => this.budget.charge(n))).integrityHash);
        this.project(result.accepted.projectId); this.triggers.set(id, result); return result;
    }
    target(repository: string, targetRef: string) {
        // 世代封闭状态依赖同输出内全部触发链；显式绑定它们，不能只靠单个accepted冒充完整水位。
        if (!this.targetBound) {
            this.targetBound = true;
            for (const id of this.list(`${TRIGGER_ROOT}/triggers`, "directory", 1000)) this.trigger(id);
            this.files(GENERATION_ROOT, 1000);
        }
        this.snapshot.read(`${TRIGGER_ROOT}/targets/${targetKey(repository, targetRef)}.json`, 16000);
        const state = loadTriggerTarget(this.snapshot.cfg.output, repository, targetRef, new TriggerReadBudget(n => this.budget.charge(n)));
        if (!state) throw new QueryError(409, "workflow-trigger-target-missing"); this.project(state.baseline.projectId); return state;
    }
    generations(repository: string, targetRef: string) {
        this.target(repository, targetRef);
        return readTriggerGenerations(this.snapshot.cfg.output, new TriggerReadBudget(n => this.budget.charge(n))).filter(g => g.record.preview.repository === repository && g.record.preview.targetRef === targetRef)
            .map(g => ({ generationId: g.record.generationId, generationHash: g.hash, previousCommit: g.record.preview.previousCommit, baselineCommit: g.record.preview.baseline.commitSHA, gap: g.record.preview.gap, pending: g.record.preview.pending }));
    }
    run(id: string) {
        this.id(id); const cached = this.runs.get(id); if (cached) return cached;
        const dir = generationDirectory(id);
        for (const name of ["input", "start", "run", "request-attempt", "request-receipt", "output-text", "result", "failure"]) this.snapshot.read(`${dir}/${name}.json`);
        for (const op of this.list(`${dir}/materializations`, "directory", 20)) this.files(`${dir}/materializations/${op}`, 4);
        const run = readGeneration(this.snapshot.cfg.output, id, this.budget); this.project(run.input.projectId);
        for (const [name, hash] of Object.entries(run.hashes)) this.hash(`${dir}/${name}.json`, hash);
        this.snapshot.bind(`workflow-run-files-${id}`, candidateDigest(run.hashes), () => candidateDigest(readGeneration(this.snapshot.cfg.output, id, this.budget).hashes));
        const trigger = this.trigger(run.input.request.selection.sourceTriggerId);
        if (trigger.acceptedHash !== run.input.request.selection.sourceAcceptedHash || trigger.resultHash !== run.input.request.selection.sourceResultHash || trigger.integrityHash !== run.input.triggerIntegrityHash) throw new QueryError(409, "workflow-generation-source-invalid");
        this.source(run.input.source.files); this.runs.set(id, run); return run;
    }
    bundle(id: string) {
        this.id(id); const cached = this.bundles.get(id); if (cached) return cached;
        this.files(candidateDirectory(id), 2);
        // 缺失review也进入快照，查询期间出现审核不能混入旧响应。
        this.snapshot.read(`${candidateDirectory(id)}/review.json`, 16000);
        const result = readCandidateBundle(this.snapshot.cfg.output, id, this.budget), bundle = result.bundle; this.project(bundle.projectId);
        this.hash(`${candidateDirectory(id)}/bundle.json`, result.bundleFileHash);
        this.hash(`${candidateDirectory(id)}/review.json`, result.reviewFileHash);
        const trigger = this.trigger(bundle.request.sourceTriggerId);
        if (trigger.acceptedHash !== bundle.request.sourceAcceptedHash || trigger.resultHash !== bundle.request.sourceResultHash || trigger.integrityHash !== bundle.triggerIntegrityHash) throw new QueryError(409, "workflow-candidate-source-invalid");
        if (bundle.generation) this.run(bundle.generation.runId);
        this.source(bundle.source.files); this.bundles.set(id, result); return result;
    }
    operation(id: string) {
        this.id(id); if (this.operations.has(id)) return this.operations.get(id)!;
        const dir = candidateOperationDirectory(id); this.files(dir, 4);
        for (const name of ["command", "source-ledger", "prepared", "result"]) this.snapshot.read(`${dir}/${name}.json`, name === "source-ledger" ? 8000000 : 4000000);
        const result = readCandidateOperation(this.snapshot.cfg.output, id, this.budget);
        if (result) {
            if (candidateDigest(this.snapshot.json(`${dir}/command.json`, 16000)) !== candidateDigest(result.command)) throw new QueryError(409, "workflow-command-snapshot-changed");
            if (result.prepared) this.hash(`${dir}/prepared.json`, result.preparedHash!);
            this.hash(`${dir}/source-ledger.json`, result.source?.hash ?? null);
            this.hash(`${dir}/result.json`, result.result?.hash ?? null);
            this.project(result.command.projectId); this.bundle(result.command.bundleId);
        }
        this.operations.set(id, result); return result;
    }
    status(id: string) {
        this.operation(id); const cached = this.statuses.get(id); if (cached) return cached;
        this.snapshot.read("knowledge/domain.json", 8000000); this.snapshot.read("knowledge/experiences.json", 8000000);
        const result = candidateImportStatus(this.snapshot.cfg, id, this.budget); this.statuses.set(id, result); return result;
    }
    /** 命令日志与原生事实分别查询；缺result不补写，原生已提交仍可被独立证明。 */
    command(id: string) {
        if (!JOB_UUID.test(id)) throw new QueryError(400, "candidate-command-id-invalid");
        const old = this.commands.get(id); if (old) return old;
        const dir = `service-candidate-commands/${id}`; this.files(dir, 3);
        for (const name of ["accepted", "running", "result"]) this.snapshot.read(`${dir}/${name}.json`, 16000);
        const store = new CandidateWebStore(this.snapshot.cfg.output, this.snapshot.projectId!), chain = store.read(id, this.budget.charge);
        if (!chain) throw new QueryError(404, "candidate-command-not-found");
        if (chain.accepted) { this.bundle(chain.accepted.input.bundleId); if (chain.accepted.action === "candidate-import") this.status(chain.accepted.input.operationId); }
        const read = () => inspectCandidateWeb(this.snapshot.cfg.output, this.snapshot.projectId!, id, false, this.budget, store);
        const value = read(); this.snapshot.bind(`candidate-web-command-${id}`, candidateDigest(value), () => candidateDigest(read())); this.commands.set(id, value); return value;
    }
    /** 明确选择服务任务时核对受理v2与原生材料；queued/failed不能被解释成完整生成。 */
    job(id: string) {
        if (!JOB_UUID.test(id)) throw new QueryError(400, "workflow-job-id-invalid");
        const s = this.snapshot, raw = s.json(`service-jobs/${id}.json`, (s.cfg.server?.maxResultBytes ?? 4000000) + 16000);
        if (raw === null) throw new QueryError(404, "workflow-job-not-found");
        const job = parseServiceJob(raw, id);
        if (!job.native || job.native.projectId !== s.projectId) throw new QueryError(409, "workflow-generation-job-required");
        if (job.submission) {
            const accepted = parseWebSubmission(s.json(`service-submissions/${job.submission.requestId}.json`, 16000), s.projectId!, job.submission.requestId);
            if (accepted.version !== 2 || accepted.jobId !== id || accepted.acceptedAt !== job.createdAt || accepted.action !== job.action || accepted.requestHash !== job.submission.requestHash || candidateDigest(accepted.native) !== candidateDigest(job.native.binding)) throw new QueryError(409, "workflow-job-submission-conflict");
        }
        const read = () => readGenerationJobNative(s.cfg.output, s.projectId!, job.native!.binding, this.budget), native = read(), b = job.native.binding;
        s.bind(`workflow-job-native-${id}`, candidateDigest(native), () => candidateDigest(read()));
        if (b.kind === "candidate-plan") { if (native.performed) this.bundle(b.bundleId); }
        else {
            // 请求尚未开始可没有计划；已有计划及转换只带其明确依赖，不枚举其他任务。
            if (native.inputHash) this.run(b.runId);
            if (b.kind === "generation-materialize" && native.bundleHash) this.bundle(b.operationId);
        }
        return { jobId: id, requestId: job.submission?.requestId ?? null, action: job.action, jobStatus: job.status, cancelRequested: !!job.control,
            binding: b, native, authority: job.status === "complete" && !native.complete ? "unverified" : "verified", execution: "read-only-no-job-replay" };
    }
    materializations(id: string) {
        this.run(id);
        const records = inspectMaterializations(this.snapshot.cfg.output, id, this.budget);
        for (const record of records) if (record.status === "materialized") this.bundle(record.operationId);
        return records;
    }
    async freshness(kind: "run" | "bundle", id: string) {
        const read = async () => {
            try {
                if (kind === "run") await verifyGenerationCurrent(this.snapshot.cfg, this.run(id).input, n => this.budget.charge(n));
                else {
                    const b = this.bundle(id).bundle;
                    if (b.generation) await verifyGenerationCurrent(this.snapshot.cfg, this.run(b.generation.runId).input, n => this.budget.charge(n));
                    const current = await captureCandidate(this.snapshot.cfg, b.request, b.bundleId, b.createdAt, b.generation, n => this.budget.charge(n));
                    if (current.bundle.bundleHash !== b.bundleHash) return "stale";
                    await current.verify();
                }
                return "current";
            } catch (error) {
                taskSignal()?.throwIfAborted();
                // 超预算、取消和外层快照冲突不能伪装成普通stale成功响应。
                if (error instanceof EvolutionGovernanceBudgetError || error instanceof QueryError && !["source-stale", "index-not-built"].includes(error.code)) throw error;
                if (error instanceof Error && ["trigger-read-budget", "trigger-enumeration-budget", "candidate-native-input-budget", "candidate-evidence-byte-budget"].includes(error.message)) throw new QueryError(413, "workflow-read-budget");
                return "stale";
            }
        };
        const value = await read(); this.snapshot.bind(`workflow-${kind}-${id}`, value, read); return value;
    }
    /** 原candidate与后来人审分开；无当前索引时sourceCurrent为null，不拿历史accepted当当前可用。 */
    native(receipt: MemoryCandidateImport, includeBodies: boolean) {
        const s = this.snapshot, knowledge = receipt.kind === "knowledge", relative = knowledge ? "knowledge/domain.json" : "knowledge/experiences.json";
        const raw = s.json(relative, 8000000), ledger = knowledge ? parseKnowledgeLedger(raw, s.projectId!) : parseExperienceLedger(raw, s.projectId!);
        const events = knowledge ? [] : parseEventLedger(s.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, s.projectId!);
        const current = s.freshness === "current" && !!s.index, base = current && knowledge ? new Set(knowledgeBaseRevisions(s.index!, s.cfg, ledger as ReturnType<typeof parseKnowledgeLedger>).map(r => `K:${r.id}:${r.revision}`)) : null;
        return receipt.outputRevisions.map(ref => {
            const id = ref.split(":")[1]!, history = ledger.revisions.filter(row => row.id === id), first = history[0]!, latest = history.at(-1)!;
            if (!first || !latest) throw new QueryError(409, "workflow-native-output-missing");
            if (!knowledge) for (const event of events.filter(e => "sourceEvents" in latest && latest.sourceEvents.includes(e.id) && e.artifact)) s.read(event.artifact!.path, 16000000);
            return { importedReference: ref, latestReference: `${knowledge ? "K" : "X"}:${id}:${latest.revision}`, originalHash: candidateDigest(first), latestHash: candidateDigest(latest), origin: first.origin, decision: latest.decision, lifecycle: latest.lifecycle ?? "active",
                sourceCurrent: current ? knowledge ? knowledgeIsCurrent(latest as import("./domain-store").KnowledgeRevision, s.index!) : experienceIsCurrent(latest as import("./experience-store").ExperienceRevision, s.index!, s.cfg, events, s.projectId!, p => s.files.get(p)?.sha256 ?? null) : null,
                baseConditionsMet: base?.has(`K:${id}:${latest.revision}`) ?? null, scenario: "not-evaluated-no-task", validation: knowledge ? null : experienceValidation(latest as import("./experience-store").ExperienceRevision, events),
                ...(includeBodies ? { original: first, latest } : {}) };
        });
    }
}
export function candidateSummary(bundle: CandidateBundle, review: { decision: string } | null) {
    return { id: bundle.bundleId, kind: bundle.request.kind, repository: bundle.request.repository, origin: bundle.origin, createdAt: bundle.createdAt, planHash: bundle.bundleHash,
        candidateCount: bundle.request.drafts.length, titles: bundle.request.drafts.map(d => d.title), sourceTriggerId: bundle.request.sourceTriggerId, runId: bundle.generation?.runId ?? null,
        status: review?.decision === "accept" ? "approved-for-candidate-import" : review ? "rejected" : "pending-independent-review", freshness: "not-evaluated-select-detail" };
}
