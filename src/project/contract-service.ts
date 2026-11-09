/**
 * 契约应用服务：只读索引 → 显式选择 → 固定 worker → 来源校验 → 当前性复核 → 不可变发布。
 * inspect 只读缓存；缺失/过期不自动解析，不调用模型/接口/业务构建，也不修改 K/X。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ExecError, runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { safeJoin, withProjectLock } from "./paths";
import { loadMaintenanceIndex } from "./maintenance-index";
import { assertIndexedBaseline } from "./baseline";
import { contractInput } from "./contract-input";
import { parseContractConfig } from "./contract-config";
import { parseStoredContractGraph } from "./contract-validation";
import { semanticEnvironment } from "./semantic-tools";
import { readContractFile, loadContractBundle, saveContractBundle, publishContractPointer, writeContractFile } from "./contract-store";
import type { ProjectConfig,ProjectIndex } from "./types";
import type { ContractGraph, ContractInput } from "./contract-types";
import { hasJavaMessages, buildCombinedJavaContracts, combinedMessageContractStatus, combinedJavaToolCurrent, scopeMessageGraph } from "./contract-message";
import { hasJavaContracts, buildJavaHttp, combinedContractStatus, javaHttpToolCurrent } from "./contract-java";
/** 只枚举当前基线的有界尝试记录，不读取半写正文，也不把缺 manifest 当作不存在的操作。 */
function inspectAttempts(cfg: ProjectConfig, input: ContractInput) {
  const root = safeJoin(cfg.output, `contracts/${input.basisHash}`), attempts: {
    id: string;
    status: string;
  }[] = [];
  if (!fs.existsSync(root))
    return attempts;
  const handle = fs.opendirSync(root);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/.test(entry.name) || attempts.length >= 1000)
        throw new Error("契约尝试目录无效或超限");
      const directory = `contracts/${input.basisHash}/${entry.name}`, start = readContractFile(cfg.output, `${directory}/start.json`, 16000).value as Record<string, unknown>;
      if (!start || Object.keys(start).sort().join(",") !== "basisHash,kind,projectId,version" || start.version !== 1 || start.kind !== "contract-attempt" || start.basisHash !== input.basisHash || start.projectId !== input.projectId)
        throw new Error("契约尝试绑定无效");
      let status = "incomplete";
      if (fs.existsSync(safeJoin(cfg.output, `${directory}/failure.json`))) {
        const failure = readContractFile(cfg.output, `${directory}/failure.json`, 16000).value as Record<string, unknown>;
        if (!failure || Object.keys(failure).sort().join(",") !== "basisHash,error,kind,projectId,status,version" || failure.version !== 1 || failure.kind !== "contract-failure" || failure.basisHash !== input.basisHash || failure.projectId !== input.projectId ||
          !["failed", "timeout", "interrupted"].includes(String(failure.status)) || failure.error !== "contract-build-incomplete")
          throw new Error("契约失败记录无效");
        status = String(failure.status);
      }
      else if (fs.existsSync(safeJoin(cfg.output, `${directory}/manifest.json`)))
        status = "published-artifact";
      attempts.push({ id: entry.name, status });
    }
  }
  finally {
    handle.closeSync();
  }
  return attempts;
}
function readCurrent(cfg: ProjectConfig, input: ContractInput,index:ProjectIndex) {
  let pointerExists = false;
  try {
    const pointer = readContractFile(cfg.output, "contracts/last-attempt.json", 16000).value as {
      basisHash: string;
      relative: string;
      sha256: string;
    };
    pointerExists = true;
    if (!pointer || Object.keys(pointer).sort().join(",") !== "basisHash,relative,sha256" || !/^[a-f0-9]{64}$/.test(pointer.basisHash) || !/^[a-f0-9]{64}$/.test(pointer.sha256))
      throw new Error("contract-pointer");
    if (pointer.basisHash !== input.basisHash)
      return { status: "stale" as const, graph: null };
    const bundle = loadContractBundle(cfg.output, pointer.relative, pointer.sha256);
    if (bundle.failed)
      throw new Error("contract-attempt-failed");
    return { status: "current" as const, graph: parseStoredContractGraph(bundle.graph, input,index) };
  }
  catch (error) {
    return { status: !pointerExists && (error as NodeJS.ErrnoException).code === "ENOENT" ? "not-built" as const : "invalid" as const, graph: null };
  }
}
/**
 * 只读诊断契约结果；真实源码过期返回 stale，不重写索引。scope 只过滤展示，不扩大资格。
 * @param cfg 明确项目配置，允许关闭 contracts 后查看 disabled 状态。
 * @param scope 可选显式服务 ID。
 * @returns 缓存当前性、声明图和本基线失败尝试；不会启动 worker 或模型。
 * @throws 原生索引无效、范围未声明或尝试记录损坏时拒绝；源码过期返回 stale。
 */
