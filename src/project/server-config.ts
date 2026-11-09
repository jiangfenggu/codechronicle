import { isIP } from "node:net";

/** 固定项目动作白名单；诊断及整理plan/list必须显式开放，review/apply不提供HTTP入口。 */
export const JOB_ACTIONS = ["index", "ask", "explain", "audit", "knowledge-list", "knowledge-extract", "experience-list", "experience-extract", "develop", "sync", "scenario-inspect", "maintenance-plan", "maintenance-list", "candidate-plan", "generation-plan", "generation-run", "generation-materialize"] as const;
export type JobAction = typeof JOB_ACTIONS[number];
export interface ServerConfig {
  host: string; port: number; tokenEnv: string;
  /** cache-plan 是显式管理规划，仅用于专用 Web 命令，不进入模型任务队列。 */
  allowedActions: (JobAction|"cache-plan")[]; maxQueue: number; maxJobs: number; maxBodyBytes: number; maxResultBytes: number;
  shutdownGraceMs?: number;
}

export function parseServerConfig(raw: unknown): ServerConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("server必须为对象");
  const o = raw as Record<string, unknown>;
  const allowed = ["host", "port", "tokenEnv", "allowedActions", "maxQueue", "maxJobs", "maxBodyBytes", "maxResultBytes", "shutdownGraceMs"];
  if (Object.keys(o).some((k) => !allowed.includes(k))) throw new Error("server含不支持的字段；令牌只可配置tokenEnv");
  const host = o.host ?? "127.0.0.1";
  if (typeof host !== "string" || !(isIP(host) || host === "localhost")) throw new Error("server.host必须为IP或localhost");
  if (typeof o.tokenEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(o.tokenEnv)) throw new Error("server.tokenEnv需要环境变量名称");
  const num = (k: string, fallback: number, min: number, max: number) => {
    const v = o[k] ?? fallback;
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new Error(`server.${k}超出允许范围`);
    return v;
  };
  const actions = o.allowedActions ?? ["index", "ask", "explain", "audit", "knowledge-list"];
  if (!Array.isArray(actions) || !actions.length || actions.some((a) => a!=="cache-plan"&&!JOB_ACTIONS.includes(a)) || new Set(actions).size !== actions.length) throw new Error("server.allowedActions无效");
  return { host, port: num("port", 8787, 0, 65535), tokenEnv: o.tokenEnv, allowedActions: actions as ServerConfig["allowedActions"],
    maxQueue: num("maxQueue", 16, 1, 100), maxJobs: num("maxJobs", 1000, 1, 100000),
    shutdownGraceMs: num("shutdownGraceMs", 30000, 0, 3600000),
    maxBodyBytes: num("maxBodyBytes", 64000, 256, 1000000), maxResultBytes: num("maxResultBytes", 4000000, 1024, 16000000) };
}
