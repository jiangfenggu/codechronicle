/** 不可变演进产物 Repository：有界固定文件集、manifest 最后发布、失败尝试保留，查询不执行分析。 */
import * as fs from "node:fs";
import { safeJoin, hash, atomicWrite } from "./paths";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import { EVOLUTION_FILES, parseEvolutionStart, parseEvolutionInput, parseEvolutionManifest, parseEvolutionAnalysis, evolutionExact } from "./evolution-validation";
import type { EvolutionAnalysis, EvolutionInput, EvolutionStart, EvolutionManifest } from "./evolution-types";
export function evolutionDirectory(id: string): string { if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id))
    throw new Error("演进 analysisId 无效"); return `evolution/analyses/${id}`; }
export function writeEvolution(root: string, relative: string, value: unknown, max = 32000000): {
    sha256: string;
    bytes: number;
} {
    assertWritableStorage(root);
    assertCacheRoot(root);
    const bytes = Buffer.from(JSON.stringify(value, null, 2) + "\n");
    if (bytes.length > max)
        throw new Error("演进输出超过预算");
    const fd = fs.openSync(safeJoin(root, relative), "wx", 0o600);
    try {
        fs.writeFileSync(fd, bytes);
        fs.fsyncSync(fd);
    }
    finally {
        fs.closeSync(fd);
    }
    return { sha256: hash(bytes), bytes: bytes.length };
}
export function loadEvolution(root: string, id: string, maxBytes = 32064000, accountRead?: (bytes: number) => void) {
    assertCacheRoot(root);
    const dir = evolutionDirectory(id), names: string[] = [], handle = fs.opendirSync(safeJoin(root, dir));
    try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
            if (names.length >= 7 || !entry.isFile() || entry.isSymbolicLink() || !["start.json", "failure.json", "manifest.json", ...EVOLUTION_FILES].includes(entry.name))
                throw new Error("演进目录包含未知资料");
            names.push(entry.name);
        }
    }
    finally {
        handle.closeSync();
    }
    let total = 0;
    const read = (name: string, max = maxBytes) => { const relative = `${dir}/${name}`, stat = fs.lstatSync(safeJoin(root, relative)); if (stat.nlink !== 1 || !stat.isFile() || stat.size > Math.min(max, maxBytes - total))
        throw new Error("演进文件类型或预算无效"); accountRead?.(stat.size); const body = readCacheFile(root, relative, Math.min(stat.size, max, maxBytes - total)); if (body.bytes.length !== stat.size)
        throw new Error("演进读取期间变化"); total += body.bytes.length; return { ...body, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown }; };
    const start = parseEvolutionStart(read("start.json", 16000).value);
    if (start.analysisId !== id)
        throw new Error("演进路径与身份不符");
    // 中断时可能留下未完成 JSON。保留原字节，不把它当结果解析；依旧逐文件计量并拒绝硬链接/超限。
    if (names.includes("failure.json") || !names.includes("manifest.json"))
        for (const name of names.filter(name => name !== "start.json" && name !== "failure.json")) {
            const relative = `${dir}/${name}`, stat = fs.lstatSync(safeJoin(root, relative));
            if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes - total)
                throw new Error("演进未完成负载类型或预算无效");
            accountRead?.(stat.size);
            const bytes = readCacheFile(root, relative, stat.size).bytes;
            if (bytes.length !== stat.size)
                throw new Error("演进未完成负载读取期间变化");
            total += bytes.length;
        }
    if (names.includes("failure.json")) {
        const f = evolutionExact(read("failure.json", 16000).value, "version,kind,analysisId,basisHash,status,reason");
        if (f.version !== 1 || f.kind !== "evolution-failure" || f.analysisId !== id || f.basisHash !== start.basisHash || !["failed", "interrupted"].includes(String(f.status)) || f.reason !== "analysis-not-published")
            throw new Error("演进失败记录无效");
        return { start, status: String(f.status), analysis: null, input: null, manifest: null };
    }
    if (!names.includes("manifest.json"))
        return { start, status: "incomplete", analysis: null, input: null, manifest: null };
    const manifest = parseEvolutionManifest(read("manifest.json", 16000).value);
    if (manifest.projectId !== start.projectId || manifest.analysisId !== id || manifest.basisHash !== start.basisHash || names.length !== 6)
        throw new Error("演进清单身份/文件集合无效");
    const values: Record<string, unknown> = {};
    for (const file of manifest.files) {
        const body = read(file.path, file.bytes);
        if (body.hash !== file.sha256 || body.bytes.length !== file.bytes)
            throw new Error("演进负载摘要不符");
        values[file.path] = body.value;
    }
    const input = parseEvolutionInput(values["input.json"]);
    if (input.projectId !== start.projectId || input.basisHash !== start.basisHash)
        throw new Error("演进输入身份无效");
    const analysis = parseEvolutionAnalysis({ version: 1, kind: "memory-evolution", analysisId: id, projectId: start.projectId, basisHash: start.basisHash, generatedAt: start.createdAt, timeline: values["timeline.json"], suggestions: values["suggestions.json"], coverage: values["coverage.json"] }, input);
    return { start, status: "complete", analysis, input, manifest };
}
/** 相同 producer 仅认领本次新输出；日志/失败也由存储层保护，不授予 E3 清理资格。 */
export function saveEvolutionBundle(root: string, start: EvolutionStart, input: EvolutionInput, analysis: EvolutionAnalysis, maxBytes: number) {
    parseEvolutionAnalysis(analysis, input);
    const dir = evolutionDirectory(start.analysisId), payloads = [input, analysis.timeline, analysis.suggestions, analysis.coverage], bytes = payloads.reduce((sum, v) => sum + Buffer.byteLength(JSON.stringify(v, null, 2)) + 1, 0);
    if (bytes > maxBytes)
        throw new Error("演进整个输出超过预算");
    const files = EVOLUTION_FILES.map((name, i) => ({ path: name, ...writeEvolution(root, `${dir}/${name}`, payloads[i], maxBytes) }));
    const manifest: EvolutionManifest = { version: 1, kind: "evolution-manifest", analysisId: start.analysisId, projectId: start.projectId, basisHash: start.basisHash, files };
    const saved = writeEvolution(root, `${dir}/manifest.json`, manifest, 16000);
    return { manifest, manifestHash: saved.sha256 };
}
export function publishEvolutionPointer(root: string, name: "last-attempt" | "latest", start: EvolutionStart) { assertWritableStorage(root); atomicWrite(safeJoin(root, `evolution/${name}.json`), JSON.stringify({ version: 1, analysisId: start.analysisId, projectId: start.projectId, basisHash: start.basisHash })); }
