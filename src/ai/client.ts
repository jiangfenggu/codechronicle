import { ModelError } from "./model-error";
import { protocolRequest, responseText } from "./model-protocol";
import { requestControlledText, type ModelExecutionControl } from "./model-execution";
import { run } from "../exec";
import { withHttpClient, parseHttpNetwork, HttpTransportError, type HttpNetwork } from "./http";
import type { RequestInit, Response } from "undici";
import { taskSignal } from "../cancellation";

export interface CommandAi {
  type?: "command";
  command: string;
  args: string[];
  timeoutMs: number;
}

export interface HttpAi extends HttpNetwork {
  type: "chat-completions" | "responses" | "anthropic-messages" | "gemini" | "ollama";
  baseUrl: string;
  model: string;
  apiKeyEnv?: string;
  timeoutMs: number;
  maxTokens?: number;
  maxRetries?: number;
  retryDelayMs?: number;
}

export type AiConfig = CommandAi | HttpAi;


export function parseAiConfig(raw: unknown): AiConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("ai 必须是对象");
  const o = raw as Record<string, unknown>;
  if (["apiKey", "api_key", "key", "token", "headers"].some((key) => key in o)) {
    throw new Error("不要在配置中保存密钥或认证头；请使用 apiKeyEnv 指定环境变量名");
  }
  const timeoutMs = o.timeoutMs ?? 180000;
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 3600000) {
    throw new Error("ai.timeoutMs 必须为 100～3600000 的整数");
  }
  if (["chat-completions", "responses", "anthropic-messages", "gemini", "ollama"].includes(o.type as string)) {
    const allowed = new Set(["type", "baseUrl", "model", "apiKeyEnv", "timeoutMs", "maxTokens", "maxRetries", "retryDelayMs", "proxyEnv", "noProxyEnv"]);
    if (Object.keys(o).some((k) => !allowed.has(k))) throw new Error("HTTP 模型包含不支持的配置字段");
    if (typeof o.baseUrl !== "string" || typeof o.model !== "string" || !o.model.trim() || /[\r\n\x00]/.test(o.model)) {
      throw new Error("HTTP 模型需要 baseUrl 和 model");
    }
    let url: URL;
    try { url = new URL(o.baseUrl); } catch { throw new Error("ai.baseUrl 不是有效 URL"); }
    if (url.username || url.password || url.search || url.hash) throw new Error("ai.baseUrl 不允许携带认证信息、查询参数或片段");
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) {
      throw new Error("远程模型需要 HTTPS；仅回环地址允许 HTTP");
    }
    if (o.apiKeyEnv !== undefined && (typeof o.apiKeyEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.apiKeyEnv))) {
      throw new Error("apiKeyEnv 必须是环境变量名，而非密钥值");
    }
    if (o.maxTokens !== undefined && (typeof o.maxTokens !== "number" || !Number.isInteger(o.maxTokens) || o.maxTokens < 1 || o.maxTokens > 1000000)) {
      throw new Error("maxTokens 必须为 1～1000000 的整数");
    }
    for (const [name, max, min] of [["maxRetries", 3, 0], ["retryDelayMs", 30000, 100]] as const) {
      if (o[name] !== undefined && (typeof o[name] !== "number" || !Number.isInteger(o[name]) || o[name] < min || o[name] > max)) {
        throw new Error(`ai.${name} 必须为 ${min}～${max} 的整数`);
      }
    }
    return { type: o.type as HttpAi["type"], baseUrl: url.href.replace(/\/$/, ""), model: o.model, ...parseHttpNetwork(o),
      timeoutMs, ...(o.apiKeyEnv === undefined ? {} : { apiKeyEnv: o.apiKeyEnv as string }),
      ...(o.maxTokens === undefined ? {} : { maxTokens: o.maxTokens as number }),
      maxRetries: o.maxRetries as number | undefined, retryDelayMs: o.retryDelayMs as number | undefined };
  }
  if (o.type !== undefined && o.type !== "command") throw new Error("不支持的 ai.type");
  if (typeof o.command !== "string" || !o.command.trim() || /[\r\n\x00]/.test(o.command) ||
    !Array.isArray(o.args) || o.args.some((a) => typeof a !== "string" || /[\r\n\x00]/.test(a))) {
    throw new Error("命令模型需要 command 和 args 字符串数组");
  }
  return { type: "command", command: o.command, args: o.args as string[], timeoutMs };
}

