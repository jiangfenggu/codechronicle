/**
 * 跨服务规格的输入/输出 DTO。第一批只证明规格声明，不把规格同名误当作真实运行调用。
 * Java 对照：interface 是编译期 DTO，来自 JSON/worker 的结果仍由独立校验器验证。
 */
import type { SemanticAnchor } from "./semantic-types";
import type { SourceFile } from "./types";
import type { ContractHttpGraph } from "./contract-java-types";
import type { ContractChannelBinding, ContractMessageGraph } from "./contract-message-types";
export type ContractFormat = "openapi" | "proto";
export type ContractAdapter = "spring-web" | "openfeign" | "spring-kafka" | "fastapi" | "httpx" | "net-http";
/** 服务 ID 不等于仓库 ID；roots 只能在已有索引内匹配，不能扩展文件访问权限。 */
export interface ContractService {
  id: string;
  roots: string[];
  adapters: ContractAdapter[];
  /** HTTP 静态上下文，未声明为 null；不从 URL 或环境变量猜测。 */
  environment?: string | null;
  basePath?: string | null;
}
/** definition 允许明确登记的独立 JSON schema 文件，不被当作完整 OpenAPI 文档。 */
export interface ContractSpec {
  fileId: string;
  serviceId: string;
  format: ContractFormat;
  role: "api" | "definition";
}
export interface ContractConfig {
  /** 缺省 false；启用只授权规格分析，不自动运行模型/接口或业务构建。 */
  enabled: boolean;
  services: ContractService[];
  specs: ContractSpec[];
  clients: {
    fromService: string;
    symbol: string;
    toService: string;
    environment: string;
  }[];
  channels: {
    id: string;
    broker: string;
    topic: string;
    version: string;
    repositories: string[];
  }[];
  /** 消息端点到通道的显式绑定；旧配置缺省不创建任何绑定。 */
  channelBindings?: ContractChannelBinding[];
  maxFiles: number;
  /** 实际选定源码 UTF-8 字节总数，默认 32 MB，不用字符串长度推算。 */
  maxInputBytes: number;
  /** JSON 协议输出字节上限；溢出保存失败，不截断半份图冒充完整结果。 */
  maxOutputBytes: number;
  /** JSON AST 和派生 schema 节点的整次上限；Proto token 另受有界倍数限制。 */
  maxNodes: number;
  maxOperations: number;
  maxRelations: number;
  maxReferences: number;
  maxSchemaDepth: number;
  timeoutMs: number;
  /** 只指定固定 JDK 助手运行时；未配置使用 java/JDK17，不能注入任意参数。 */
  java?: { javaExe: string; helperDirectory?: string; languageLevel: "17" | "21" };
}
/** offset 是 UTF-16，与 JS 字符串一致；行列由共用 semantic-source 转换。 */
export interface ContractSource extends SemanticAnchor {
  /** 原文包含起点、不包含终点，禁止拆开 Unicode 代理对或 CRLF。 */
  start: number;
  end: number;
  pointer: string;
  provider: "native-openapi-json" | "protobufjs";
  providerVersion: string;
}
export type ContractScalar = string | number | boolean | null;
/** 单层已支持 schema 信息；复杂表达式保持 gaps，不误报结构完全受支持。 */
export interface ContractSchema {
  id: string;
  serviceId: string;
  name: string;
  kind: "json-schema" | "proto-message" | "proto-field" | "proto-enum";
  attributes: Record<string, ContractScalar | ContractScalar[]>;
  source: ContractSource;
  gaps: string[];
}
/** 第一批输出始终 declared/specification；双边静态代码关系由 CONTRACT-2 后续提供。 */
export interface ContractOperation {
  id: string;
  stableId: string;
  serviceId: string;
  grade: "declared";
  direction: "specification";
  protocol: "http" | "rpc";
  signature: {
    name: string;
    method: string;
    path: string;
    environment: string;
    version: string;
    requestType: string | null;
    responseType: string | null;
    requestStream: boolean;
    responseStream: boolean;
  };
  source: ContractSource;
  schemaIds: string[];
  /** 每个 schema 的请求/响应使用位置；无 schema 的响应也保留状态和媒体类型。 */
  bindings: {
    location: "query" | "path" | "header" | "cookie" | "request-body" | "response";
    name: string;
    required: boolean | null;
    status: string | null;
    mediaType: string | null;
    schemaId: string | null;
    source: ContractSource;
  }[];
  gaps: string[];
}
/** 规格内引用，不能展示为一个微服务实际调用另一个微服务。 */
export interface ContractRelation {
  id: string;
  kind: "schema-reference" | "schema-child" | "rpc-request" | "rpc-response" | "field-type";
  grade: "declared";
  from: string;
  to: string;
  source: ContractSource;
  target: ContractSource;
}
export interface ContractCoverage {
  fileId: string;
  serviceId: string;
  format: ContractFormat;
  contentHash: string | null;
  status: "parsed" | "partial" | "parse-error" | "missing" | "truncated" | "budget-excluded" | "service-ambiguous" | "outside-service" | "failed" | "timeout";
  reasons: string[];
}
export interface ContractGraph {
  version: 1 | 2 | 3;
  kind: "contract-graph";
  projectId: string;
  basisHash: string;
  /** complete 只表示已声明规格的支持子集完成，不表示实际服务/消费者已覆盖。 */
  status: "complete" | "partial";
  operations: ContractOperation[];
  schemas: ContractSchema[];
  relations: ContractRelation[];
  coverage: ContractCoverage[];
  services: {
    id: string;
    indexedFiles: number;
    ambiguousFiles: number;
    missingRoots: string[];
    unsupportedAdapters: ContractAdapter[];
  }[];
  limitations: string[];
  /** v2 才出现：Java 事实、HTTP endpoint 和精确双边关系。v1 历史规格格式保持可读。 */
  http?: ContractHttpGraph;
  /** v3固定同时包含http与messages，完整共同Java事实保存在messages.facts。 */
  messages?: ContractMessageGraph;
}
/** worker 只接收当前选定规格正文，不获得本机配置、凭证、源码根或任意读取路径。 */
export interface ContractInput {
  projectId: string;
  basisHash: string;
  config: ContractConfig;
  files: {
    spec: ContractSpec;
    source: SourceFile;
  }[];
  coverage: ContractCoverage[];
  services: ContractGraph["services"];
}
/** 严格 JSON 的位置 AST；Map 防止 __proto__ 等键改变 JS 对象原型。 */
export interface ContractJsonNode {
  kind: "object" | "array" | "string" | "number" | "boolean" | "null";
  start: number;
  end: number;
  pointer: string;
  scalar?: ContractScalar;
  properties?: Map<string, {
    keyStart: number;
    keyEnd: number;
    value: ContractJsonNode;
  }>;
  items?: ContractJsonNode[];
}
/** manifest 只绑定五份负载，生产者归属另覆盖 start 和 manifest 本身。 */
export interface ContractManifest {
  version: 1 | 2 | 3;
  kind: "contract-manifest";
  projectId: string;
  basisHash: string;
  status: "complete" | "partial";
  files: {
    path: string;
    sha256: string;
    bytes: number;
  }[];
}
/** 固定契约生产者的归属格式，与旧 SemanticGraph 清单分开，不能混淆生产协议。 */
export interface ContractArtifact {
  version: 1 | 2 | 3;
  producer: "native-contract-spec";
  producerVersion: "contract-artifact-v1" | "contract-artifact-v2" | "contract-artifact-v3";
  kind: "contract-graph";
  artifactId: string;
  projectId: string;
  basisHash: string;
  manifestPath: string;
  manifestHash: string;
  createdAt: string;
  files: {
    path: string;
    sha256: string;
    bytes: number;
  }[];
  dependencies: {
    kind: "source-snapshot";
    sha256: string;
  }[];
  rebuild: {
    mode: "explicit-contract-build";
    network: false;
  };
}
