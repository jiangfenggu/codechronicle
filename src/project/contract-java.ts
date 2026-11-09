/** Java HTTP 契约编排与缓存重验：按显式服务/仓库选择源码，调用固定助手，使用同一纯匹配器验证结果。 */
import { parseSemanticConfig } from "./semantic-config";
import { inspectJavaHelper } from "./semantic-tools";
import { SemanticToolError, executeJavaSemantic } from "./semantic-process";
import { analyzeJavaContracts, validateStoredJavaFacts } from "./contract-java-facts";
import { matchJavaHttp } from "./contract-java-match";
import type { ContractInput, ContractGraph, ContractAdapter } from "./contract-types";
import type { ContractJavaSelection, ContractHttpGraph, JavaContractFacts } from "./contract-java-types";
import type { ProjectIndex } from "./types";
/** v2 仅在配置明确启用 Java adapter 时出现，普通规格图继续使用 v1。 */
export const hasJavaContracts = (input: ContractInput) => input.config.services.some(service => service.adapters.some(adapter => ["spring-web", "openfeign"].includes(adapter)));
/** 规格输出先占用整次图预算，HTTP 不能另拿一份完整额度。 */
function remainingConfig(input: ContractInput, specification: Pick<ContractGraph, "operations" | "schemas" | "relations">) {
  return { ...input.config, maxNodes: Math.max(0, input.config.maxNodes - specification.schemas.length),
    maxOperations: Math.max(0, input.config.maxOperations - specification.operations.length), maxRelations: Math.max(0, input.config.maxRelations - specification.relations.length) };
}
/** 规格先使用预算，Java 文件继续消耗同一总文件/正文预算，不打开索引之外的依赖。 */
export function selectJavaContracts(index: ProjectIndex, input: ContractInput, adapters: ContractAdapter[] = ["spring-web", "openfeign"]): ContractJavaSelection {
  const config = parseSemanticConfig({ enabled: true, providers: ["java"], java: input.config.java ?? {}, timeoutMs: input.config.timeoutMs, maxInputBytes: input.config.maxInputBytes, maxOutputBytes: input.config.maxOutputBytes })!;
  const groups: ContractJavaSelection["groups"] = [], coverage: ContractJavaSelection["coverage"] = [];
  const services = input.config.services, owners = (id: string) => services.filter(service => service.roots.some(root => id === root || id.startsWith(root + "/")));
  let count = input.files.length, bytes = input.files.reduce((sum, item) => sum + item.source.bytes, 0);
  for (const service of services.filter(service => service.adapters.some(adapter => adapters.includes(adapter)))) {
    const matches = index.files.filter(file => /\.java$/i.test(file.path) && service.roots.some(root => file.id === root || file.id.startsWith(root + "/")));
    const omissions = index.omissions.filter(item => /\.java$/i.test(item.path) && service.roots.some(root => item.path === root || item.path.startsWith(root + "/")) && !matches.some(file => file.id === item.path));
    for (const omitted of omissions)
      coverage.push({ serviceId: service.id, fileId: omitted.path, contentHash: null, status: "missing", reasons: ["java-omitted-from-index"] });
    if (!matches.length && !omissions.length)
      coverage.push({ serviceId: service.id, fileId: `${service.roots[0]}/<no-java-input>`, contentHash: null, status: "missing", reasons: ["java-input-missing"] });
    for (const file of matches) {
      const row: ContractJavaSelection["coverage"][number] = { serviceId: service.id, fileId: file.id, contentHash: file.hash, status: "parsed", reasons: [] };
      coverage.push(row);
      if (owners(file.id).length !== 1) {
        row.status = "service-ambiguous";
        row.reasons = ["overlapping-service-roots"];
        continue;
      }
      if (file.truncated) {
        row.status = "truncated";
        row.reasons = ["indexed-java-truncated"];
        continue;
      }
      if (count >= input.config.maxFiles || bytes + file.bytes > input.config.maxInputBytes) {
        row.status = "budget-excluded";
        row.reasons = ["java-input-budget"];
        continue;
      }
      count++;
      bytes += file.bytes;
      let group = groups.find(group => group.serviceId === service.id && group.repository === file.repo);
      if (!group) {
        group = { serviceId: service.id, repository: file.repo, files: [] };
        groups.push(group);
      }
      group.files.push(file);
    }
  }
  return { config, groups, coverage };
}
/**
 * 首次/显式重建按组调用助手；一次失败不伪造事实，完整覆盖继续列出失败文件。
 * @param index 已有原生索引，不能从解析器内部补读磁盘。
 * @param input 显式配置和规格输入，提供整次共享预算。
 * @param specification 已解析规格图，Java 只消耗其剩余操作/节点/关系预算。
 * @param signal 任务取消令牌，传入每次 Java 子进程。
 * @param timeoutMs 整次构建扣除规格解析后剩余的毫秒数。
 * @returns Java 事实、endpoint、唯一静态关联与所有未完成覆盖。
 */
