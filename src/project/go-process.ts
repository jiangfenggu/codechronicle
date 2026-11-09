/** 固定Go助手运行边界：只启动预编译二进制，协议前后核对安装身份，失败不更换解析器。 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { ExecError, runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { encodeSemanticFrame, decodeSemanticFrame } from "./semantic-protocol";
import { semanticEnvironment } from "./semantic-tools";
import { inspectGoHelper } from "./go-tools";
import { SemanticToolError } from "./semantic-process";
import type { SemanticConfig, SemanticToolIdentity } from "./semantic-types";
export const GO_SEMANTIC_PROVIDER = "go-types-semantic";
export const GO_SEMANTIC_VERSION = "go-types-semantic-v1";
export async function executeGoSemantic(config: SemanticConfig, request: Record<string, unknown>, signal = taskSignal()): Promise<{ tool: SemanticToolIdentity; result: unknown }> {
    signal?.throwIfAborted();
    let helper: ReturnType<typeof inspectGoHelper>;
    try { helper = inspectGoHelper(config.go?.helperDirectory); }
    catch { throw new SemanticToolError("tool-unavailable", "Go固定助手缺失或过期，请明确构建工具自身助手"); }
    // Go助手有32MB固定帧硬限；即使通用配置给128MB也先在父进程拒绝，不能启动后才猜失败原因。
    const requestId = randomUUID(), stdin = encodeSemanticFrame({ ...request, version: 1, requestId }, Math.min(config.maxInputBytes, 32000000)), temporary = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-go-semantic-"));
    try {
        const response = await runExpect(helper.file, [], [0], { cwd: temporary, env: { ...semanticEnvironment(temporary), GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOSUMDB: "off", CGO_ENABLED: "0", GOMAXPROCS: "2", GOMEMLIMIT: "512MiB" }, envMode: "replace", signal, stdin, timeoutMs: config.timeoutMs, maxBuffer: Math.min(config.maxOutputBytes, 32000000), maxStderrBytes: 64000, strictUtf8: true });
        const raw = decodeSemanticFrame(response.stdout, config.maxOutputBytes);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("go-response-invalid");
        const v = raw as Record<string, unknown>;
        if (Object.keys(v).sort().join(",") !== "error,providerId,providerVersion,requestId,result,runtimeVersion,version" || v.version !== 1 || v.requestId !== requestId || v.providerId !== GO_SEMANTIC_PROVIDER || v.providerVersion !== GO_SEMANTIC_VERSION || v.runtimeVersion !== helper.runtimeVersion || v.error !== null || inspectGoHelper(helper.directory).helperHash !== helper.helperHash) throw new Error("go-response-identity");
        if (request.action === "probe") { const p = v.result as Record<string, unknown>; if (!p || Object.keys(p).sort().join(",") !== "parser,runtimeSupported" || p.parser !== "go/parser+go/types" || p.runtimeSupported !== true) throw new Error("go-probe-invalid"); }
        return { tool: { providerId: GO_SEMANTIC_PROVIDER, providerVersion: GO_SEMANTIC_VERSION, runtimeVersion: helper.runtimeVersion, helperHash: helper.helperHash }, result: v.result };
    } catch (error) {
        if (signal?.aborted) throw new SemanticToolError("cancelled", "Go语义分析已取消");
        throw new SemanticToolError(error instanceof ExecError && error.reason === "timeout" ? "timeout" : error instanceof ExecError && error.reason === "spawn-failed" ? "tool-unavailable" : "failed", "Go助手未完成；未执行目标代码或切换解析器");
    } finally { if (path.dirname(temporary) === path.resolve(os.tmpdir()) && path.basename(temporary).startsWith("gitpull-go-semantic-")) { try { fs.rmdirSync(temporary); } catch { /* 额外产物保留供检查，不递归删除。 */ } } }
}
