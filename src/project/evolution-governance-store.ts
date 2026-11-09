/** 演进治理 Repository：固定路径、有界枚举、独占写入。调用方持锁，读操作从不创建缺失目录。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { safeJoin } from "./paths";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { writeEvolution, evolutionDirectory } from "./evolution-store";
import { parseEvolutionReview, parseEvolutionConversionPrepared, parseEvolutionConversionResult, governanceId } from "./evolution-governance-validation";
import { taskSignal } from "../cancellation";
import type { EvolutionReview, EvolutionConversionPrepared, EvolutionConversionResult } from "./evolution-governance-types";
/** 累计预算同时约束文件读和目录枚举；不是性能测量，读取前扣减，失败不返还。 */
export class EvolutionGovernanceBudgetError extends Error {
}
export class EvolutionConversionIncompleteError extends Error {
}
export class EvolutionGovernanceBudget {
    constructor(private readonly accountRead?:(bytes:number)=>void){}
    private bytes = 0;
    private entries = 0;
    private started = performance.now();
    charge = (bytes: number) => { taskSignal()?.throwIfAborted(); this.accountRead?.(bytes); if (!Number.isSafeInteger(bytes) || bytes < 0 || (this.bytes += bytes) > 128000000 || performance.now() - this.started > 30000)
        throw new EvolutionGovernanceBudgetError("演进治理读取预算耗尽"); };
    entry() { this.charge(0); if (++this.entries > 5000)
        throw new EvolutionGovernanceBudgetError("演进治理枚举预算耗尽"); }
}
export function evolutionReviewPath(analysisId: string, suggestionId: string): string { evolutionDirectory(analysisId); if (!governanceId(suggestionId))
    throw new Error("演进建议 ID 无效"); return `knowledge/evolution-reviews/${analysisId}/${suggestionId}.json`; }
export function evolutionConversionDirectory(id: string): string { if (!governanceId(id))
    throw new Error("演进转换 ID 无效"); return `evolution/conversions/${id}`; }
