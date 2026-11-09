/**
 * 向量服务客户端与本地派生缓存。
 *
 * Java 对照：此模块相当于一个无状态的客户端服务加缓存适配器。async 函数返回 Promise，
 * 调用方通过 await 等待 I/O；它不自动创建 Java 式的独立业务线程。
 * 本模块只处理文本和向量，不负责判断知识是否审核通过；调用方必须先完成有效性门禁。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseEmbeddingConfig } from "./embedding-config";
import { withHttpClient, HttpTransportError } from "../ai/http";
import { atomicWrite, hash, validateOutput } from "./paths";
import type { RagConfig } from "./types";
import type { ProjectConfig } from "./types";
import type { CacheDependency } from "./cache-types";
import { cacheSettings } from "./cache-config";
import { assertCacheRoot, readCacheFile, writeCacheFile } from "./cache-storage";
import { recordNewMemoryCache } from "./cache-manifest-store";
import { embeddingNamespaceParts, embeddingProductionHash } from "./cache-producer-proof";
import { EmbeddingError, type EmbeddingExecutionControl, type EmbeddingUsage } from "./embedding-execution";
import { assertWritableStorage } from "./storage-compatibility";

/** 索引访问类型取出配置字段，NonNullable 去掉其中的 undefined，类似获得非空的配置 DTO 类型。 */
type Embedding = NonNullable<RagConfig["embedding"]>;

/**
 * 检查网络或磁盘返回的向量，拒绝零向量、无穷值以及过大的维度/分量。
 * @param value 未校验的数据。
 * @returns 类型谓词：true 分支中 TypeScript 可以把 value 当作 number[] 使用。
 */
function vector(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 8192 &&
    value.every((x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e10) && value.some((x) => x !== 0);
}

/**
 * 请求一批向量，并根据响应 index 恢复与输入相同的顺序。
 * @param ai 已校验的服务配置，凭证只从指定环境变量读取。
 * @param inputs 本批需要编码的文本。
 * @param signal 覆盖整次向量任务的取消信号，多个批次共享同一超时边界。
 * @returns 与 inputs 一一对应的向量。
 * @throws 认证缺失、网络失败、超时或响应非法时抛出脱敏错误；不自动回退其他服务。
 */
async function request(ai: Embedding, inputs: string[], signal: AbortSignal, positions: number[],
  control?: EmbeddingExecutionControl): Promise<number[][]> {
  const key = ai.apiKeyEnv ? process.env[ai.apiKeyEnv] : undefined;
  if (ai.apiKeyEnv && !key?.trim()) throw new EmbeddingError("向量密钥环境变量未设置或为空", "auth");
  signal.throwIfAborted();
  const body = JSON.stringify({ model: ai.model, input: inputs, encoding_format: "float" });
  const id = await control?.beforeRequest({ inputs: [...inputs], positions: [...positions], body });
  // 受控执行的来源核验可能较慢；网络超时从预算预留之后开始，取消仍贯穿核验。
  if (control) signal = AbortSignal.any([signal, AbortSignal.timeout(ai.timeoutMs)]);
  let httpStatus: number | null = null, usage: EmbeddingUsage | null = null;
  let result: number[][];
  try {
    signal.throwIfAborted();
    result = await withHttpClient(ai, async (send) => {
    const response = await send(`${ai.baseUrl}/embeddings`, { method: "POST", redirect: "error", signal,
      headers: { "Content-Type": "application/json", ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      body });
    httpStatus = response.status;
    if (!response.ok) { await response.body?.cancel(); throw new EmbeddingError(`向量 API 返回 HTTP ${response.status}`,
      response.status === 401 || response.status === 403 || response.status === 407 ? "auth" : "http", response.status); }
    if (!response.body) throw new EmbeddingError("向量 API 返回空响应");
    const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0;
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        size += part.value.length;
        if (size > 8000000) { await reader.cancel(); throw new EmbeddingError("向量 API 响应超过限制"); }
        chunks.push(part.value);
      }
    } finally { reader.releaseLock(); }
    let raw: unknown;
    try { raw = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new EmbeddingError("向量 API 未返回有效 JSON"); }
    const rawUsage = (raw as { usage?: { prompt_tokens?: unknown; total_tokens?: unknown } } | null)?.usage;
    const token = (value: unknown): number | null => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null;
    if (rawUsage && typeof rawUsage === "object") {
      const promptTokens = token(rawUsage.prompt_tokens), totalTokens = token(rawUsage.total_tokens);
      if ((promptTokens !== null || totalTokens !== null) && (promptTokens === null || totalTokens === null || totalTokens >= promptTokens)) usage = { promptTokens, totalTokens };
    }
    const data = (raw as { data?: unknown } | null)?.data;
    if (!Array.isArray(data) || data.length !== inputs.length) throw new EmbeddingError("向量 API 数量不匹配");
    const result: number[][] = new Array(inputs.length);
    for (const item of data) {
      if (!item || !Number.isInteger(item.index) || item.index < 0 || item.index >= inputs.length ||
        result[item.index] !== undefined || !vector(item.embedding)) throw new EmbeddingError("向量 API 格式无效");
      result[item.index] = item.embedding;
    }
    if (result.some(item => item.length !== result[0]!.length)) throw new EmbeddingError("向量 API 批内维度不一致");
    return result;
    });
  } catch (e) {
    const error = signal.aborted ? new EmbeddingError(control?.signal?.aborted ? "向量 API 调用已取消" : "向量 API 调用超时",
      control?.signal?.aborted ? "cancelled" : "timeout") : e instanceof EmbeddingError || e instanceof HttpTransportError ? e :
      new EmbeddingError("向量 API 连接失败，请检查网络、认证和协议", "network");
    if (id !== undefined) control!.afterRequest(id, { status: "failed", httpStatus, usage,
      error: error instanceof EmbeddingError ? error.category : "transport" });
    throw error;
  }
  if (id !== undefined) control!.afterRequest(id, { status: "completed", httpStatus, usage, error: null });
  return result;
}