export async function inspectContracts(cfg: ProjectConfig, scope?: string) {
  const config = parseContractConfig(cfg.contracts);
  if (!config?.enabled)
    return { status: "disabled", graph: null };
  if (scope !== undefined && !config.services.some(service => service.id === scope))
    throw new Error("contract-inspect scope 必须为已声明服务 ID");
  const index = await loadMaintenanceIndex(cfg, { verifyLive: false }), input = contractInput(index, cfg), attempts = inspectAttempts(cfg, input);
  try {
    await assertIndexedBaseline(index, cfg);
  }
  catch {
    return { status: "stale", graph: null, attempts };
  }
  const result = { ...readCurrent(cfg, input,index), attempts };
  // 缓存读取本身也有时间窗口；不能只在读文件前核验一次原生基线。
  try {
    await assertIndexedBaseline(index, cfg);
    if (contractInput(index, cfg).basisHash !== input.basisHash)
      return { status: "stale", graph: null, attempts };
  }
  catch {
    return { status: "stale", graph: null, attempts };
  }
  if (!result.graph || !scope)
    return result;
  const operations = result.graph.operations.filter(item => item.serviceId === scope), schemas = result.graph.schemas.filter(item => item.serviceId === scope), ids = new Set([...operations, ...schemas].map(item => item.id));
  const http=result.graph.http, messages=result.graph.messages;
  const endpoints=http?.endpoints.filter(item=>item.serviceId===scope),httpIds=new Set(endpoints?.map(item=>item.id));
  return { ...result, graph: { ...result.graph, operations, schemas, relations: result.graph.relations.filter(item => ids.has(item.from) && ids.has(item.to)), coverage: result.graph.coverage.filter(item => item.serviceId === scope), services: result.graph.services.filter(item => item.id === scope),
    ...(messages ? { messages: scopeMessageGraph(messages, scope) } : {}),
    ...(http?{http:{...http,facts:http.facts.filter(item=>item.serviceId===scope),endpoints:endpoints!,coverage:http.coverage.filter(row=>row.serviceId===scope),
      relations:http.relations.filter(item=>httpIds.has(item.client)&&httpIds.has(item.provider)),unresolved:http.unresolved.filter(item=>httpIds.has(item.client)).map(item=>({...item,candidates:item.candidates.filter(id=>httpIds.has(id))}))}}:{}) } };
}
/**
 * 显式解析构建。每次失败尝试独立留存，完整 current 缓存可复用；partial 显式 build 可重试。
 * @param cfg 固定项目配置和 contracts 预算；必需现存的、仍与源码一致的索引。
 * @param hooks 仅内部取消与故障点，不接受配置/HTTP 注入任意函数。
 * @returns current 图和是否复用；生成、审查和业务测试不在本流程内。
 * @throws 来源/工具/预算/发布核验失败时抛错；未完成尝试留在独立目录，不重放。
 */
