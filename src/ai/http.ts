import { isIP } from "node:net";
import { fetch as httpFetch, ProxyAgent } from "undici";
import { taskSignal } from "../cancellation";

export interface HttpNetwork { proxyEnv?: string; noProxyEnv?: string }
export class HttpTransportError extends Error {}

/** Only environment variable names belong in configuration; values never enter reports. */
export function parseHttpNetwork(raw: Record<string, unknown>): HttpNetwork {
  for (const key of ["proxy", "proxyUrl", "noProxy"]) if (key in raw) throw new HttpTransportError("代理地址只通过环境变量提供，请配置proxyEnv和可选noProxyEnv");
  const result: HttpNetwork = {};
  for (const key of ["proxyEnv", "noProxyEnv"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(raw[key])) throw new HttpTransportError(`${key}必须是环境变量名`);
    result[key] = raw[key];
  }
  if (result.noProxyEnv && !result.proxyEnv) throw new HttpTransportError("noProxyEnv需要同时配置proxyEnv");
  return result;
}

export function bypassProxy(target: URL, raw: string): boolean {
  const host = target.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = target.port || (target.protocol === "https:" ? "443" : "80");
  return raw.split(",").some((item) => {
    const entry = item.trim().toLowerCase(); if (!entry) return false;
    if (entry === "*") return true;
    // CIDR and arbitrary wildcards are deliberately unsupported rather than overmatching.
    if (entry.includes("/") || entry.includes("*") && !entry.startsWith("*.")) throw new HttpTransportError("代理绕过列表只支持主机、域名后缀、可选端口和单独的*");
    const match = /^(\[[^\]]+\]|[^:]+)(?::([0-9]+))?$/.exec(entry);
    if (!match) throw new HttpTransportError("代理绕过列表格式无效");
    const domain = match[1]!.replace(/^\[|\]$/g, "").replace(/^\*?\./, "");
    if (match[2] && match[2] !== port) return false;
    return host === domain || !isIP(domain) && host.endsWith("." + domain);
  });
}

/** A request-scoped dispatcher: no process-global proxy state or silent direct fallback. */
export async function withHttpClient<T>(network: HttpNetwork, action: (send: typeof httpFetch) => Promise<T>): Promise<T> {
  const cancellable: typeof httpFetch = (input, init) => {
    const signal = taskSignal();
    return httpFetch(input, { ...init, ...(signal ? { signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal } : {}) });
  };
  if (!network.proxyEnv) return action(cancellable);
  const value = process.env[network.proxyEnv];
  if (!value?.trim()) throw new HttpTransportError("代理环境变量未设置或为空");
  let proxy: URL;
  try { proxy = new URL(value); } catch { throw new HttpTransportError("代理环境变量不是有效的HTTP代理URL"); }
  if (!["http:", "https:"].includes(proxy.protocol) || proxy.search || proxy.hash || proxy.pathname !== "/") {
    throw new HttpTransportError("代理仅支持HTTP/HTTPS协议，不允许路径、查询参数或片段");
  }
  let token: string | undefined;
  try {
    if (proxy.username || proxy.password) token = "Basic " + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
  } catch { throw new HttpTransportError("代理认证编码无效"); }
  proxy.username = ""; proxy.password = "";
  const dispatcher = new ProxyAgent({ uri: proxy.href, ...(token ? { token } : {}) });
  try {
    const send: typeof httpFetch = (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const host = url.hostname.toLowerCase();
      const local = ["localhost", "127.0.0.1", "[::1]"].includes(host);
      const bypass = local || bypassProxy(url, network.noProxyEnv ? process.env[network.noProxyEnv] ?? "" : "");
      return cancellable(input, { ...init, ...(bypass ? {} : { dispatcher }) });
    };
    return await action(send);
  } finally { await dispatcher.destroy(); }
}