export async function buildJavaHttp(index: ProjectIndex, input: ContractInput, specification: ContractGraph, signal?: AbortSignal, timeoutMs = input.config.timeoutMs): Promise<ContractHttpGraph> {
  const selection = selectJavaContracts(index, input), facts: JavaContractFacts[] = [];
  const budget = remainingConfig(input, specification), nodeBudget = Math.floor(budget.maxNodes / Math.max(1, selection.groups.length)), started = performance.now();
  for (const group of selection.groups) {
    signal?.throwIfAborted();
    const remaining = timeoutMs - (performance.now() - started);
    if (nodeBudget < 1) {
      for (const row of selection.coverage.filter(row => row.serviceId === group.serviceId && group.files.some(file => file.id === row.fileId))) {
        row.status = "budget-excluded";
        row.reasons = ["java-node-budget"];
      }
      continue;
    }
    if (remaining <= 0) {
      for (const row of selection.coverage.filter(row => row.serviceId === group.serviceId && group.files.some(file => file.id === row.fileId))) {
        row.status = "timeout";
        row.reasons = ["java-total-time-budget"];
      }
      continue;
    }
    try {
      facts.push(await analyzeJavaContracts(group.files, group.serviceId, group.repository, { ...selection.config, timeoutMs: Math.max(1, Math.floor(remaining)) }, nodeBudget, input.config.maxSchemaDepth, signal));
    }
    catch (error) {
      if (signal?.aborted)
        throw error;
      const status = error instanceof SemanticToolError && ["timeout", "tool-unavailable"].includes(error.category) ? error.category as "timeout" | "tool-unavailable" : "failed";
      for (const row of selection.coverage.filter(row => row.serviceId === group.serviceId && group.files.some(file => file.id === row.fileId))) {
        row.status = status;
        row.reasons = [`java-contract-${status}`];
      }
    }
  }
  return matchJavaHttp(budget, facts, selection.coverage);
}
/**
 * 当前性只校验本机已构建助手，不为了 inspect 启动 Java。实际 build 缓存命中另行 probe。
 * @param raw 未信任的 http.json 反序列化结果。
 * @param index 当前索引，决定唯一允许的来源集合。
 * @param input 固定配置与输入摘要。
 * @param specification 规格图，决定 HTTP 可用的剩余预算。
 * @returns 对事实重新校验并重算匹配后的同一结果。
 * @throws 工具摘要、来源、覆盖、匹配或预算与记录不符时拒绝；不会修补缓存。
 */
