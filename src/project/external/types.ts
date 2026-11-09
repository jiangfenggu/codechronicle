import type { HttpNetwork } from "../../ai/http";

export const KNOWLEDGE_TASKS = ["ask", "explain", "audit", "develop", "knowledge-extract", "experience-extract"] as const;
export type KnowledgeTask = typeof KNOWLEDGE_TASKS[number];
export const KNOWLEDGE_CAPABILITIES = ["search", "read", "relations"] as const;
export type KnowledgeCapability = typeof KNOWLEDGE_CAPABILITIES[number];
export type KnowledgeRequirement = "optional" | "required" | "disabled";

export interface KnowledgeAssetConfig {
  id: string;
  kind: "wiki" | "code";
  repositories: string[];
  pathPrefix?: string;
  capabilities: KnowledgeCapability[];
  tasks: Partial<Record<KnowledgeTask, KnowledgeRequirement>>;
}

export interface KnowledgeServiceConfig extends HttpNetwork {
  id: string;
  type: "tencentdb-agent-memory";
  enabled: boolean;
  baseUrl?: string;
  namespace?: string;
  apiKeyEnv?: string;
  assets: KnowledgeAssetConfig[];
  timeoutMs: number;
  maxResults: number;
  maxContextChars: number;
  maxQueryChars: number;
  maxResponseBytes: number;
  wikiSearch: { hop: number; decay: number; minScore: number };
}

/** Opaque remote versions describe the service snapshot, not a verified local commit. */
export interface KnowledgeStatus {
  ready: boolean;
  capabilities: KnowledgeCapability[];
  version?: string;
  commit?: string;
}
export interface KnowledgeHit { location: string; title: string; snippet: string; score?: number }
export interface KnowledgeSearch { hits: KnowledgeHit[]; text?: string }
export interface KnowledgeDocument { location: string; text: string }

/** The core cannot invoke provider commands, ingestion, writes or native memory decisions. */
export interface KnowledgeProvider {
  status(asset: KnowledgeAssetConfig): Promise<KnowledgeStatus>;
  search(asset: KnowledgeAssetConfig, query: string): Promise<KnowledgeSearch>;
  read(asset: KnowledgeAssetConfig, locations: string[]): Promise<KnowledgeDocument[]>;
  relations(asset: KnowledgeAssetConfig, query: string): Promise<string>;
}
export type KnowledgeProviderFactory = (config: KnowledgeServiceConfig) => KnowledgeProvider;

export interface ExternalPage {
  reference: string;
  provider: string;
  service: string;
  namespaceHash: string;
  asset: string;
  kind: "wiki-page";
  location: string;
  retrievedAt: string;
  version?: string;
  contentHash: string;
  text: string;
}
export interface ExternalCodeHint {
  service: string;
  asset: string;
  file: string;
  hash: string;
  operation: "search" | "relations";
  version?: string;
  remoteCommit?: string;
}
export interface ExternalCoverage {
  service: string;
  asset: string;
  requirement: KnowledgeRequirement;
  capabilities: KnowledgeCapability[];
  completed: KnowledgeCapability[];
  status: "available" | "unavailable" | "not-ready" | "unsupported" | "empty" | "mapping-rejected" | "budget-exceeded";
  results: number;
  gaps: string[];
  version?: string;
  commit?: string;
  queryTruncated: boolean;
}
export interface ExternalMaterial { pages: ExternalPage[]; hints: ExternalCodeHint[]; coverage: ExternalCoverage[]; budget: number }
export interface ExternalUsedPage extends Omit<ExternalPage, "text"> {
  excerptHash: string;
  excerptChars: number;
  startChar: number;
  endChar: number;
  truncated: boolean;
}
export interface ExternalTrace {
  version: 1;
  config: string;
  sources: ExternalUsedPage[];
  hints: ExternalCodeHint[];
  coverage: ExternalCoverage[];
  budget: number;
}
