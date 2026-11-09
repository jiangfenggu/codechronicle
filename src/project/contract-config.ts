import { parseChannelBindings } from "./contract-channel-config";
/** 显式契约配置解析器：严格字段白名单、服务/文件身份、有界预算；解析配置不读源码、不联网。 */
import { relativePath } from "./paths";
import type { ContractAdapter, ContractConfig } from "./contract-types";
import { parseSemanticConfig } from "./semantic-config";
const ADAPTERS: readonly ContractAdapter[] = ["spring-web", "openfeign", "spring-kafka", "fastapi", "httpx", "net-http"];
const record = (raw: unknown, fields: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some(key => !fields.includes(key)))
    throw new Error("contracts 配置对象或字段无效");
  return raw as Record<string, unknown>;
};
const identifier = (raw: unknown): string => {
  if (typeof raw !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw))
    throw new Error("contracts ID 无效");
  return raw;
};
const text = (raw: unknown): string => {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 2000 || /[\x00-\x1f]/.test(raw))
    throw new Error("contracts 文本字段无效");
  return raw;
};
const list = (raw: unknown, max: number): unknown[] => {
  if (!Array.isArray(raw) || raw.length > max)
    throw new Error("contracts 列表无效或超限");
  return raw;
};
const strings = (raw: unknown, max: number, parse: (raw: unknown) => string) => {
  const result = list(raw, max).map(parse);
  if (new Set(result).size !== result.length)
    throw new Error("contracts 列表重复");
  return result;
};
/**
 * 绑定已确认契约设计的固定配置；未实现的框架 adapter 可声明但只报告未覆盖，不执行插件。
 * @param raw 配置文件中的 contracts，未配置返回 undefined 并维持旧行为。
 * @returns 独立 DTO，不持有输入对象数组引用。
 * @throws 拼写、重复身份、未声明服务、路径或预算错误时拒绝。
 */
export function parseContractConfig(raw: unknown,base=process.cwd()): ContractConfig | undefined {
  if (raw === undefined)
    return undefined;
  const value = record(raw, ["enabled", "services", "specs", "clients", "channels", "channelBindings", "maxFiles", "maxInputBytes", "maxOutputBytes", "maxNodes", "maxOperations", "maxRelations", "maxReferences", "maxSchemaDepth", "timeoutMs", "java"]);
  if (value.enabled !== undefined && typeof value.enabled !== "boolean")
    throw new Error("contracts.enabled 必须为布尔值");
  const services = list(value.services === undefined ? [] : value.services, 200).map(raw => {
    const row = record(raw, ["id", "roots", "adapters", "environment", "basePath"]), roots = strings(row.roots, 64, raw => relativePath(text(raw)));
    if (!roots.length)
      throw new Error("contracts 服务必须有索引内范围");
    const adapters = strings(row.adapters === undefined ? [] : row.adapters, ADAPTERS.length, raw => {
      if (!ADAPTERS.includes(raw as ContractAdapter))
        throw new Error("contracts 未知 adapter");
      return raw as string;
    }) as ContractAdapter[];
    if(row.basePath!==undefined&&row.basePath!==null&&(typeof row.basePath!=="string"||row.basePath.length>2000||row.basePath!==""&&!/^\/(?:[A-Za-z0-9_.~-]+\/?)*$/.test(row.basePath)))throw new Error("contracts 服务 basePath 必须为静态路径或显式空字符串");
    return { id: identifier(row.id), roots, adapters,
      ...(row.environment===undefined?{}:{environment:row.environment===null?null:identifier(row.environment)}),
      ...(row.basePath===undefined?{}:{basePath:row.basePath as string|null}) };
  });
  if (new Set(services.map(item => item.id)).size !== services.length)
    throw new Error("contracts 服务 ID 重复");
  const service = (id: unknown) => {
    const name = identifier(id);
    if (!services.some(item => item.id === name))
      throw new Error("contracts 引用了未声明服务");
    return name;
  };
  const specs = list(value.specs === undefined ? [] : value.specs, 1000).map(raw => {
    const row = record(raw, ["fileId", "serviceId", "format", "role"]), fileId = relativePath(text(row.fileId)), role = row.role === undefined ? "api" : row.role;
    if (!fileId.includes("/") || !["openapi", "proto"].includes(String(row.format)) || !["api", "definition"].includes(String(role)) || row.format === "proto" && role !== "api")
      throw new Error("contracts 规格格式或角色无效");
    return { fileId, serviceId: service(row.serviceId), format: row.format as "openapi" | "proto", role: role as "api" | "definition" };
  });
  if (new Set(specs.map(item => `${item.serviceId}\0${item.fileId}`)).size !== specs.length)
    throw new Error("contracts 规格重复");
  const clients = list(value.clients === undefined ? [] : value.clients, 1000).map(raw => {
    const row = record(raw, ["fromService", "symbol", "toService", "environment"]);
    return {
      fromService: service(row.fromService), symbol: text(row.symbol), toService: service(row.toService), environment: identifier(row.environment)
    };
  });
  const channels = list(value.channels === undefined ? [] : value.channels, 1000).map(raw => {
    const row = record(raw, ["id", "broker", "topic", "version", "repositories"]);
    const repositories = strings(row.repositories, 200, raw => identifier(raw));
    if (!repositories.length)
      throw new Error("contracts 通道仓库不能为空");
    return { id: identifier(row.id), broker: identifier(row.broker), topic: text(row.topic), version: identifier(row.version), repositories };
  });
  if (new Set(channels.map(item => item.id)).size !== channels.length)
    throw new Error("contracts 通道 ID 重复");
  const integer = (key: string, fallback: number, min: number, max: number) => {
    const n = value[key] === undefined ? fallback : value[key];
    if (!Number.isSafeInteger(n) || Number(n) < min || Number(n) > max)
      throw new Error(`contracts.${key} 预算无效`);
    return n as number;
  };
  return { enabled: value.enabled === true, services, specs, clients, channels, ...(value.channelBindings === undefined ? {} : { channelBindings: parseChannelBindings(value.channelBindings, services, channels) }), maxFiles: integer("maxFiles", 1000, 1, 1000), maxInputBytes: integer("maxInputBytes", 32000000, 1024, 128000000),
    maxOutputBytes: integer("maxOutputBytes", 32000000, 1024, 128000000), maxNodes: integer("maxNodes", 100000, 1, 200000), maxOperations: integer("maxOperations", 10000, 1, 10000),
    maxRelations: integer("maxRelations", 20000, 1, 50000), maxReferences: integer("maxReferences", 20000, 1, 100000), maxSchemaDepth: integer("maxSchemaDepth", 32, 1, 64), timeoutMs: integer("timeoutMs", 60000, 1000, 300000),
    ...(value.java===undefined?{}:{java:parseSemanticConfig({enabled:true,java:record(value.java,["javaExe","helperDirectory","languageLevel"])},base)!.java}) };
}
