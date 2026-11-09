/**
 * 深度语言分析的值对象：记录“解析了什么、依据是什么、哪些部分仍不知道”。
 *
 * 学习提示：TypeScript 的 interface/type 编译后会消失，类似 Java DTO 的设计图，
 * 并不会自动检查进程或 JSON 返回的数据。因此 semantic-validation.ts 还必须逐字段校验。
 * 本模块没有文件、进程或网络副作用，也不决定知识审核或代码合并资格。
 */
import type { SourceFile } from "./types";

/** 每种能力独立启用；没有登记的语言继续文本路径，不能冒充已经深度支持。 */
export type SemanticLanguage = "java" | "python" | "go";

/** 操作者配置；路径只决定可信工具在哪里，不允许仓库提供任意启动参数。 */
export interface SemanticConfig {
  enabled: boolean;
  providers: SemanticLanguage[];
  /** 毫秒，包含一次助手启动和分析；取消还可由上层 AbortSignal 提前触发。 */
  timeoutMs: number;
  maxInputBytes: number;
  maxOutputBytes: number;
  /** true 要求每个选中的支持文件完全完成；默认允许带明确缺口的辅助图。 */
  strict: boolean;
  /** Go不采用宿主默认平台；只运行预编译助手，构建工具另行明确调用。 */
  go?: { helperDirectory?: string; languageVersion: "1.22" | "1.23"; goos: string; goarch: string; tags: string[]; includeTests: boolean; moduleReplacements: { repository: string; importPath: string; moduleRoot: string }[] };
  java: {
    javaExe: string;
    /** 单独构建的固定助手包；undefined 使用工具自身 dist/parsers/java。 */
    helperDirectory?: string;
    languageLevel: "17" | "21";
  };
  /** Python 只用标准库 ast 解析；sourceRoots 是仓库内的模块根，不是任意磁盘路径。 */
  python: {
    pythonExe: string;
    languageVersion: "3.11" | "3.12";
    sourceRoots: string[];
  };
}

/** 与 JS 字符串一致的 UTF-16 位置；行列从 1 开始，结束为开区间。 */
export interface SemanticRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

/** 每个来源都含完整文件摘要，防止相同行号被套用到已经变化的源码。 */
export interface SemanticAnchor extends SemanticRange {
  fileId: string;
  contentHash: string;
}

export type SemanticNodeKind = "file" | "module" | "type" | "function" | "method" | "constructor" | "field";
export type SemanticEdgeKind = "imports" | "declares" | "references" | "calls" | "extends" | "implements";
export type SemanticResolution = "syntax-reference" | "static-binding" | "possible-dispatch";

/** 来源唯一的声明。scopeId 指向声明所属节点，而不是根据同名字符串猜测的父类。 */
export interface SemanticNode {
  id: string;
  language: string;
  kind: SemanticNodeKind;
  name: string;
  qualifiedName: string;
  signature: string;
  scopeId: string | null;
  source: SemanticAnchor;
}

/** 调用点和目标声明双边绑定；possible-dispatch 不进入默认确定调用补读。 */
export interface SemanticEdge {
  id: string;
  kind: SemanticEdgeKind;
  from: string;
  to: string;
  origin: SemanticAnchor;
  targetAnchor: SemanticAnchor;
  resolution: SemanticResolution;
  provider: string;
  ruleId: string;
  assumptions: string[];
}

/** 无法确定目标时保存缺口；表达式仅保存摘要，错误报告不回显源码正文。 */
export interface SemanticUnresolved {
  origin: SemanticAnchor;
  expressionHash: string;
  reason: string;
  candidateIds: string[];
}

export type SemanticFileStatus = "analyzed" | "partial" | "parse-error" | "semantic-unsupported" |
  "disabled" | "platform-excluded" | "budget-excluded" | "tool-unavailable" | "timeout" | "failed";

/** 语法和绑定分别报告：有语法树不代表所有调用都可解析。 */
export interface SemanticFileCoverage {
  fileId: string;
  contentHash: string;
  providerId: string | null;
  selected: boolean;
  status: SemanticFileStatus;
  syntaxErrors: number;
  bindingErrors: number;
  omissions: string[];
}

/** 助手返回的实际工具身份，不接受配置文件自报“已经用过某版本”。 */
export interface SemanticToolIdentity {
  providerId: string;
  providerVersion: string;
  runtimeVersion: string;
  helperHash: string;
}

/** 内部编排器构造的有限输入。readonly 防止意外改数组，不等于运行时权限隔离。 */
export interface SemanticInput {
  projectId: string;
  files: readonly SourceFile[];
  /** 辅助元数据只用于输入包映射，不能当作额外可调用源码。 */
  metadataFiles?: readonly SourceFile[];
  config: SemanticConfig;
  limits: { maxNodes: number; maxEdges: number };
}

/** 类似 Java 的任务取消令牌；Promise 表示异步完成，不代表另起一个业务线程。 */
export interface AnalysisControl { signal?: AbortSignal }

/** 一个提供器的完整贡献，接收方必须用本轮输入验证每个节点、边和覆盖记录。 */
export interface SemanticContribution {
  nodes: SemanticNode[];
  edges: SemanticEdge[];
  unresolved: SemanticUnresolved[];
  files: SemanticFileCoverage[];
  tool: SemanticToolIdentity;
  limitations: string[];
}

/** 固定 Strategy：不从项目目录加载可执行插件，新增语言需要显式注册及反例验收。 */
export interface SemanticProvider {
  id: string;
  version: string;
  supports(file: SourceFile): boolean;
  analyze(input: SemanticInput, control: AnalysisControl): Promise<SemanticContribution>;
}

/** 独立 v2 派生图，不扩写旧 CodeGraph v1 的含义。 */
export interface SemanticGraph {
  version: 2;
  kind: "semantic-graph";
  projectId: string;
  basisHash: string;
  inputHash: string;
  status: "complete" | "partial";
  providers: SemanticToolIdentity[];
  nodes: SemanticNode[];
  edges: SemanticEdge[];
  unresolved: SemanticUnresolved[];
  files: SemanticFileCoverage[];
  limitations: string[];
}
