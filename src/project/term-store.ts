/** 术语 Repository：候选不可变；术语修订和幂等回执一次原子提交。读操作不创建账本。 */
import * as fs from "node:fs";
import { safeJoin, atomicWrite, hash } from "./paths";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { evolutionDirectory, writeEvolution } from "./evolution-store";
import { EvolutionGovernanceBudget, listEvolutionGovernanceDirectory as list, readEvolutionGovernanceJson } from "./evolution-governance-store";
import { evolutionExact } from "./evolution-validation";
import { parseTermLedger, parseTermBundle, TERM_LIMITS } from "./term-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import type { TermLedger, TermBundle } from "./term-types";
export const termBundleDirectory = (id: string) => { evolutionDirectory(id); return `evolution/term-candidates/${id}`; };
export function readTermLedger(root: string, projectId: string, budget = new EvolutionGovernanceBudget()) {
    const raw = readEvolutionGovernanceJson(root, "knowledge/terms.json", budget, TERM_LIMITS.ledgerBytes);
    return raw === null ? { version: 1 as const, projectId, revisions: [], appliedOperations: [] } : parseTermLedger(raw, projectId);
}
/** 前缀追加保护 + 字节前后核对。调用方已持项目锁，不在内部递归取锁。 */
export function saveTermLedger(root: string, ledger: TermLedger, previous: TermLedger, budget: EvolutionGovernanceBudget) {
    assertWritableStorage(root, ledger.projectId);
    assertCacheRoot(root);
    parseTermLedger(ledger, ledger.projectId);
    if (ledger.revisions.length !== previous.revisions.length + 1 || ledger.appliedOperations.length !== previous.appliedOperations.length + 1 || digest(ledger.revisions.slice(0, -1)) !== digest(previous.revisions) || digest(ledger.appliedOperations.slice(0, -1)) !== digest(previous.appliedOperations))
        throw new Error("术语账本只能追加一份修订和原子回执");
    if (digest(readTermLedger(root, ledger.projectId, budget)) !== digest(previous))
        throw new Error("术语账本发布前变化");
    const serialized = JSON.stringify(ledger);
    if (Buffer.byteLength(serialized) > TERM_LIMITS.ledgerBytes)
        throw new Error("术语账本容量耗尽");
    atomicWrite(safeJoin(root, "knowledge/terms.json"), serialized);
}
export function listTermBundles(root: string, budget: EvolutionGovernanceBudget) { return list(root, "evolution/term-candidates", budget, "directory", 1000); }
export function readTermBundle(root: string, id: string, budget = new EvolutionGovernanceBudget()) {
    const dir = termBundleDirectory(id), names = list(root, dir, budget, "file", 4);
    if (names.some(name => !["start.json", "bundle.json", "manifest.json", "failure.json"].includes(name)))
        throw new Error("术语分析含未知文件");
    const startRaw = readEvolutionGovernanceJson(root, `${dir}/start.json`, budget, 16000);
    if (startRaw === null) {
        if (names.length || fs.existsSync(safeJoin(root, dir)))
            throw new Error("术语分析缺少开始记录");
        return null;
    }
    const start = evolutionExact(startRaw, "version,kind,analysisId,projectId,createdAt,requestHash");
    if (start.version !== 1 || start.kind !== "term-start" || start.analysisId !== id || typeof start.projectId !== "string" || typeof start.createdAt !== "string" || new Date(start.createdAt).toISOString() !== start.createdAt || typeof start.requestHash !== "string" || !/^[a-f0-9]{64}$/.test(start.requestHash))
        throw new Error("术语开始记录无效");
    if (!names.includes("manifest.json") || names.includes("failure.json")) {
        // 半写负载保留原字节，不解析成成功结果；文件类型/字节上限仍计量。
        for (const name of names.filter(n => n !== "start.json" && n !== "failure.json")) {
            const stat = fs.lstatSync(safeJoin(root, `${dir}/${name}`));
            if (stat.nlink !== 1 || stat.size > TERM_LIMITS.bundleBytes)
                throw new Error("术语中断负载无效");
            budget.charge(stat.size);
            readCacheFile(root, `${dir}/${name}`, stat.size);
        }
        const failure = readEvolutionGovernanceJson(root, `${dir}/failure.json`, budget, 16000);
        if (failure) {
            const f = evolutionExact(failure, "version,kind,analysisId,status");
            if (f.version !== 1 || f.kind !== "term-failure" || f.analysisId !== id || !["failed", "interrupted"].includes(String(f.status)))
                throw new Error("术语失败记录无效");
            return { status: String(f.status), start, bundle: null };
        }
        return { status: "incomplete", start, bundle: null };
    }
    if (names.length !== 3)
        throw new Error("术语成功文件集合无效");
    const m = evolutionExact(readEvolutionGovernanceJson(root, `${dir}/manifest.json`, budget, 16000), "version,kind,analysisId,projectId,bundleHash,sha256,bytes");
    if (m.version !== 1 || m.kind !== "term-manifest" || m.analysisId !== id || m.projectId !== start.projectId || !Number.isSafeInteger(m.bytes) || Number(m.bytes) < 1 || Number(m.bytes) > TERM_LIMITS.bundleBytes)
        throw new Error("术语清单无效");
    const relative = `${dir}/bundle.json`, stat = fs.lstatSync(safeJoin(root, relative));
    if (stat.nlink !== 1)
        throw new Error("术语拒绝硬链接");
    budget.charge(Number(m.bytes));
    const raw = readCacheFile(root, relative, Number(m.bytes));
    if (raw.hash !== m.sha256 || raw.bytes.length !== m.bytes)
        throw new Error("术语负载摘要不符");
    const bundle = parseTermBundle(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw.bytes)));
    if (bundle.bundleHash !== m.bundleHash || bundle.analysisId !== id || bundle.projectId !== start.projectId || bundle.createdAt !== start.createdAt || digest(bundle.request) !== start.requestHash)
        throw new Error("术语分析身份绑定不符");
    return { status: "complete", start, bundle, manifest: m };
}
export function writeTermBundle(root: string, bundle: TermBundle) { parseTermBundle(bundle); const dir = termBundleDirectory(bundle.analysisId), body = writeEvolution(root, `${dir}/bundle.json`, bundle, TERM_LIMITS.bundleBytes); writeEvolution(root, `${dir}/manifest.json`, { version: 1, kind: "term-manifest", analysisId: bundle.analysisId, projectId: bundle.projectId, bundleHash: bundle.bundleHash, sha256: body.sha256, bytes: body.bytes }, 16000); }
export function termLedgerByteHash(root: string, account?: (n: number) => void): string | null { try {
    const stat = fs.lstatSync(safeJoin(root, "knowledge/terms.json"));
    if (stat.nlink !== 1 || !stat.isFile() || stat.size > TERM_LIMITS.ledgerBytes)
        throw new Error("术语账本文件无效");
    account?.(stat.size);
    return hash(readCacheFile(root, "knowledge/terms.json", stat.size).bytes);
}
catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
        return null;
    throw error;
} }
