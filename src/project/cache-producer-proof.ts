/** E3 固定生产器指纹；Java 对照：可复用的配置值对象计算，不探测远程工具。 */
import { hash } from "./paths";
import { parseEmbeddingConfig } from "./embedding-config";
import { projectIdentity } from "./identity";
import { CACHE_PRODUCER_VERSION, VECTOR_CACHE_PATH } from "./cache-manifest-store";
import type { CacheManifest } from "./cache-types";
import type { ProjectConfig, RagConfig } from "./types";

/**
 * 计算历史兼容的命名空间部分，生成和可重建性复核共用此处。
 * @param raw 原生 embedding 配置，必须能被当前固定协议解析。
 * @param scope 可选的原生项目作用域。
 * @returns 参与摘要的配置部分；调用方不应将其保存或输出。
 * @throws 未知或非法配置时拒绝。
 */
export function embeddingNamespaceParts(raw: NonNullable<RagConfig["embedding"]>, scope?: string): string[] {
  const config = parseEmbeddingConfig(raw), parts = [config.baseUrl, config.model, config.apiKeyEnv ?? ""];
  if (scope !== undefined) parts.push(scope);
  return parts;
}

/**
 * 计算模型命名空间、维度、编码和输入策略的精确生产配置摘要。
 * @param parts 已规范化的命名空间组成，不包含凭证值。
 * @param dimensions 实际已校验向量维度。
 * @returns 与 E1 历史 manifest 兼容的摘要。
 */
export function embeddingProductionHash(parts: string[], dimensions: number): string {
  return hash(JSON.stringify([CACHE_PRODUCER_VERSION, parts, dimensions, "float", "hash-only-input-v1"]));
}

export interface CacheRebuildProof {
  version: 1; producerVersion: "memory-embedding-json-v1"; configHash: string;
  vectorNamespace: string; key: string; dimensions: number;
  mode: "on-input-replay"; toolAvailability: "not-probed";
}

/**
 * 复核当前配置能进入原固定生成流程，不能把历史清单当成工具可用证明。
 * @param cfg 当前项目，必须有明确的 embedding 配置。
 * @param manifest 原有效清单；实际向量字节由存储边界另行核对。
 * @returns 仅含摘要的条件式重建证明，不保存输入正文或服务地址。
 * @throws 配置、作用域、命名空间或生产配置不匹配时拒绝移动。
 * @remarks Java 对照：确定性策略匹配；不执行网络、脚本或外部模型。
 */
export function proveCacheRebuild(cfg: ProjectConfig, manifest: CacheManifest): CacheRebuildProof {
  if (!cfg.rag?.embedding || manifest.projectId !== projectIdentity(cfg)) throw new Error("缓存可重建性缺少当前生产配置或项目身份不符");
  const file = manifest.files[0]!, parts = embeddingNamespaceParts(cfg.rag.embedding, `memory-v1:${manifest.projectId}`);
  const namespace = hash(JSON.stringify(parts)), configHash = embeddingProductionHash(parts, file.dimensions);
  if (VECTOR_CACHE_PATH.exec(file.path)?.[1] !== namespace || manifest.configHash !== configHash) throw new Error("缓存可重建性生产配置、命名空间或维度不匹配");
  return { version: 1, producerVersion: CACHE_PRODUCER_VERSION, configHash, vectorNamespace: namespace,
    key: file.key, dimensions: file.dimensions, mode: "on-input-replay", toolAvailability: "not-probed" };
}
