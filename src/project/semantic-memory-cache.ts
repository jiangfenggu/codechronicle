/** 语义维护专属缓存：生产者/项目/提供器/协议/维度/输入hash共同绑定，旧E3不认领。 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { writeEvolution } from "./evolution-store";
import { evolutionExact } from "./evolution-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import { semSha } from "./semantic-memory-validation";
import type { SemanticMemoryInput } from "./semantic-memory-types";
export interface SemanticCacheVector {
    version: 1;
    producer: "semantic-memory-vector-v1";
    projectId: string;
    providerHash: string;
    protocolHash: string;
    dimensions: number;
    namespace: string;
    key: string;
    vector: number[];
}
export function semanticVectorNamespace(input: SemanticMemoryInput, dimensions: number) { return digest(["semantic-memory-vector-v1", input.projectId, input.request.providerHash, input.protocolHash, dimensions]); }
export function parseSemanticCacheVector(raw: unknown, input: SemanticMemoryInput): SemanticCacheVector {
    const o = evolutionExact(raw, "version,producer,projectId,providerHash,protocolHash,dimensions,namespace,key,vector");
    if (o.version !== 1 || o.producer !== "semantic-memory-vector-v1" || o.projectId !== input.projectId || o.providerHash !== input.request.providerHash || o.protocolHash !== input.protocolHash || !Number.isSafeInteger(o.dimensions) || Number(o.dimensions) < 1 || Number(o.dimensions) > 8192 || o.namespace !== semanticVectorNamespace(input, Number(o.dimensions)) || !semSha(o.key) || !Array.isArray(o.vector) || o.vector.length !== o.dimensions || o.vector.some(v => typeof v !== "number" || !Number.isFinite(v) || Math.abs(v) > 1e10) || !o.vector.some(v => v !== 0))
        throw new Error("语义维护缓存生产绑定/向量无效");
    return raw as SemanticCacheVector;
}
/** 原source缓存只读。cold/rebuild创建新一代，reuse复用实际相同输入；所有本次结果复制到本次专属目录。 */
export function semanticCacheAdapter(root: string, dir: string, input: SemanticMemoryInput, source: ReadonlyMap<string, SemanticCacheVector>, reserve?: (bytes: number) => void) {
    const rows: SemanticCacheVector[] = [];
    let dimensions: number | undefined;
    return { rows, control: { read: (key: string) => {
                if (input.request.cache.mode !== "reuse")
                    return null;
                const row = source.get(key);
                if (!row)
                    return null;
                parseSemanticCacheVector(row, input);
                return [...row.vector];
            }, write: (key: string, vector: readonly number[]) => {
                if (dimensions !== undefined && dimensions !== vector.length)
                    throw new Error("语义缓存维度变化");
                dimensions = vector.length;
                const row: SemanticCacheVector = { version: 1, producer: "semantic-memory-vector-v1", projectId: input.projectId, providerHash: input.request.providerHash, protocolHash: input.protocolHash, dimensions: vector.length, namespace: semanticVectorNamespace(input, vector.length), key, vector: [...vector] };
                parseSemanticCacheVector(row, input);
                reserve?.(Buffer.byteLength(JSON.stringify(row, null, 2)) + 1);
                const relative = `${dir}/cache/${row.namespace}/${key}.json`;
                fs.mkdirSync(safeJoin(root, `${dir}/cache/${row.namespace}`), { recursive: true });
                writeEvolution(root, relative, row, 1000000);
                rows.push(row);
            } } };
}