export async function buildContracts(cfg: ProjectConfig, hooks: {
  signal?: AbortSignal;
  beforePublish?: () => void | Promise<void>;
  beforeWorker?: () => void | Promise<void>;
  afterSave?: () => void | Promise<void>;
  beforeJava?:()=>void|Promise<void>;
  javaTimeoutMs?:number;
  workerTimeoutMs?: number;
} = {}) {
  if (!parseContractConfig(cfg.contracts)?.enabled)
    throw new Error("contract-build 需要显式 contracts.enabled");
  const signal = hooks.signal ?? taskSignal();
  signal?.throwIfAborted();
  if (hooks.workerTimeoutMs !== undefined && (!Number.isSafeInteger(hooks.workerTimeoutMs) || hooks.workerTimeoutMs < 1 || hooks.workerTimeoutMs > cfg.contracts!.timeoutMs))
    throw new Error("内部契约测试超时只能缩短");
  if(hooks.javaTimeoutMs!==undefined&&(!Number.isSafeInteger(hooks.javaTimeoutMs)||hooks.javaTimeoutMs<1||hooks.javaTimeoutMs>cfg.contracts!.timeoutMs))throw new Error("Java 契约测试超时只能缩短");
  // 缺索引时先只读失败，不因取得锁而创建空 output。锁内再核验，防止等待期间基线变化。
  const index = await loadMaintenanceIndex(cfg);
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const input = contractInput(index, cfg), cached = readCurrent(cfg, input,index);
    if (cached.graph?.status === "complete"&&(cached.graph.messages ? await combinedJavaToolCurrent(cached.graph.messages,index,input,signal) : !cached.graph.http||await javaHttpToolCurrent(cached.graph.http,index,input,signal))) {
      await assertIndexedBaseline(index, cfg);
      signal?.throwIfAborted();
      if (contractInput(index, cfg).basisHash !== input.basisHash)
        throw new Error("契约缓存复用前配置或依赖变化");
      return { graph: cached.graph, reused: true };
    }
    const directory = `contracts/${input.basisHash}/${randomUUID()}`;
    writeContractFile(cfg.output, `${directory}/start.json`, { version: 1, kind: "contract-attempt", projectId: input.projectId, basisHash: input.basisHash }, 16000);
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "contract-spec-worker-"));
    try {
      await hooks.beforeWorker?.();
      signal?.throwIfAborted();
      const stdin = JSON.stringify(input);
      if (Buffer.byteLength(stdin) > Math.min(256000000, input.config.maxInputBytes * 6 + 4000000))
        throw new Error("contract-input-wire-budget");
      const started=performance.now();
      const result = await runExpect(process.execPath, ["--max-old-space-size=256", path.join(__dirname, "contract-worker.js")], [0], {
        cwd: scratch, env: semanticEnvironment(scratch), envMode: "replace", signal, stdin, timeoutMs: hooks.workerTimeoutMs ?? input.config.timeoutMs, maxBuffer: input.config.maxOutputBytes + 1, maxStderrBytes: 16000, strictUtf8: true
      });
      const graph: ContractGraph = parseStoredContractGraph(JSON.parse(result.stdout), input);
      if (hasJavaMessages(input)) {
        await hooks.beforeJava?.(); signal?.throwIfAborted();
        const combined = await buildCombinedJavaContracts(index, input, graph, signal, Math.min(hooks.javaTimeoutMs ?? input.config.timeoutMs, input.config.timeoutMs - (performance.now() - started)));
        graph.http = combined.http; graph.messages = combined.messages; graph.version = 3;
        graph.limitations = graph.limitations.filter(value => !["specification-declarations-only", "client-symbol-binding-not-implemented", "message-channel-binding-not-implemented", "declared-services-without-specifications", "complete-means-selected-specification-subset-only"].includes(value));
        graph.limitations.push("specifications-remain-declared", "message-links-require-explicit-map-and-static-sources", "complete-means-selected-supported-subsets-only");
        graph.status = combinedMessageContractStatus(graph, input, combined);
        parseStoredContractGraph(graph, input, index);
      } else if(hasJavaContracts(input)){
        await hooks.beforeJava?.();signal?.throwIfAborted();
        graph.http=await buildJavaHttp(index,input,graph,signal,Math.min(hooks.javaTimeoutMs??input.config.timeoutMs,input.config.timeoutMs-(performance.now()-started)));graph.version=2;
        graph.limitations=graph.limitations.filter(value=>!["specification-declarations-only","client-symbol-binding-not-implemented","declared-services-without-specifications","complete-means-selected-specification-subset-only"].includes(value));
        graph.limitations.push("specifications-remain-declared","http-links-require-explicit-map-and-unique-static-source","complete-means-selected-supported-subsets-only");
        graph.status=combinedContractStatus(graph,input,graph.http);
        parseStoredContractGraph(graph,input,index);
      }
      await hooks.beforePublish?.();
      signal?.throwIfAborted();
      await assertIndexedBaseline(index, cfg);
      if (contractInput(index, cfg).basisHash !== input.basisHash)
        throw new Error("契约配置或依赖在解析期间变化");
      const saved = saveContractBundle(cfg.output, directory, graph);
      await hooks.afterSave?.();
      await assertIndexedBaseline(index, cfg);
      signal?.throwIfAborted();
      if (contractInput(index, cfg).basisHash !== input.basisHash)
        throw new Error("契约发布期间配置变化");
      publishContractPointer(cfg.output, graph, saved);
      return { graph, reused: false };
    }
    catch (error) {
      try {
        writeContractFile(cfg.output, `${directory}/failure.json`, { version: 1, kind: "contract-failure", projectId: input.projectId, basisHash: input.basisHash,
          status: signal?.aborted ? "interrupted" : error instanceof ExecError && error.reason === "timeout" ? "timeout" : "failed", error: "contract-build-incomplete" }, 16000);
      }
      catch { /* 磁盘故障保留 start 和已写负载。 */ }
      throw error;
    }
    finally {
      try {
        fs.rmdirSync(scratch);
      }
      catch { /* 只删除本次空助手目录，异常文件留存。 */ }
    }
  });
}
