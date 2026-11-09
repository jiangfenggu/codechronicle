/** 工作台只读投影：固定保存文件集纳入快照，分页摘要也绑定链状态；GET不运行/恢复触发。 */
import { QueryError, type QuerySnapshot } from "./query-snapshot";
import { inspectCommitTriggers } from "./commit-trigger";
import { triggerDigest, triggerPath, TRIGGER_ROOT } from "./commit-trigger-store";

export async function queryCommitTriggers(snapshot: QuerySnapshot, params: Record<string, string>) {
    const section = params.section ?? "triggers";
    if (!!params.id && section === "checks" || !["triggers", "checks", "drafts", "changes", "coverage"].includes(section) || !params.id && ["drafts", "changes", "coverage"].includes(section)) throw new QueryError(400, "trigger-query-selection-invalid");
    const read = () => inspectCommitTriggers(snapshot.cfg, params.id, bytes => snapshot.accountNativeReads(bytes));
    const value = await read();
    const bindTrigger = (id: string) => {
        const dir = triggerPath(id);
        snapshot.read(`${dir}/accepted.json`);
        for (const attempt of snapshot.list(`${dir}/attempts`, 20, "directory"))
            for (const name of snapshot.list(`${dir}/attempts/${attempt}`, 5)) snapshot.read(`${dir}/attempts/${attempt}/${name}`);
    };
    if ("accepted" in value) {
        if (value.accepted.projectId !== snapshot.projectId) throw new QueryError(409, "trigger-project-mismatch");
        bindTrigger(value.accepted.triggerId);
    } else {
        for (const group of ["targets", "checks", "generations"]) for (const name of snapshot.list(`${TRIGGER_ROOT}/${group}`, 1000)) snapshot.read(`${TRIGGER_ROOT}/${group}/${name}`, group === "generations" ? 2000000 : 16000);
        for (const id of snapshot.list(`${TRIGGER_ROOT}/triggers`, 1000, "directory")) bindTrigger(id);
    }
    snapshot.bind("commit-triggers", triggerDigest(value), async () => triggerDigest(await read()));
    if ("accepted" in value) {
        const analysis = value.analysis as Record<string, unknown> | null;
        return { data: { status: value.status, freshness: value.freshness, triggerId: params.id, expectedHash: value.acceptedHash,
            repository: value.accepted.repository, targetRef: value.accepted.targetRef, predecessorSHA: value.accepted.predecessorSHA, commitSHA: value.accepted.commitSHA,
            coverage: analysis?.coverage ?? null, attempts: value.attemptCount, execution: value.execution },
            items: section === "drafts" ? value.drafts as unknown[] ?? [] : section === "changes" ? analysis?.changes as unknown[] ?? [] : section === "coverage" ? analysis ? [analysis] : [] : [value.accepted] };
    }
    return { data: { status: value.status, execution: value.execution, targets: value.targets.map(t => ({ repository: t.repository, targetRef: t.targetRef, commitSHA: t.state?.cursor.commitSHA, completed: t.state?.completed, generationId: t.state?.activeGenerationId, previousGenerations: t.state?.history.map(h => ({ generationId: h.generationId, completed: h.completed, pending: h.pending ? { triggerId: h.pending.accepted.triggerId, status: h.pending.status } : null })), pending: t.state?.pending?.accepted.triggerId ?? null })) }, items: section === "checks" ? value.checks : value.triggers };
}
