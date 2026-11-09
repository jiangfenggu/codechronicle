/**
 * 紧凑化记录与保留库的只读闭包。内部快照描述历史，不强迫当前向量库永久等于旧物理hash。
 * 只有已证明完成的保留原库/候选位置才核对应摘要；未知半成品仍保护，不被当成可删除垃圾。
 */
import { parseCompactionPlanRecord } from "./storage-compaction-plan";
import { compactionOperationRoot, compactionPlanPath, readCompactionOperation } from "./storage-compaction-store";
import { readCompactInstallHistory } from "./sqlite-compaction-install";
import { readStorageBody, type StorageReadBudget } from "./storage-inventory";
import { parseContractJson } from "./contract-json-source";
import { vectorFile } from "./vector-database-files";
import type { StorageFile } from "./storage-types";

/**
 * 返回应永久保留的实际内部文件，不改变原文件或建立新的数据库连接。
 * inventory的sha可为空（普通盘点跳过数据库正文），此时按同一预算读取确认必要的保留库。
 */
export function compactionProtection(root: string, projectId: string, relative: string, files: StorageFile[], budget: StorageReadBudget): { path: string; expected?: string }[] | null {
    const planned = /^maintenance\/sqlite-compaction-plans\/([a-f0-9]{32})\.json$/.exec(relative), operation = /^maintenance\/sqlite-compactions\/([a-f0-9]{32})\//.exec(relative);
    if (!planned && !operation) return null;
    const byPath = new Map(files.map(file => [file.path, file]));
    const recordFile = (path: string) => {
        const file = byPath.get(path); if (!file || file.links !== 1 || file.kind !== "file") throw new Error("compaction-protection-record-missing");
        const bytes = readStorageBody(root, file, budget, 16000000), text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); parseContractJson(text, 400000, 32); return JSON.parse(text) as unknown;
    };
    if (planned) {
        const record = parseCompactionPlanRecord(recordFile(relative));
        if (record.plan.id !== planned[1] || record.plan.projectId !== projectId) throw new Error("compaction-protection-project");
        const prepared = `${compactionOperationRoot(planned[1]!)}/prepared.json`;
        return byPath.has(prepared) ? [{ path: prepared }] : [];
    }
    const id = operation![1]!, prefix = compactionOperationRoot(id), saved = readCompactionOperation(root, id, 16000000, n => budget.charge(n));
    if (!saved || saved.record.plan.projectId !== projectId) throw new Error("compaction-protection-operation");
    const record = parseCompactionPlanRecord(recordFile(compactionPlanPath(id)));
    if (JSON.stringify(record) !== JSON.stringify(saved.record)) throw new Error("compaction-protection-plan-mismatch");
    const history = readCompactInstallHistory(root, id, n => budget.charge(n));
    if (history && (history.binding.planHash !== record.planHash || history.binding.approvalHash !== record.reviews.at(-1)!.approvalHash || history.binding.protocolHash !== record.plan.protocolHash ||
        JSON.stringify(history.binding.before) !== JSON.stringify(saved.ready?.snapshot) || JSON.stringify(history.binding.candidate) !== JSON.stringify(saved.candidate))) throw new Error("compaction-protection-install-binding");
    const kept = files.filter(file => file.kind === "file" && file.path.startsWith(prefix + "/"));
    const expected = new Map<string, string>();
    const verifyFile = (name: string, sha: string, bytes: number) => {
        const file = byPath.get(`${prefix}/${name}`); if (!file || file.links !== 1 || file.bytes !== bytes) throw new Error("compaction-protected-database-missing");
        // 保留库可达GB级，逐块核hash，不为核验一次性分配整库Buffer。
        let actual = file.sha256;
        if (actual === null) { budget.charge(bytes + 1); actual = vectorFile(root, file.path, record.plan.limits.maxDatabaseBytes).sha256; }
        if (actual !== sha) throw new Error("compaction-protected-database-changed"); expected.set(file.path, sha);
    };
    if (saved.candidate && byPath.has(saved.candidate.path)) verifyFile("candidate.sqlite", saved.candidate.identity.sha256, saved.candidate.identity.bytes);
    if (saved.candidate && !byPath.has(saved.candidate.path) && (!history || history.journals.length < 4)) throw new Error("compaction-candidate-unexplained-missing");
    if (saved.ready && byPath.has(prefix + "/original.sqlite")) verifyFile("original.sqlite", saved.ready.snapshot.sha256, saved.ready.snapshot.bytes);
    if (history && history.journals.length >= 3 && !byPath.has(prefix + "/original.sqlite")) throw new Error("compaction-original-missing");
    return [{ path: compactionPlanPath(id) }, ...kept.filter(file => file.path !== relative).map(file => ({ path: file.path, ...(file.sha256 === null ? {} : { expected: expected.get(file.path) }) }))];
}
