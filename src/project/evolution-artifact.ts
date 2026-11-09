/** 派生演进产物登记。固定 producer 只认领本次完整输出；历史/失败仍保守保护，不授予 E3 清理。 */
import * as fs from "node:fs";
import { hash, safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { loadEvolution, evolutionDirectory, writeEvolution } from "./evolution-store";
import { evolutionExact, EVOLUTION_FILES } from "./evolution-validation";
export interface EvolutionArtifact {
    version: 1;
    producer: "native-memory-evolution";
    artifactId: string;
    projectId: string;
    analysisId: string;
    basisHash: string;
    files: {
        path: string;
        bytes: number;
        sha256: string;
    }[];
}
export function recordEvolutionArtifact(root: string, id: string) { const bundle = loadEvolution(root, id); if (!bundle.manifest || !bundle.analysis)
    throw new Error("不能登记未完成演进"); const directory = evolutionDirectory(id), files = ["start.json", ...EVOLUTION_FILES, "manifest.json"].map(name => { const relative = `${directory}/${name}`, body = readCacheFile(root, relative, 32000000); return { path: relative, bytes: body.bytes.length, sha256: body.hash }; }); const body = { version: 1 as const, producer: "native-memory-evolution" as const, projectId: bundle.start.projectId, analysisId: id, basisHash: bundle.start.basisHash, files }; const manifest: EvolutionArtifact = { ...body, artifactId: hash(JSON.stringify(body)) }; fs.mkdirSync(safeJoin(root, "storage/artifacts"), { recursive: true }); writeEvolution(root, `storage/artifacts/${manifest.artifactId}.json`, manifest, 1000000); return manifest; }
export function parseEvolutionArtifact(raw: unknown): EvolutionArtifact { const o = evolutionExact(raw, "version,producer,projectId,analysisId,basisHash,files,artifactId"), dir = evolutionDirectory(String(o.analysisId)); if (typeof o.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(o.projectId) || typeof o.basisHash !== "string" || !/^[a-f0-9]{64}$/.test(o.basisHash) || o.version !== 1 || o.producer !== "native-memory-evolution" || !Array.isArray(o.files) || o.files.length !== 6)
    throw new Error("演进归属结构无效"); for (const [i, item] of o.files.entries()) {
    const f = evolutionExact(item, "path,bytes,sha256");
    if (f.path !== `${dir}/${["start.json", ...EVOLUTION_FILES, "manifest.json"][i]}` || !Number.isSafeInteger(f.bytes) || Number(f.bytes) < 1 || Number(f.bytes) > 32000000 || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256))
        throw new Error("演进归属负载无效");
} const { artifactId, ...body } = o; if (hash(JSON.stringify(body)) !== artifactId)
    throw new Error("演进归属摘要无效"); return raw as EvolutionArtifact; }