function retryWait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(new ModelError("模型 API 调用超时")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, ms);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

/** A bounded, non-streaming text protocol; response bodies never enter error messages. */
async function requestText(ai: HttpAi, prompt: string): Promise<string> {
  const key = ai.apiKeyEnv ? process.env[ai.apiKeyEnv] : undefined;
  if (ai.apiKeyEnv && !key?.trim()) throw new ModelError("模型密钥环境变量未设置或为空");
  return withHttpClient(ai, async (send) => {
  const controller = new AbortController();
  const signal = taskSignal();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  if (signal?.aborted) cancel();
  const timer = setTimeout(() => controller.abort(), ai.timeoutMs);
  try {
    const protocol = protocolRequest(ai, prompt, key);
    const init: RequestInit = {
      method: "POST", redirect: "error", signal: controller.signal,
      headers: { "Content-Type": "application/json", ...protocol.headers },
      body: JSON.stringify(protocol.body),
    };
    let response: Response;
    for (let attempt = 0; ; attempt++) {
      response = await send(`${ai.baseUrl}${protocol.route}`, init);
      if (![429, 502, 503, 504].includes(response.status) || attempt >= (ai.maxRetries ?? 0)) break;
      const retryAfter = response.headers.get("retry-after");
      let delay = (ai.retryDelayMs ?? 500) * 2 ** attempt;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        if (Number.isFinite(requested)) delay = Math.max(delay, requested);
      }
      await response.body?.cancel();
      if (delay > 30000) throw new ModelError("模型服务要求较长重试等待，请稍后重新运行");
      await retryWait(delay, controller.signal);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new ModelError(`模型 API 返回 HTTP ${response.status}，请检查认证、模型权限、配额和服务状态`);
    }
    if (!response.body) throw new ModelError("模型 API 返回空响应");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const item = await reader.read();
        if (item.done) break;
        size += item.value.length;
        if (size > 4000000) { await reader.cancel(); throw new ModelError("模型 API 响应超过大小限制"); }
        chunks.push(item.value);
      }
    } finally { reader.releaseLock(); }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new ModelError("模型 API 未返回有效 JSON"); }
    return responseText(ai, data);
  } catch (e) {
    if (signal?.aborted) throw new ModelError("任务已取消");
    if (controller.signal.aborted) throw new ModelError("模型 API 调用超时");
    if (e instanceof ModelError || e instanceof HttpTransportError) throw e;
    throw new ModelError("模型 API 连接失败，请检查网络、协议和服务地址");
  } finally { clearTimeout(timer); signal?.removeEventListener("abort", cancel); }
  });
}

export function createModel(config: AiConfig, cwd?: string, control?: ModelExecutionControl): (prompt: string) => Promise<string> {
  const ai = parseAiConfig(config);
  if ("baseUrl" in ai) return (prompt) => control ? requestControlledText(ai, prompt, control) : requestText(ai, prompt);
  if (control) throw new ModelError("受控维护生成只支持HTTP模型");
  return async (prompt) => {
    try {
      const result = await run(ai.command, ai.args, { stdin: prompt, timeoutMs: ai.timeoutMs, maxBuffer: 4000000, cwd });
      if (result.timedOut) throw new ModelError("模型命令调用超时");
      if (result.code !== 0) throw new ModelError(`模型命令失败，退出码 ${result.code}`);
      return result.stdout;
    } catch (e) {
      if (e instanceof ModelError) throw e;
      throw new ModelError("模型命令无法完成，请检查可执行文件、参数和输出大小");
    }
  };
}

/** Existing Pi settings are a compatibility adapter, never a required dependency. */
export async function runLegacyModel(opts: {
  ai?: AiConfig; piExe: string; timeoutMs: number; model: { provider: string; id: string };
}, prompt: string): Promise<{ stdout: string; stderr: string; code: number; timedOut: boolean }> {
  const config = opts.ai ?? { type: "command" as const, command: opts.piExe,
    args: ["-p", "--no-tools", "--no-session", "--model", `${opts.model.provider}/${opts.model.id}`], timeoutMs: opts.timeoutMs };
  return { stdout: await createModel(config)(prompt), stderr: "", code: 0, timedOut: false };
}
