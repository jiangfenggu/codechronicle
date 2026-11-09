/** 契约解析共用预算、来源和结果收集器；提供器只贡献声明，不授予知识资格或跨仓库读取权。 */
import { hash } from "./paths";
import { semanticOffsetAnchor } from "./semantic-source";
import type { ContractCoverage, ContractGraph, ContractInput, ContractOperation, ContractRelation, ContractSchema, ContractSource } from "./contract-types";
import type { SourceFile } from "./types";
export const CONTRACT_VERSION = "contract-spec-v1";
export const OPENAPI_VERSION = "openapi-json-v1";
export const PROTO_VERSION = "protobufjs-8.8.1-source-v1";
/** 所有 ID 包含项目/服务作用域与来源位置；稳定操作身份另外保存，不覆盖同名声明。 */
export const contractId = (kind: string, project: string, service: string, body: unknown): string => hash(JSON.stringify([CONTRACT_VERSION, kind, project, service, body]));
/** 固定范围转换，不从格式化后的 JSON 猜行号。 */
export function contractSource(source: SourceFile, start: number, end: number, pointer: string, format: "openapi" | "proto"): ContractSource {
  return { ...semanticOffsetAnchor(source, start, end), start, end, pointer, provider: format === "openapi" ? "native-openapi-json" : "protobufjs", providerVersion: format === "openapi" ? OPENAPI_VERSION : PROTO_VERSION };
}
/** 可共享的解析收集器；每种上限针对整次构建，遇到限制就标 partial，不能悄悄丢弃分母。 */
export class ContractCollector {
  readonly graph: ContractGraph;
  readonly started = performance.now();
  parsedNodes = 0;
  referenceCount = 0;
  private readonly schemaIds = new Set<string>();
  private readonly relationIds = new Set<string>();
  constructor(readonly input: ContractInput) {
    this.graph = { version: 1, kind: "contract-graph", projectId: input.projectId, basisHash: input.basisHash, status: "complete", operations: [], schemas: [], relations: [],
      coverage: input.coverage.map(row => ({ ...row, reasons: [...row.reasons] })), services: input.services, limitations: ["specification-declarations-only", "runtime-and-consumer-code-not-verified"] };
  }
  /** 合并原因并使其归属到正确规格，不能将另一服务同名文件的错误覆盖到当前服务。 */
  gap(serviceId: string, fileId: string, reason: string): void {
    const row = this.graph.coverage.find(item => item.serviceId === serviceId && item.fileId === fileId);
    if (!row)
      throw new Error("contract-coverage-missing");
    if (row.status === "parsed")
      row.status = "partial";
    if (!row.reasons.includes(reason) && row.reasons.length < 100)
      row.reasons.push(reason);
  }
  check(): void {
    if (performance.now() - this.started > this.input.config.timeoutMs)
      throw new Error("contract-time-budget");
  }
  addSchema(value: ContractSchema): boolean {
    this.check();
    if (this.schemaIds.has(value.id))
      return true;
    if (this.graph.schemas.length >= this.input.config.maxNodes) {
      this.gap(value.serviceId, value.source.fileId, "schema-budget-excluded");
      return false;
    }
    this.graph.schemas.push(value);
    this.schemaIds.add(value.id);
    for (const gap of value.gaps)
      this.gap(value.serviceId, value.source.fileId, gap);
    return true;
  }
  addOperation(value: ContractOperation): boolean {
    this.check();
    if (this.graph.operations.length >= this.input.config.maxOperations) {
      this.gap(value.serviceId, value.source.fileId, "operation-budget-excluded");
      return false;
    }
    this.graph.operations.push(value);
    for (const gap of value.gaps)
      this.gap(value.serviceId, value.source.fileId, gap);
    return true;
  }
  relation(kind: ContractRelation["kind"], from: ContractSchema | ContractOperation, to: ContractSchema, source = from.source): void {
    this.check();
    if (this.graph.relations.length >= this.input.config.maxRelations) {
      this.gap(from.serviceId, source.fileId, "relation-budget-excluded");
      return;
    }
    const body = { kind, grade: "declared" as const, from: from.id, to: to.id, source, target: to.source };
    const id = contractId("relation", this.input.projectId, from.serviceId, body);
    if (!this.relationIds.has(id)) {
      this.relationIds.add(id);
      this.graph.relations.push({ id, ...body });
    }
  }
  reference(serviceId: string, fileId: string): boolean {
    this.check();
    if (++this.referenceCount > this.input.config.maxReferences) {
      this.gap(serviceId, fileId, "reference-budget-excluded");
      return false;
    }
    return true;
  }
  /** 将所有同稳定身份的声明保留并标歧义；绝不能用 Map 的最后一个值覆盖其他 handler。 */
  finish(): ContractGraph {
    // 达到共享 ref 预算后尚未访问的文件也必须标缺口，不能只让第一个超限文件承担全部遗漏。
    if (this.referenceCount > this.input.config.maxReferences)
      for (const row of this.graph.coverage)
        if (row.status === "parsed")
          this.gap(row.serviceId, row.fileId, "reference-budget-excluded");
    const groups = new Map<string, ContractOperation[]>();
    for (const op of this.graph.operations) {
      const group = groups.get(op.stableId) ?? [];
      group.push(op);
      groups.set(op.stableId, group);
    }
    for (const group of groups.values())
      if (group.length > 1)
        for (const op of group) {
          op.gaps.push("duplicate-operation-identity");
          this.gap(op.serviceId, op.source.fileId, "duplicate-operation-identity");
        }
    for (const node of [...this.graph.operations, ...this.graph.schemas]) {
      const coverage = this.graph.coverage.find(row => row.serviceId === node.serviceId && row.fileId === node.source.fileId)!;
      if (coverage.status !== "parsed" && !node.gaps.includes("file-coverage-incomplete"))
        node.gaps.push("file-coverage-incomplete");
    }
    if (this.input.config.clients.length)
      this.graph.limitations.push("client-symbol-binding-not-implemented");
    if (this.input.config.channels.length)
      this.graph.limitations.push("message-channel-binding-not-implemented");
    const missingSpecs = this.graph.services.filter(item => !this.input.config.specs.some(spec => spec.serviceId === item.id));
    if (!this.input.config.specs.length || missingSpecs.length)
      this.graph.limitations.push("declared-services-without-specifications");
    const serviceGap = !this.input.config.specs.length || missingSpecs.length || this.graph.services.some(item => item.missingRoots.length || item.ambiguousFiles || item.unsupportedAdapters.length);
    this.graph.status = this.graph.coverage.some(row => row.status !== "parsed") || serviceGap || this.input.config.clients.length || this.input.config.channels.length ? "partial" : "complete";
    this.graph.limitations.push("complete-means-selected-specification-subset-only");
    return this.graph;
  }
}
/** 设置文件解析失败时保留覆盖行与固定原因，错误消息不回显整段源码或不可信库异常。 */
export function contractParseFailure(row: ContractCoverage, error: unknown): void {
  const reason = error instanceof Error && /^[a-z][a-z0-9-]{0,100}$/.test(error.message) ? error.message : "spec-parse-failed";
  row.status = reason.includes("budget") ? "budget-excluded" : "parse-error";
  row.reasons.push(reason);
}
