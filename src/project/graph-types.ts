/** 语言图提供器共用的来源 DTO；Java 对照：接口契约，不能代替缓存的运行时校验。 */
import type { FileLanguage } from "../languages/registry";
import type { GraphConfig, ProjectIndex, SourceFile } from "./types";

export interface GraphNode { id: string; kind: "file" | "symbol"; file: string; name: string; startLine: number; endLine: number; hash: string }
export interface GraphEdge { from: string; to: string; kind: "imports" | "calls"; file: string; line: number; column: number; resolution: "static-binding" }
export interface GraphCoverage {
  supportedFiles: number; analyzedFiles: number; unsupportedFiles: string[];
  unresolvedImports: number; unresolvedCalls: number; parseErrors: number; limitations: string[];
}
/** 每个文件独立描述当前能力；结构图不证明运行行为或业务正确。 */
export interface GraphFileCapability {
  fileId: string;
  contentHash: string;
  language: FileLanguage;
  providerId: string | null;
  providerVersion: string | null;
  capability: "static-graph";
  status: "analyzed" | "partial" | "parse-error" | "semantic-unsupported" | "disabled" | "budget-excluded";
  parseErrors: number;
  sourceRange: { startLine: number; endLine: number };
}
export interface GraphProviderIdentity { id: string; version: string }
export interface CodeGraph {
  version: 1;
  parser: string;
  basis: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  coverage: GraphCoverage;
  providers: GraphProviderIdentity[];
  fileCapabilities: GraphFileCapability[];
}
/** 提供器只能读传入索引，输出统一节点、边、计数与逐文件诊断；不能自行补读磁盘。 */
export interface GraphContribution {
  nodes: GraphNode[];
  edges: GraphEdge[];
  coverage: GraphCoverage;
  fileDiagnostics: { fileId: string; parseErrors: number }[];
}
export interface StaticGraphProvider extends GraphProviderIdentity {
  supports(file: SourceFile): boolean;
  analyze(index: ProjectIndex, config: GraphConfig): GraphContribution;
}
