/** E1 固定生产器的所有权清单；Java 对照：严格 Repository，不认领历史缓存或加载可执行插件。 */
import { hash, validateOutput } from "./paths";
import { parseProjectId, projectIdentity } from "./identity";
import { cacheSettings } from "./cache-config";
import { readCacheFile, writeCacheFile } from "./cache-storage";
import type { ProjectConfig } from "./types";
import type { CacheDependency, CacheManifest } from "./cache-types";
export const CACHE_PRODUCER = "native-memory-embedding-json";
export const CACHE_PRODUCER_VERSION = "memory-embedding-json-v1";
export const VECTOR_CACHE_PATH = /^rag\/vectors\/([a-f0-9]{64})\/([a-f0-9]{64})\.json$/;
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const object = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) {
    throw new Error("缓存清单对象含未知字段或格式无效");
  }
  return value as Record<string, unknown>;
};
const ownershipId = (projectId: string, configHash: string, sourcePath: string): string =>
  hash(JSON.stringify([projectId, CACHE_PRODUCER, CACHE_PRODUCER_VERSION, configHash, sourcePath]));

/**
 * 严格解析单文件所有权清单，并重算内容与命名空间摘要。
 * @param raw 有界 JSON 读取后的原值。
 * @returns 完整校验过的值对象，字段不会被自动修正。
 * @throws 生产器、路径、身份、摘要、容量或依赖格式错误时拒绝。
 */
export function parseCacheManifest(raw: unknown): CacheManifest {
  const value = object(raw, ["version", "projectId", "namespace", "producer", "producerVersion", "configHash", "files", "dependencies", "generation"]);
  if (value.version !== 1 || value.producer !== CACHE_PRODUCER || value.producerVersion !== CACHE_PRODUCER_VERSION ||
    !digest(value.configHash) || !digest(value.namespace) || !Array.isArray(value.files) || value.files.length !== 1 ||
    !Array.isArray(value.dependencies) || !value.dependencies.length || value.dependencies.length > 2001) throw new Error("缓存清单版本或生产器无效");
  const projectId = parseProjectId(value.projectId);
  if (!projectId) throw new Error("缓存清单缺少项目身份");
  const file = object(value.files[0], ["path", "hash", "bytes", "mediaType", "key", "dimensions"]);
  if (typeof file.path !== "string" || !VECTOR_CACHE_PATH.test(file.path) || !digest(file.hash) || !digest(file.key) ||
    file.key !== VECTOR_CACHE_PATH.exec(file.path)![2] || file.mediaType !== "application/json" ||
    !Number.isSafeInteger(file.bytes) || (file.bytes as number) < 1 || (file.bytes as number) > 1000000 ||
    !Number.isSafeInteger(file.dimensions) || (file.dimensions as number) < 1 || (file.dimensions as number) > 8192) throw new Error("缓存清单文件无效");
  const dependencyKeys = new Set<string>();
  for (const rawDependency of value.dependencies) {
    const dependency = object(rawDependency, ["kind", "reference", "hash"]);
    if (!digest(dependency.hash) || dependency.hash !== file.key ||
      (dependency.kind === "query" ? dependency.reference !== null : dependency.kind !== "memory-revision" ||
        typeof dependency.reference !== "string" || !/^[KX]:[a-f0-9]{24}:[1-9]\d{0,5}$/.test(dependency.reference))) throw new Error("缓存依赖身份无效");
    const key = JSON.stringify(dependency); if (dependencyKeys.has(key)) throw new Error("缓存依赖重复"); dependencyKeys.add(key);
  }
  const generation = object(value.generation, ["hash", "createdAt"]);
  if (generation.hash !== hash(JSON.stringify([value.files, value.dependencies])) || typeof generation.createdAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(generation.createdAt) || !Number.isFinite(Date.parse(generation.createdAt)) ||
    value.namespace !== ownershipId(projectId, value.configHash, file.path)) throw new Error("缓存清单摘要不一致");
  return value as unknown as CacheManifest;
}

/**
 * 为已产生的新缓存保存单文件 manifest；调用方须证明本次未命中历史文件。
 * @param cfg 显式启用缓存治理的项目配置。
 * @param relative 本生产器本次写入的明确向量路径。
 * @param configHash 向量协议、模型、维度、输入策略的行为摘要，不含凭证值。
 * @param dependencies 本输入对应的问题或完整 K/X 修订与文本摘要。
 * @returns 保存的 manifest 路径；关闭时不访问磁盘。
 * @throws 清单冲突、目标内容、路径或身份不符时拒绝，不覆盖旧清单。
 */
export function recordNewMemoryCache(cfg: ProjectConfig, relative: string, configHash: string, dependencies: CacheDependency[]): string | undefined {
  if (!cacheSettings(cfg).enabled) return undefined;
  validateOutput(cfg.root, cfg.output);
  const source = readCacheFile(cfg.output, relative, 1000000);
  const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes)) as Record<string, unknown>;
  if (typeof raw.hash !== "string" || !Array.isArray(raw.vector)) throw new Error("新缓存向量格式无效");
  const projectId = projectIdentity(cfg);
  const files: CacheManifest["files"] = [{ path: relative, hash: source.hash, bytes: source.bytes.length,
    mediaType: "application/json", key: raw.hash, dimensions: raw.vector.length }];
  const unique = [...new Map(dependencies.map(dependency => [JSON.stringify(dependency), dependency])).values()];
  const manifest = parseCacheManifest({ version: 1, projectId, producer: CACHE_PRODUCER, producerVersion: CACHE_PRODUCER_VERSION,
    namespace: ownershipId(projectId, configHash, relative), configHash, files, dependencies: unique,
    generation: { hash: hash(JSON.stringify([files, unique])), createdAt: new Date().toISOString() } });
  if (!validManagedVector(manifest, source.bytes)) throw new Error("新缓存向量内容无效");
  const target = `rag/cache-manifests/${manifest.namespace}.json`;
  try {
    const old = parseCacheManifest(JSON.parse(readCacheFile(cfg.output, target, 1000000).bytes.toString("utf8")));
    if (old.files[0]!.hash !== source.hash || old.generation.hash !== manifest.generation.hash) throw new Error("缓存所有权清单冲突");
    return target;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  writeCacheFile(cfg.output, target, JSON.stringify(manifest, null, 2)); return target;
}

/**
 * 复核 manifest 所有文件的实际向量格式和摘要，来源不符不能成为 managed。
 * @param manifest 已严格解析的单文件清单。
 * @param bytes 当前普通文件原字节。
 * @returns 所有摘要、容量、键与向量维度相符时为 true。
 * @remarks Java 对照：DTO 与实际 Blob 的一致性校验，不执行重建或网络请求。
 */
export function validManagedVector(manifest: CacheManifest, bytes: Buffer): boolean {
  const file = manifest.files[0]!;
  if (file.hash !== hash(bytes) || file.bytes !== bytes.length) return false;
  try {
    const value = object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)), ["hash", "vector"]);
    return value.hash === file.key && Array.isArray(value.vector) && value.vector.length === file.dimensions &&
      value.vector.every(number => typeof number === "number" && Number.isFinite(number) && Math.abs(number) <= 1e10) &&
      value.vector.some(number => number !== 0);
  } catch { return false; }
}
