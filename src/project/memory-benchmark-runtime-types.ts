/** E4b-R2 执行 DTO；与 R1 准备格式分离，未知指标必须保留 null。 */
import type { EmbeddingRequestReceipt } from "./embedding-execution";
import type { BenchmarkInput } from "./memory-benchmark-types";
import type { ScenarioResult } from "./types";

export const BENCHMARK_ARMS = ["lexical", "real-cold", "real-hot", "real-rebuilt"] as const;
export type BenchmarkArm = typeof BENCHMARK_ARMS[number];
export interface BenchmarkNativeSnapshot {
  configPath: string;
  configHash: string;
  parsedConfigHash: string;
  root: string;
  output: string;
  projectId: string;
  baselineHash: string;
  indexHash: string;
  retrievalPolicyHash: string;
  ledgerHash: string;
  files: { path: string; sha256: string | null }[];
  memories: { reference: string; revisionHash: string; textHash: string }[];
}
export interface BenchmarkBinding {
  version: 1;
  kind: "memory-benchmark-binding";
  planHash: string;
  protocolHash: string;
  files: { path: string; sha256: string; bytes: number }[];
  native: BenchmarkNativeSnapshot;
  execution: "explicit-run-required";
  restrictions: "bm25-declared-sources-and-memories-v1";
}
export interface BenchmarkRequestRecord {
  version: 1;
  id: string;
  observationId: string;
  reservedAt: string;
  bodyHash: string;
  bodyBytes: number;
  inputBytes: number;
  inputs: BenchmarkInput[];
  positions: number[];
}
export interface BenchmarkReceiptRecord extends EmbeddingRequestReceipt { version: 1; id: string; finishedAt: string }
export interface BenchmarkObservation {
  version: 1;
  id: string;
  taskId: string;
  repetition: number;
  arm: BenchmarkArm;
  status: "pending" | "running" | "completed" | "failed" | "blocked" | "interrupted";
  error: string | null;
  bindingHash: string;
  comparisonHash: string;
  sourceObservationHash: string | null;
  contextHash: string | null;
  contextChars: number | null;
  budget: number;
  baseAllowed: string[];
  classifications: { reference: string; result: ScenarioResult }[];
  eligible: string[];
  selected: string[];
  budgetOmitted: string[];
  candidates: { reference: string; textHash: string; lexicalScore: number }[];
  requests: number;
  inputBytes: number;
  cacheHits: number | null;
  cacheReferences: string[];
  vectorHashes: { path: string; sha256: string }[];
  elapsedMs: number;
  quarantine: "not-run" | "not-needed" | "completed" | "failed";
}
export class BenchmarkStop extends Error {
  constructor(readonly reason: "binding-invalid" | "budget-exhausted" | "input-invalid" | "cancelled" | "storage-invalid") {
    super(`E4b ${reason}`);
  }
}
