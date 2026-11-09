/**
 * 只读环境诊断：默认不启动子进程、模型或服务，显式 probe 才调用固定版本/status 接口。
 * Java 类比：Application Service 汇总多个只读检查器，unknown/未探测结果不压成一个成功布尔值。
 */
import * as fs from "node:fs";
import { Git } from "../git";
import { taskSignal } from "../cancellation";
import { assertCacheRoot } from "./cache-storage";
import { projectIdentity } from "./identity";
import { inspectStorageCompatibility } from "./storage-compatibility";
import { inspectDoctorFormats } from "./doctor-formats";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { SemanticToolError } from "./semantic-process";
import { TencentKnowledgeProvider } from "./external/tencent";
import { KnowledgeServiceError } from "./external/http";
import { hash, safeJoin, validateOutput } from "./paths";
import type { ProjectConfig } from "./types";
import type { DoctorCheck, DoctorOptions, DoctorReport } from "./doctor-types";

/**
 * 检查本机与当前项目；不会修复、安装、索引、读取/输出凭证值或运行 validation 命令。
 * @param cfg 已解析的操作者配置。
 * @param options 仅允许两类明确 probe 标志，缺省全部关闭。
 * @returns JSON 可序列化报告，正常未探测不冒充就绪，失败保留原因。
 */