/** 读取前后都拒绝硬链接。合法 ENOENT 才是缺失，损坏不被当作尚未操作。 */
export function readEvolutionGovernanceJson(root: string, relative: string, budget: EvolutionGovernanceBudget, max = 1100000): unknown | null {
    assertCacheRoot(root);
    const file = safeJoin(root, relative);
    let stat: fs.Stats;
    try {
        stat = fs.lstatSync(file);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return null;
        throw error;
    }
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max)
        throw new Error("演进治理文件类型或容量无效");
    budget.charge(stat.size);
    const body = readCacheFile(root, relative, stat.size);
    if (body.bytes.length !== stat.size || fs.lstatSync(file).nlink !== 1)
        throw new Error("演进治理文件读取期间变化");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown;
}
export function listEvolutionGovernanceDirectory(root: string, relative: string, budget: EvolutionGovernanceBudget, type: "file" | "directory", maximum: number): string[] {
    assertCacheRoot(root);
    const directory = safeJoin(root, relative);
    let handle: fs.Dir;
    try {
        handle = fs.opendirSync(directory);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return [];
        throw error;
    }
    const names: string[] = [];
    try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
            budget.entry();
            if (names.length >= maximum || entry.isSymbolicLink() || (type === "file" ? !entry.isFile() : !entry.isDirectory()))
                throw new Error("演进治理目录项或容量无效");
            names.push(entry.name);
        }
    }
    finally {
        handle.closeSync();
    }
    return names.sort();
}
export function readEvolutionReview(root: string, analysisId: string, suggestionId: string, budget = new EvolutionGovernanceBudget()): EvolutionReview | null {
    const raw = readEvolutionGovernanceJson(root, evolutionReviewPath(analysisId, suggestionId), budget, 1000000);
    if (raw === null)
        return null;
    const value = parseEvolutionReview(raw);
    if (value.analysisId !== analysisId || value.suggestionId !== suggestionId)
        throw new Error("演进审核路径身份不符");
    return value;
}
/** 全局有界核对 requestId 防止同请求在另一个建议复用；达到上限要求显式后续迁移。 */
export function listEvolutionReviews(root: string, budget: EvolutionGovernanceBudget): EvolutionReview[] {
    const records: EvolutionReview[] = [];
    for (const analysisId of listEvolutionGovernanceDirectory(root, "knowledge/evolution-reviews", budget, "directory", 1000)) {
        evolutionDirectory(analysisId);
        for (const name of listEvolutionGovernanceDirectory(root, `knowledge/evolution-reviews/${analysisId}`, budget, "file", 100)) {
            if (!/^[a-f0-9]{32}\.json$/.test(name) || records.length >= 1000)
                throw new Error("演进审核历史容量或文件名无效");
            const row = readEvolutionReview(root, analysisId, name.slice(0, -5), budget);
            if (!row)
                throw new Error("演进审核扫描期间消失");
            records.push(row);
        }
    }
    if (new Set(records.map(r => r.requestId)).size !== records.length)
        throw new Error("演进审核历史重复请求 ID");
    return records;
}
export function writeEvolutionReview(root: string, review: EvolutionReview): void {
    parseEvolutionReview(review);
    const relative = evolutionReviewPath(review.analysisId, review.suggestionId);
    fs.mkdirSync(path.dirname(safeJoin(root, relative)), { recursive: true });
    writeEvolution(root, relative, review, 1000000);
}
export function readEvolutionConversion(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = evolutionConversionDirectory(id), names = listEvolutionGovernanceDirectory(root, dir, budget, "file", 2);
    if (names.some(name => !["prepared.json", "result.json"].includes(name)))
        throw new Error("演进转换含未知文件");
    const raw = readEvolutionGovernanceJson(root, `${dir}/prepared.json`, budget);
    if (raw === null) {
        if (names.length || fs.existsSync(safeJoin(root, dir)))
            throw new EvolutionConversionIncompleteError("演进转换缺少准备记录，保留未完成目录");
        return null;
    }
    const prepared = parseEvolutionConversionPrepared(raw);
    if (prepared.operationId !== id)
        throw new Error("演进转换路径身份不符");
    const resultRaw = readEvolutionGovernanceJson(root, `${dir}/result.json`, budget, 16000), result = resultRaw === null ? null : parseEvolutionConversionResult(resultRaw, prepared);
    return { prepared, result };
}
export function listEvolutionConversions(root: string, budget: EvolutionGovernanceBudget) { const rows = listEvolutionGovernanceDirectory(root, "evolution/conversions", budget, "directory", 1000).map(id => { const record = readEvolutionConversion(root, id, budget); if (!record)
    throw new Error("演进转换目录未准备完整"); return record; }); if (new Set(rows.map(r => r.prepared.proposal.id)).size !== rows.length)
    throw new Error("同一建议存在重复转换，保留冲突记录"); return rows; }
export function writeEvolutionPrepared(root: string, prepared: EvolutionConversionPrepared): void {
    parseEvolutionConversionPrepared(prepared);
    const dir = evolutionConversionDirectory(prepared.operationId);
    fs.mkdirSync(safeJoin(root, "evolution/conversions"), { recursive: true });
    fs.mkdirSync(safeJoin(root, dir));
    writeEvolution(root, `${dir}/prepared.json`, prepared, 1100000);
}
export function writeEvolutionConverted(root: string, prepared: EvolutionConversionPrepared): EvolutionConversionResult {
    const result: EvolutionConversionResult = { version: 1, kind: "evolution-conversion-result", operationId: prepared.operationId, preparedHash: prepared.preparedHash, proposalId: prepared.proposal.id, planHash: prepared.proposal.revisions[0]!.planHash, status: "converted" };
    parseEvolutionConversionResult(result, prepared);
    writeEvolution(root, `${evolutionConversionDirectory(prepared.operationId)}/result.json`, result, 16000);
    return result;
}
