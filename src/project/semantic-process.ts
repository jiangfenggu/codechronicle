/**
 * 固定工具调用边界：核验安装包、隔离工作目录／环境、传递取消、检查完整协议。
 * 这和 Agent 的工具调用相同：工具返回值属于待校验数据，不能直接当成权威结论。
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ExecError, runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { decodeSemanticFrame, encodeSemanticFrame, JAVA_SEMANTIC_PROVIDER, JAVA_SEMANTIC_VERSION,
  PYTHON_SEMANTIC_PROVIDER, PYTHON_SEMANTIC_VERSION } from "./semantic-protocol";
import { inspectJavaHelper, pythonHelperSource, semanticEnvironment } from "./semantic-tools";
import type { SemanticConfig, SemanticToolIdentity } from "./semantic-types";

/** 稳定错误类别供报告使用；底层 stderr 不回传源码或绝对配置路径。 */
export class SemanticToolError extends Error {
  constructor(readonly category: "tool-unavailable" | "timeout" | "failed" | "cancelled", message: string) { super(message); }
}

/**
 * 调用唯一的可信 Java 主类；调用方随后还须校验 result 的节点和来源。
 * @param config 经配置解析器校验的限制。
 * @param request 固定 action 及有界文件 DTO，不包含启动命令。
 * @param signal 可选取消，缺省继承当前项目任务取消。
 * @returns 实际工具身份与未知业务结果；没有真实启动就没有 runtimeVersion。
 * @throws 工具缺失、超时、取消、身份／协议错误时抛固定类别。
 */
export async function executeJavaSemantic(config: SemanticConfig, request: Record<string, unknown>, signal = taskSignal()): Promise<{
  tool: SemanticToolIdentity; result: unknown;
}> {
  if (signal?.aborted) throw new SemanticToolError("cancelled", "语义分析已取消");
  let helper: ReturnType<typeof inspectJavaHelper>;
  try { helper = inspectJavaHelper(config.java.helperDirectory); }
  catch { throw new SemanticToolError("tool-unavailable", "Java 固定助手未准备完整，请显式构建助手"); }
  const requestId = randomUUID();
  const stdin = encodeSemanticFrame({ ...request, version: 1, requestId }, config.maxInputBytes);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codechronicle-semantic-"));
  try {
    const response = await runExpect(config.java.javaExe,
      ["-Xmx1024m", "-XX:-UsePerfData", "-Dfile.encoding=UTF-8", "-Djava.io.tmpdir=" + temporary, "-cp", helper.directory, "codechronicle.semantic.Main"], [0], {
        cwd: temporary, env: semanticEnvironment(temporary), envMode: "replace", signal, stdin,
        timeoutMs: config.timeoutMs, maxBuffer: config.maxOutputBytes, maxStderrBytes: 64000, strictUtf8: true,
      });
    if (Buffer.byteLength(response.stderr) > 64000) throw new Error("stderr-limit");
    const raw = decodeSemanticFrame(response.stdout, config.maxOutputBytes);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("response");
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).sort().join(",") !== "error,providerId,providerVersion,requestId,result,runtimeVersion,version" ||
      value.version !== 1 || value.requestId !== requestId || value.providerId !== JAVA_SEMANTIC_PROVIDER ||
      value.providerVersion !== JAVA_SEMANTIC_VERSION || typeof value.runtimeVersion !== "string" ||
      !/^[0-9][a-zA-Z0-9.+_-]{0,99}$/.test(value.runtimeVersion) || value.error !== null) throw new Error("identity-or-analysis");
    if (inspectJavaHelper(helper.directory).helperHash !== helper.helperHash) throw new Error("helper-changed");
    if (request.action === "probe") {
      const probe = value.result as { compiler?: unknown } | null;
      if (!probe || Object.keys(probe).join(",") !== "compiler" || probe.compiler !== true) throw new Error("compiler-unavailable");
    }
    return { tool: { providerId: JAVA_SEMANTIC_PROVIDER, providerVersion: JAVA_SEMANTIC_VERSION,
      runtimeVersion: value.runtimeVersion, helperHash: helper.helperHash }, result: value.result };
  } catch (error) {
    if (signal?.aborted) throw new SemanticToolError("cancelled", "语义分析已取消");
    const category = error instanceof ExecError && error.reason === "spawn-failed" ? "tool-unavailable" :
      error instanceof ExecError && error.reason === "timeout" ? "timeout" : "failed";
    throw new SemanticToolError(category, "Java 语义工具未完成，详见固定失败类别；没有更换解析器");
  } finally {
    // 只清理本函数创建的空工作目录；绝不对配置路径执行递归删除。
    if (path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith("codechronicle-semantic-")) {
      try { fs.rmdirSync(temporary); } catch { /* 意外产物保留供人工检查，不递归删除未知内容。 */ }
    }
  }
}

