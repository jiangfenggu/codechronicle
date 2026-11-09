/**
 * 原生向量写入和退役保护共用同一命名空间身份算法。
 * 仅计算固定配置摘要，不读取凭证环境变量、不连接服务，也不打开/迁移数据库。
 */
import { parseEmbeddingConfig } from "./embedding-config";
import { hash } from "./paths";
import { VECTOR_V2_PRODUCER, vectorV2Namespace } from "./vector-v2";
import type { ProjectConfig } from "./types";

export const VECTOR_VERSION = "sqlite-float32-cosine-v1";

/** v1保留旧根路径/端点/模型/env名字的计算，旧库不会因为新增治理规则改变namespace。 */
export function legacySourceVectorNamespace(cfg: ProjectConfig): string {
    const embedding = parseEmbeddingConfig(cfg.rag?.embedding);
    return hash(JSON.stringify([VECTOR_VERSION, cfg.root, embedding.baseUrl, embedding.model, embedding.apiKeyEnv ?? ""]));
}

/**
 * v2身份使用原生projectId和完整规范化embedding配置，返回可写入回执的摘要。
 * apiKeyEnv只表示配置中的变量名，绝不取值；缺配置/身份时拒绝，不把全部namespace视作历史。
 */
export function sourceVectorIdentity(cfg: ProjectConfig, projectId: string) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(projectId) || cfg.projectId !== undefined && cfg.projectId !== projectId) throw new Error("source-vector-project-identity");
    const configHash = hash(JSON.stringify([VECTOR_V2_PRODUCER, parseEmbeddingConfig(cfg.rag?.embedding)]));
    return { version: 1 as const, producer: VECTOR_V2_PRODUCER as typeof VECTOR_V2_PRODUCER, projectId, configHash, namespace: vectorV2Namespace(projectId, configHash) };
}

/** 保存的新查询回执只陈述使用了哪个固定namespace/generation，不代表namespace永久有效。 */
export interface SourceVectorReceipt {
    version: 1;
    producer: typeof VECTOR_V2_PRODUCER;
    projectId: string;
    configHash: string;
    namespace: string;
    generation: string;
}
export function parseSourceVectorReceipt(raw: unknown): SourceVectorReceipt {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "configHash,generation,namespace,producer,projectId,version") throw new Error("source-vector-receipt-shape");
    const value = raw as SourceVectorReceipt;
    if (value.version !== 1 || value.producer !== VECTOR_V2_PRODUCER || typeof value.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) ||
        ![value.configHash, value.generation, value.namespace].every(v => typeof v === "string" && /^[a-f0-9]{64}$/.test(v)) || value.namespace !== vectorV2Namespace(value.projectId, value.configHash)) throw new Error("source-vector-receipt-identity");
    return value;
}