export async function diagnoseProject(cfg: ProjectConfig, options: DoctorOptions = {}): Promise<DoctorReport> {
  if (!options || typeof options !== "object" || Array.isArray(options) || Object.keys(options).some(key => !["probeTools", "probeServices"].includes(key)) ||
    Object.values(options).some(value => typeof value !== "boolean")) throw new Error("doctor 只接受显式工具或服务探测开关");
  taskSignal()?.throwIfAborted();
  const configHash = hash(JSON.stringify(cfg));
  const checks: DoctorCheck[] = [], tools: DoctorCheck[] = [], services: DoctorCheck[] = [];
  let projectId: string | null = null, safeOutput = false;
  try { validateOutput(cfg.root, cfg.output); assertCacheRoot(cfg.output); safeOutput = true; checks.push({ id: "output-boundary", status: "ok", reason: "separate-output-verified" }); }
  catch { checks.push({ id: "output-boundary", status: "invalid", reason: "output-path-invalid" }); }
  if (safeOutput) {
    try { projectId = projectIdentity(cfg); checks.push({ id: "project-identity", status: "ok", reason: "identity-readable-not-created" }); }
    catch { checks.push({ id: "project-identity", status: "invalid", reason: "identity-invalid" }); }
    for (const relative of [".project.lock", "service-jobs/.service.lock"]) {
      try {
        fs.lstatSync(safeJoin(cfg.output, relative));
        checks.push({ id: `lock:${relative}`, status: "not-probed", reason: "lock-present-owner-not-probed" });
      } catch (error) {
        checks.push({ id: `lock:${relative}`, status: (error as NodeJS.ErrnoException).code === "ENOENT" ? "ok" : "invalid",
          reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "lock-absent" : "lock-path-invalid" });
      }
    }
  }
  const compatibility = inspectStorageCompatibility(cfg.output, cfg.projectId);
  const formats = safeOutput ? inspectDoctorFormats(cfg, projectId) : { rows: [], filesRead: 0, bytesRead: 0 };
  const active = cfg.semanticAnalysis?.enabled ? SEMANTIC_PROVIDERS.filter(entry => cfg.semanticAnalysis!.providers.includes(entry.language)) : [];
  let toolProbes = 0, assetStatusProbes = 0;
  tools.push({ id: "git", status: "not-probed", reason: "explicit-tool-probe-required" });
  for (const entry of active) {
    try {
      entry.helperHash(cfg.semanticAnalysis!);
      tools.push({ id: entry.language, status: "not-probed", reason: "helper-present-runtime-not-probed" });
    } catch { tools.push({ id: entry.language, status: "unavailable", reason: "fixed-helper-missing-or-invalid" }); }
  }
  if (options.probeTools) {
    taskSignal()?.throwIfAborted(); toolProbes++;
    try { tools[0] = { id: "git", status: "ok", reason: "version-probe-only", version: await new Git(cfg.gitExe, 5000).version() }; }
    catch { taskSignal()?.throwIfAborted(); tools[0] = { id: "git", status: "unavailable", reason: "git-version-probe-failed" }; }
    for (const entry of active) {
      const row = tools.find(row => row.id === entry.language)!;
      if (row.status === "unavailable") continue;
      taskSignal()?.throwIfAborted(); toolProbes++;
      try { const result = await entry.probe(cfg.semanticAnalysis!, { action: "probe" }); row.status = "ok"; row.reason = "helper-handshake-only"; row.version = result.tool.runtimeVersion; }
      catch (error) { taskSignal()?.throwIfAborted(); row.status = "unavailable"; row.reason = error instanceof SemanticToolError ? `tool-${error.category}` : "tool-probe-failed"; }
    }
  }
  const models = [...Object.values(cfg.models ?? {}), ...(cfg.ai ? [cfg.ai] : [])];
  if (models.length) services.push({ id: "generation", status: options.probeServices ? "unsupported" : "not-probed", reason: "no-status-adapter-generation-not-called" });
  if (cfg.rag?.embedding) services.push({ id: "embedding", status: options.probeServices ? "unsupported" : "not-probed", reason: "no-status-adapter-embedding-not-called" });
  for (const service of (cfg.knowledgeServices ?? []).filter(service => service.enabled)) {
    let failed = false;
    for (const asset of service.assets) {
      taskSignal()?.throwIfAborted();
      const row: DoctorCheck = { id: `knowledge:${service.id}:${asset.id}`, status: "not-probed", reason: "explicit-service-probe-required" };
      services.push(row);
      if (!options.probeServices) continue;
      if (failed) { row.reason = "prior-asset-probe-failed-no-retry"; continue; }
      assetStatusProbes++;
      try {
        const result = await new TencentKnowledgeProvider(service).status(asset);
        row.status = result.ready && asset.capabilities.every(capability => result.capabilities.includes(capability)) ? "ok" : "unavailable";
        row.reason = row.status === "ok" ? "asset-status-only-effectiveness-unmeasured" : "asset-not-ready-or-capability-missing";
        // 远端 version 是服务输出，可包含正文；只用于内部状态，本报告不回显它。
      } catch (error) {
        taskSignal()?.throwIfAborted(); failed = true; row.status = "unavailable";
        const code = error instanceof KnowledgeServiceError && ["credentials", "http", "protocol", "mapping", "transport", "response-limit", "forbidden"].includes(error.code) ? error.code : "failed";
        row.reason = `asset-status-${code}`;
      }
    }
  }
  taskSignal()?.throwIfAborted();
  // 显式探测会 await，期间操作者可能更新配置或切换存储。报告必须提示该次观察已不一致。
  const currentCompatibility = inspectStorageCompatibility(cfg.output, cfg.projectId);
  if (hash(JSON.stringify(cfg)) !== configHash || currentCompatibility.markerHash !== compatibility.markerHash ||
    currentCompatibility.marker !== compatibility.marker || currentCompatibility.writable !== compatibility.writable) {
    checks.push({ id: "diagnostic-consistency", status: "invalid", reason: "configuration-or-compatibility-changed-during-probe" });
  }
  if (safeOutput && projectId !== null) {
    try { if (projectIdentity(cfg) !== projectId) throw new Error("changed"); }
    catch { checks.push({ id: "identity-consistency", status: "invalid", reason: "project-identity-changed-during-probe" }); }
  }
  const nodeSupported = Number(process.versions.node.split(".")[0]) >= 22;
  const attention = !nodeSupported || !compatibility.readable || !compatibility.writable ||
    [...checks, ...tools, ...services, ...formats.rows].some(row => ["invalid", "unsupported", "unavailable", "rebuild-needed"].includes(row.status));
  return { version: 1, kind: "project-doctor", status: attention ? "attention" : "ok", generatedAt: new Date().toISOString(), projectId,
    runtime: { node: process.version, platform: process.platform, architecture: process.arch, nodeSupported,
      platformValidation: process.platform === "win32" && process.arch === "x64" ? "tested-windows-x64" : "not-yet-validated" },
    checks, compatibility, formats: formats.rows, tools, services,
    configured: { modelProtocols: [...new Set(models.map(model => model.type ?? "command"))], embedding: !!cfg.rag?.embedding,
      nativeHttp: !!cfg.server, semanticProviders: active.map(entry => entry.language), validationCommands: Object.values(cfg.validation).reduce((sum, commands) => sum + commands.length, 0) },
    observations: { metadataFilesRead: formats.filesRead, metadataBytesRead: formats.bytesRead, toolProbes, assetStatusProbes },
    scope: { nativeWrites: false, sourceExecution: false, generationRequests: false, embeddingRequests: false,
      toolProbesRequested: options.probeTools === true, serviceProbesRequested: options.probeServices === true } };
}