/**
 * 以 Python 隔离模式执行应用自带 ast 助手；不继承 PYTHONPATH，不 import 业务模块。
 * @param config 固定工具位置、语言模式及预算。
 * @param request 由原生范围构造的协议 DTO。
 * @param signal 整次任务的取消信号。
 * @returns 实际 Python 版本、助手摘要及待校验的结果。
 * @throws 工具缺失、超时、版本／协议错误时拒绝，不尝试另一条 Python 命令。
 */
export async function executePythonSemantic(config: SemanticConfig, request: Record<string, unknown>, signal = taskSignal()): Promise<{
  tool: SemanticToolIdentity; result: unknown;
}> {
  if (signal?.aborted) throw new SemanticToolError("cancelled", "语义分析已取消");
  const helper = pythonHelperSource(), requestId = randomUUID();
  const stdin = encodeSemanticFrame({ ...request, version: 1, requestId }, config.maxInputBytes);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codechronicle-python-"));
  try {
    const response = await runExpect(config.python.pythonExe, ["-I", "-S", "-B", helper.file], [0], {
      cwd: temporary, env: semanticEnvironment(temporary), envMode: "replace", signal, stdin,
      timeoutMs: config.timeoutMs, maxBuffer: config.maxOutputBytes, maxStderrBytes: 64000, strictUtf8: true,
    });
    const raw = decodeSemanticFrame(response.stdout, config.maxOutputBytes);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("response");
    const value = raw as Record<string, unknown>;
    if (Object.keys(value).sort().join(",") !== "error,providerId,providerVersion,requestId,result,runtimeVersion,version" ||
      value.version !== 1 || value.requestId !== requestId || value.providerId !== PYTHON_SEMANTIC_PROVIDER ||
      value.providerVersion !== PYTHON_SEMANTIC_VERSION || typeof value.runtimeVersion !== "string" ||
      !/^3\.(11|12)\.[0-9]+$/.test(value.runtimeVersion) || value.error !== null || pythonHelperSource().hash !== helper.hash) throw new Error("identity-or-analysis");
    if (request.action === "probe") {
      const probe = value.result as { parser?: unknown; runtimeSupported?: unknown } | null;
      if (!probe || probe.parser !== "ast" || probe.runtimeSupported !== true) throw new Error("parser-unavailable");
    }
    return { tool: { providerId: PYTHON_SEMANTIC_PROVIDER, providerVersion: PYTHON_SEMANTIC_VERSION,
      runtimeVersion: value.runtimeVersion, helperHash: helper.hash }, result: value.result };
  } catch (error) {
    if (signal?.aborted) throw new SemanticToolError("cancelled", "语义分析已取消");
    const category = error instanceof ExecError && error.reason === "spawn-failed" ? "tool-unavailable" :
      error instanceof ExecError && error.reason === "timeout" ? "timeout" : "failed";
    throw new SemanticToolError(category, "Python 语义工具未完成；没有导入目标模块或切换解析器");
  } finally {
    if (path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith("codechronicle-python-")) {
      try { fs.rmdirSync(temporary); } catch { /* 额外产物保留，不递归删除来源不明的文件。 */ }
    }
  }
}
