/** Web 开关/预算严格解析：仅回环固定项目，旧 Bearer 服务没有 web 配置时完全保留原行为。 */
import type { WebConfig } from "./web-types";
import type { ServerConfig } from "./server-config";
export const WEB_DEFAULTS: Readonly<WebConfig> = Object.freeze({
    enabled: false, allowTasks:false, allowReview: false, allowApply: false, allowCandidateImport: false, allowGeneration: false, sessionIdleMs: 1800000, sessionMaxMs: 28800000,
    maxSessions: 8, maxQueryBytes: 2000000, maxGraphNodes: 200, maxGraphEdges: 500, maxReadBytes: 256000000,
});
/**
 * 解析工作台配置，不启动服务、不读取凭证。
 * @param raw 本地配置文件中的 web 字段，undefined 保持未配置。
 * @param server 已解析的固定监听配置；启用 Web 要求 server 与精确回环 host。
 * @throws 未知字段、非布尔开关、未实现写权限、非回环或超预算时拒绝。
 */
export function parseWebConfig(raw: unknown, server?: ServerConfig): WebConfig | undefined {
    if (raw === undefined)
        return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("web 必须为对象");
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).some(key => !Object.hasOwn(WEB_DEFAULTS, key)))
        throw new Error("web 含未知字段");
    for (const key of ["enabled", "allowTasks", "allowReview", "allowApply", "allowCandidateImport", "allowGeneration"])
        if (o[key] !== undefined && typeof o[key] !== "boolean")
            throw new Error(`web.${key} 必须为布尔值`);
    if (o.enabled === true && (!server || !["127.0.0.1", "::1", "localhost"].includes(server.host)))
        throw new Error("本地 Web 需要固定 server 和回环监听地址");
    const integer = (key: keyof WebConfig, min: number, max: number): number => {
        const n = o[key] === undefined ? WEB_DEFAULTS[key] : o[key];
        if (!Number.isSafeInteger(n) || Number(n) < min || Number(n) > max)
            throw new Error(`web.${key} 超出预算`);
        return n as number;
    };
    const config: WebConfig = {
        enabled: o.enabled === true, allowTasks:o.allowTasks===true, allowReview: o.allowReview===true, allowApply: o.allowApply===true, allowCandidateImport: o.allowCandidateImport===true, allowGeneration: o.allowGeneration===true,
        sessionIdleMs: integer("sessionIdleMs", 1000, 28800000), sessionMaxMs: integer("sessionMaxMs", 1000, 86400000),
        maxSessions: integer("maxSessions", 1, 8), maxQueryBytes: integer("maxQueryBytes", 4096, 2000000),
        maxGraphNodes: integer("maxGraphNodes", 1, 200), maxGraphEdges: integer("maxGraphEdges", 1, 500), maxReadBytes: integer("maxReadBytes", 1024, 512000000),
    };
    if (config.sessionIdleMs > config.sessionMaxMs)
        throw new Error("web 空闲有效期不能超过绝对有效期");
    return config;
}