/**
 * 优先读取内容哈希缓存，只为缺失文本调用向量 API。
 *
 * 缓存仅保存向量和输入摘要，不保存正文、凭证或服务地址。缓存是可重建的派生材料，
 * 不能代替原生账本的审核、证据或作用域检查。
 *
 * @param ai 服务配置；端点、模型和凭证环境变量名共同隔离缓存。
 * @param output 项目输出目录，缓存写入其 rag/vectors 子目录。
 * @param inputs 本次需要的文本，返回顺序与此数组一致。
 * @param cacheScope 可选的额外隔离标识；K/X 使用稳定项目身份，省略时兼容原有源码缓存路径。
 * @param ownership 可选原生 K/X 生产上下文；独立开关开启时只登记本次新文件，不认领历史命中。
 * @param control 内部受控执行：逐批核验、持久预留、取消与脱敏回执；普通调用省略时保持原行为。
 * @returns 所有向量及本次从磁盘命中的缓存数量。
 * @throws 请求失败或模型维度变化时抛错，不静默退回关键词排序。
 */
export async function embedTexts(ai: Embedding, output: string, inputs: string[], cacheScope?: string,
  ownership?: { cfg: ProjectConfig; dependencies: CacheDependency[][] }, control?: EmbeddingExecutionControl): Promise<{ vectors: number[][]; cacheHits: number; cacheFiles: string[] }> {
  assertWritableStorage(output, ownership?.cfg.projectId);
  control?.signal?.throwIfAborted();
  const config = parseEmbeddingConfig(ai);
  const namespaceParts = embeddingNamespaceParts(config, cacheScope);
  const namespace = hash(JSON.stringify(namespaceParts));
  const managed = ownership !== undefined && cacheSettings(ownership.cfg).enabled;
  if (managed && (path.resolve(ownership.cfg.output) !== path.resolve(output) || ownership.dependencies.length !== inputs.length)) {
    throw new Error("向量缓存生产上下文与实际输出不符");
  }
  if (managed) { assertCacheRoot(output); validateOutput(ownership.cfg.root, output); }
  const cacheFiles = inputs.map(input => `rag/vectors/${namespace}/${hash(input)}.json`);
  const files = inputs.map((input) => path.join(output, "rag", "vectors", namespace, `${hash(input)}.json`));
  const existed = managed ? files.map(file => { try { fs.lstatSync(file); return true; } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; return false;
  } }) : files.map(() => false);
  const result: number[][] = new Array(inputs.length); let cacheHits = 0;
  for (let i = 0; i < inputs.length; i++) {
    if(control?.cache){const cached=control.cache.read(hash(inputs[i]!));if(cached!==null){if(!vector(cached))throw new EmbeddingError("独立缓存向量无效");result[i]=cached;cacheHits++;}continue;}
    try {
      const raw = JSON.parse(managed ? readCacheFile(output, cacheFiles[i]!, 1000000).bytes.toString("utf8") : fs.readFileSync(files[i]!, "utf8"));
      if (raw.hash === hash(inputs[i]!) && vector(raw.vector)) { result[i] = raw.vector; cacheHits++; }
    } catch { /* 派生缓存缺失或损坏可重新请求；人工账本损坏则由账本层明确报错。 */ }
  }
  const controller = new AbortController(); const timer = control ? undefined : setTimeout(() => controller.abort(), config.timeoutMs);
  const signal = control?.signal ? AbortSignal.any([controller.signal, control.signal]) : controller.signal;
  try {
    const pending = inputs.map((_, i) => i).filter((i) => result[i] === undefined);
    for (let start = 0; start < pending.length; start += 16) {
      const batch = pending.slice(start, start + 16);
      const vectors = await request(config, batch.map((i) => inputs[i]!), signal, batch, control);
      for (let j = 0; j < batch.length; j++) result[batch[j]!] = vectors[j]!;
    }
    const dimensions = result[0]?.length;
    signal.throwIfAborted();
    if (result.some((v) => v.length !== dimensions)) throw new EmbeddingError("向量维度不一致，请清理缓存并检查模型版本");
    if(control?.cache){const keys=new Set<string>(),records:{key:string;position:number;positions:number[]}[]=[];for(let i=0;i<inputs.length;i++){const key=hash(inputs[i]!);if(keys.has(key))continue;const positions=inputs.map((text,j)=>text===inputs[i]?j:-1).filter(j=>j>=0);if(positions.some(j=>JSON.stringify(result[j])!==JSON.stringify(result[i])))throw new EmbeddingError("重复输入向量不一致");records.push({key,position:i,positions});keys.add(key);}for(const record of records)control.cache.write(record.key,result[record.position]!,record.positions);return {vectors:result,cacheHits,cacheFiles:[]};}
    const written = new Set<string>();
    assertWritableStorage(output, ownership?.cfg.projectId);
    for (const i of pending) {
      const relative = cacheFiles[i]!;
      if (managed && written.has(relative)) continue;
      const bytes = JSON.stringify({ hash: hash(inputs[i]!), vector: result[i] });
      if (managed) {
        const identical = inputs.map((input, position) => input === inputs[i] ? position : -1).filter(position => position >= 0);
        if (identical.some(position => JSON.stringify(result[position]) !== JSON.stringify(result[i]))) throw new EmbeddingError("重复输入向量不一致，不能登记缓存所有权");
        writeCacheFile(output, relative, bytes);
        if (!identical.some(position => existed[position])) {
          recordNewMemoryCache(ownership.cfg, relative,
            embeddingProductionHash(namespaceParts, dimensions!),
            identical.flatMap(position => ownership.dependencies[position]!));
        }
      } else atomicWrite(files[i]!, bytes);
      written.add(relative);
    }
    return { vectors: result, cacheHits, cacheFiles };
  } finally { if (timer) clearTimeout(timer); }
}

/**
 * 计算两个已校验非零向量的余弦相似度，不修改输入。
 * @param a 查询向量。
 * @param b 条目向量，必须与查询来自相同模型及维度。
 * @returns 方向相似度；分数只用于检索，不能证明知识正确或经验适用。
 * @throws 两个向量维度不一致时抛错。
 */
export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) throw new Error("向量维度不一致");
  let dot = 0; let aa = 0; let bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i]! * b[i]!; aa += a[i]! ** 2; bb += b[i]! ** 2; }
  return dot / Math.sqrt(aa * bb);
}