export function validateJavaHttp(raw: unknown, index: ProjectIndex, input: ContractInput, specification: ContractGraph, verifySealedTool?: (tool: JavaContractFacts["tool"]) => boolean): ContractHttpGraph {
  if (!raw || typeof raw !== "object" || Object.keys(raw).sort().join(",") !== "coverage,endpoints,facts,kind,limitations,relations,unresolved,version")
    throw new Error("HTTP 契约结构无效");
  const graph = raw as ContractHttpGraph, selection = selectJavaContracts(index, input), budget = remainingConfig(input, specification);
  const nodeBudget = Math.floor(budget.maxNodes / Math.max(1, selection.groups.length));
  if (graph.version !== 1 || graph.kind !== "java-http-contracts" || !Array.isArray(graph.facts) || graph.facts.length > selection.groups.length || !Array.isArray(graph.coverage) || graph.coverage.length !== selection.coverage.length)
    throw new Error("HTTP 契约范围无效");
  const seen = new Set<string>(), baseCoverage = structuredClone(selection.coverage);
  for (const facts of graph.facts) {
    const group = selection.groups.find(group => group.serviceId === facts.serviceId && group.repository === facts.repository), key = `${facts.serviceId}\0${facts.repository}`;
    if (!group || seen.has(key) || !facts.tool || Object.keys(facts.tool).sort().join(",") !== "helperHash,providerId,providerVersion,runtimeVersion" ||
      facts.tool.providerId !== "java-jdk-semantic" || facts.tool.providerVersion !== "java-jdk-semantic-v1" || typeof facts.tool.runtimeVersion !== "string" || !/^[0-9][A-Za-z0-9.+_-]{0,99}$/.test(facts.tool.runtimeVersion) ||
      (verifySealedTool ? !verifySealedTool(facts.tool) : inspectJavaHelper(selection.config.java.helperDirectory).helperHash !== facts.tool.helperHash))
      throw new Error("HTTP 契约助手或范围变化");
    if (nodeBudget < 1)
      throw new Error("HTTP 契约超出剩余节点预算");
    validateStoredJavaFacts(facts, group.files, nodeBudget, input.config.maxSchemaDepth);
    seen.add(key);
  }
  graph.coverage.forEach((row, i) => {
    const original = baseCoverage[i]!;
    if (row.fileId !== original.fileId || row.serviceId !== original.serviceId || row.contentHash !== original.contentHash)
      throw new Error("HTTP 契约覆盖身份无效");
    const group = selection.groups.find(group => group.serviceId === row.serviceId && group.files.some(file => file.id === row.fileId));
    if (group && !seen.has(`${group.serviceId}\0${group.repository}`)) {
      if (nodeBudget < 1) {
        if (row.status !== "budget-excluded" || JSON.stringify(row.reasons) !== JSON.stringify(["java-node-budget"]))
          throw new Error("HTTP 契约预算覆盖不符");
        baseCoverage[i] = structuredClone(row);
        return;
      }
      if (!["failed", "timeout", "tool-unavailable"].includes(row.status) || JSON.stringify(row.reasons) !== JSON.stringify([row.status === "timeout" && row.reasons[0] === "java-total-time-budget" ? "java-total-time-budget" : `java-contract-${row.status}`]))
        throw new Error("HTTP 契约失败覆盖不符");
      baseCoverage[i] = structuredClone(row);
    }
  });
  const rebuilt = matchJavaHttp(budget, graph.facts, baseCoverage);
  if (JSON.stringify(rebuilt) !== JSON.stringify(graph))
    throw new Error("HTTP 契约结果不能从原事实重现");
  return graph;
}
/** 合并后的 complete 不隐藏失败规格、HTTP 覆盖或未绑定客户端；语义限制始终保留。 */
export function combinedContractStatus(graph: ContractGraph, input: ContractInput, http: ContractHttpGraph): "complete" | "partial" {
  const unsupported = graph.services.some(service => service.unsupportedAdapters.some(adapter => !["spring-web", "openfeign"].includes(adapter)) || service.missingRoots.length || service.ambiguousFiles);
  const missing = input.config.services.some(service => !input.config.specs.some(spec => spec.serviceId === service.id) && !service.adapters.some(adapter => ["spring-web", "openfeign"].includes(adapter)));
  return graph.coverage.some(row => row.status !== "parsed") || http.coverage.some(row => row.status !== "parsed") || http.unresolved.length || http.limitations.some(value => value.startsWith("client-symbol-not-bound:")) || unsupported || missing || input.config.channels.length ? "partial" : "complete";
}
/** 完整缓存也探测实际 JDK 身份；不把同名 java 可执行文件当作永久不变。 */
export async function javaHttpToolCurrent(graph: ContractHttpGraph, index: ProjectIndex, input: ContractInput, signal?: AbortSignal): Promise<boolean> {
  try {
    const response = await executeJavaSemantic(selectJavaContracts(index, input).config, { action: "probe" }, signal);
    return graph.facts.every(facts => JSON.stringify(facts.tool) === JSON.stringify(response.tool));
  }
  catch (error) {
    if (signal?.aborted)
      throw error;
    return false;
  }
}
