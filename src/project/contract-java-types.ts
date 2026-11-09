/** Java HTTP 契约事实 DTO：语法事实、框架解释和实际匹配分层，未知值从不转成默认 GET 或空路径。 */
import type { SemanticAnchor, SemanticToolIdentity, SemanticConfig } from "./semantic-types";
import type { SourceFile } from "./types";
export interface JavaContractSource extends SemanticAnchor {
  start: number;
  end: number;
}
/** 固定 Java 语法子集，数值仅保留源码文本，禁止执行。 */
export interface JavaContractExpression {
  source: JavaContractSource;
  kind: "string" | "boolean" | "number" | "name" | "concat" | "group" | "array" | "unknown";
  value: string | boolean | null;
  children: JavaContractExpression[];
}
export interface JavaContractAnnotation {
  source: JavaContractSource;
  name: string;
  arguments: {
    name: string;
    expression: JavaContractExpression;
  }[];
}
export interface JavaContractType {
  source: JavaContractSource;
  name: string;
  qualifiedName: string;
  kind: "CLASS" | "INTERFACE" | "ENUM" | "ANNOTATION_TYPE" | "RECORD";
  modifiers: string[];
  parents: string[];
  typeParameters: string[];
  annotations: JavaContractAnnotation[];
  fields: {
    source: JavaContractSource;
    name: string;
    type: string;
    modifiers: string[];
    initializer: JavaContractExpression | null;
  }[];
  methods: {
    source: JavaContractSource;
    name: string;
    returnType: string;
    parameterTypes: string[];
    typeParameters: string[];
    modifiers: string[];
    annotations: JavaContractAnnotation[];
  }[];
}
export interface JavaContractFacts {
  version: 1;
  kind: "java-contract-facts";
  serviceId: string;
  repository: string;
  tool: SemanticToolIdentity;
  types: JavaContractType[];
  files: {
    fileId: string;
    contentHash: string;
    packageName: string;
    imports: {
      source: JavaContractSource;
      name: string;
      isStatic: boolean;
    }[];
    status: "parsed" | "parse-error" | "budget-excluded";
    syntaxErrors: number;
  }[];
}
export interface ContractJavaSelection {
  config: SemanticConfig;
  groups: {
    serviceId: string;
    repository: string;
    files: SourceFile[];
  }[];
  coverage: ContractHttpGraph["coverage"];
}
/** 每个 endpoint 保留类、方法、注解及常量依据；静态连接也不代表网络/运行时已经验证。 */
export interface ContractHttpEndpoint {
  id: string;
  serviceId: string;
  direction: "provider" | "client";
  symbol: string;
  methodName: string;
  methodSignature: string;
  httpMethod: string;
  path: string;
  environment: string | null;
  targetService: string | null;
  source: JavaContractSource;
  evidence: JavaContractSource[];
  /** 支持规则和必要上下文完整才为 true；它不代表网络/业务验证通过。 */
  eligible: boolean;
  gaps: string[];
}
export interface ContractHttpGraph {
  version: 1;
  kind: "java-http-contracts";
  /** 输入范围内的原始语法事实和实际助手身份，缓存匹配可据此重算。 */
  facts: JavaContractFacts[];
  endpoints: ContractHttpEndpoint[];
  relations: {
    id: string;
    grade: "static-linked";
    client: string;
    provider: string;
    environment: string;
    assumptions: string[];
  }[];
  unresolved: {
    client: string;
    reason: string;
    candidates: string[];
  }[];
  coverage: {
    serviceId: string;
    fileId: string;
    contentHash: string | null;
    status: "parsed" | "partial" | "missing" | "truncated" | "service-ambiguous" | "budget-excluded" | "tool-unavailable" | "timeout" | "failed";
    reasons: string[];
  }[];
  limitations: string[];
}
