/**
 * 显式Java契约联合编排。规格先消费预算，Java文件只选择一次，单次消息action同时返回HTTP需要的声明。
 * 普通旧HTTP入口保持原样；显式Kafka服务使用此内部入口产生v3原生产物。
 */
import { executeJavaSemantic, SemanticToolError } from "./semantic-process";
import { inspectJavaHelper } from "./semantic-tools";
import { selectJavaContracts } from "./contract-java";
import { matchJavaHttp } from "./contract-java-match";
import { matchJavaMessages } from "./contract-message-match";
import { validateJavaMessageFacts, validateStoredJavaMessageFacts } from "./contract-message-facts";
import type { ProjectIndex } from "./types";
import type { ContractInput, ContractGraph } from "./contract-types";
import type { ContractHttpGraph } from "./contract-java-types";
import type { JavaMessageFacts, ContractMessageGraph } from "./contract-message-types";

/** 仅显式Kafka适配器触发v3路径；channels声明自身不会启动消息解析。 */
export const hasJavaMessages = (input: ContractInput) => input.config.services.some(service => service.adapters.includes("spring-kafka"));

export interface CombinedJavaContracts { http: ContractHttpGraph; messages: ContractMessageGraph }
const httpService = (input: ContractInput, id: string) => input.config.services.some(service => service.id === id && service.adapters.some(a => a === "spring-web" || a === "openfeign"));
const messageService = (input: ContractInput, id: string) => input.config.services.some(service => service.id === id && service.adapters.includes("spring-kafka"));
const selectionFor = (index: ProjectIndex, input: ContractInput) => selectJavaContracts(index, input, ["spring-web", "openfeign", "spring-kafka"]);
const remaining = (input: ContractInput, specification: ContractGraph) => ({ ...input.config,
    maxNodes: Math.max(0, input.config.maxNodes - specification.schemas.length),
    maxOperations: Math.max(0, input.config.maxOperations - specification.operations.length),
    maxRelations: Math.max(0, input.config.maxRelations - specification.relations.length) });

/** 双匹配器共享选定资料和剩余产物容量；HTTP优先消耗额度，消息不重新拿满额度。 */
function match(input: ContractInput, specification: ContractGraph, facts: JavaMessageFacts[], coverage: ContractMessageGraph["coverage"], signal?: AbortSignal, timeoutMs = input.config.timeoutMs): CombinedJavaContracts {
    const started = performance.now();
    if (timeoutMs <= 0) throw new Error("java-combined-match-time-budget");
    const budget = { ...remaining(input, specification), timeoutMs };
    const http = matchJavaHttp(budget, facts.filter(f => httpService(input, f.declarations.serviceId)).map(f => f.declarations), coverage.filter(row => httpService(input, row.serviceId)));
    const available = timeoutMs - (performance.now() - started);
    if (available <= 0) throw new Error("java-combined-match-time-budget");
    const messages = matchJavaMessages({ ...budget, timeoutMs: available, maxOperations: Math.max(0, budget.maxOperations - http.endpoints.length), maxRelations: Math.max(0, budget.maxRelations - http.relations.length) },
        facts.filter(f => messageService(input, f.declarations.serviceId)), coverage.filter(row => messageService(input, row.serviceId)), signal);
    // 仅HTTP服务的声明也保留在统一facts中，避免离线复核必须重新运行JDK。
    messages.facts = facts;
    const result = { http, messages };
    if (Buffer.byteLength(JSON.stringify(result)) > input.config.maxOutputBytes) throw new Error("java-combined-output-budget");
    return result;
}

/**
 * 只执行预构建固定工具，不构建业务代码；失败覆盖与已成功组并存，不自动切换提供器。
 * timeoutMs是原生构建已消耗规格解析后的剩余时间，不允许本入口重新计满整次额度。
 */
export async function buildCombinedJavaContracts(index: ProjectIndex, input: ContractInput, specification: ContractGraph, signal?: AbortSignal, timeoutMs = input.config.timeoutMs): Promise<CombinedJavaContracts> {
    const selection = selectionFor(index, input), facts: JavaMessageFacts[] = [], budget = remaining(input, specification);
    const nodeBudget = Math.floor(budget.maxNodes / Math.max(1, selection.groups.length)), started = performance.now();
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > input.config.timeoutMs) throw new Error("java-combined-time-budget");
    for (const group of selection.groups) {
        signal?.throwIfAborted(); const available = timeoutMs - (performance.now() - started);
        const rows = selection.coverage.filter(row => row.serviceId === group.serviceId && group.files.some(file => file.id === row.fileId));
        if (nodeBudget < 1) { for (const row of rows) { row.status = "budget-excluded"; row.reasons = ["java-node-budget"]; } continue; }
        if (available <= 0) { for (const row of rows) { row.status = "timeout"; row.reasons = ["java-total-time-budget"]; } continue; }
        try {
            const response = await executeJavaSemantic({ ...selection.config, timeoutMs: Math.max(1, Math.floor(available)) }, {
                action: "messages-v1", languageLevel: selection.config.java.languageLevel, files: group.files.map(file => ({ id: file.id, text: file.text })), maxNodes: nodeBudget, maxDepth: input.config.maxSchemaDepth,
            }, signal);
            facts.push(validateJavaMessageFacts(response.result, group.files, group.serviceId, group.repository, response.tool, nodeBudget, input.config.maxSchemaDepth));
        } catch (error) {
            if (signal?.aborted) throw error;
            const status = error instanceof SemanticToolError && ["timeout", "tool-unavailable"].includes(error.category) ? error.category as "timeout" | "tool-unavailable" : "failed";
            for (const row of rows) { row.status = status; row.reasons = [`java-message-${status}`]; }
        }
    }
    signal?.throwIfAborted();
    // 固定工具和两个纯匹配器共用剩余时间，不能在Java返回之后重新领取整次超时。
    return match(input, specification, facts, selection.coverage, signal, timeoutMs - (performance.now() - started));
}

/**
 * 读取v3候选负载前重算来源/工具/选择/两类匹配，不执行JDK。
 * 仅允许缺失组保存固定失败覆盖，来源事实存在的组必须由纯算法产生覆盖，不能自报partial来掩盖假连接。
 */
export function validateCombinedJavaContracts(raw: unknown, index: ProjectIndex, input: ContractInput, specification: ContractGraph,
    verifySealedTool?: (tool: JavaMessageFacts["declarations"]["tool"]) => boolean): CombinedJavaContracts {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "http,messages") throw new Error("java-combined-shape");
    const value = raw as CombinedJavaContracts;
    if (!Array.isArray(value.messages?.facts) || !Array.isArray(value.messages.coverage) || !Array.isArray(value.http?.coverage)) throw new Error("java-combined-payload");
    const selection = selectionFor(index, input), budget = remaining(input, specification), nodeBudget = Math.floor(budget.maxNodes / Math.max(1, selection.groups.length)), seen = new Set<string>();
    if (value.messages.facts.length > selection.groups.length) throw new Error("java-combined-facts-budget");
    for (const facts of value.messages.facts) {
        const declaration = facts.declarations, group = selection.groups.find(group => group.serviceId === declaration.serviceId && group.repository === declaration.repository), key = `${declaration.serviceId}\0${declaration.repository}`;
        const tool = declaration.tool;
        if (!group || seen.has(key) || !tool || Object.keys(tool).sort().join(",") !== "helperHash,providerId,providerVersion,runtimeVersion" || tool.providerId !== "java-jdk-semantic" || tool.providerVersion !== "java-jdk-semantic-v1" ||
            !/^[a-f0-9]{64}$/.test(tool.helperHash) || !/^[0-9][A-Za-z0-9.+_-]{0,99}$/.test(tool.runtimeVersion) || (verifySealedTool ? !verifySealedTool(tool) : inspectJavaHelper(selection.config.java.helperDirectory).helperHash !== tool.helperHash)) throw new Error("java-combined-tool-or-scope");
        validateStoredJavaMessageFacts(facts, group.files, nodeBudget, input.config.maxSchemaDepth); seen.add(key);
    }
    const baseCoverage = structuredClone(selection.coverage);
    for (const row of baseCoverage) {
        const group = selection.groups.find(group => group.serviceId === row.serviceId && group.files.some(file => file.id === row.fileId));
        if (!group || seen.has(`${group.serviceId}\0${group.repository}`)) continue;
        const saved = (messageService(input, row.serviceId) ? value.messages.coverage : value.http.coverage).filter(item => item.serviceId === row.serviceId && item.fileId === row.fileId);
        if (saved.length !== 1 || saved[0]!.contentHash !== row.contentHash) throw new Error("java-combined-missing-group-coverage");
        const failure = saved[0]!;
        if (nodeBudget < 1 ? failure.status !== "budget-excluded" || JSON.stringify(failure.reasons) !== '["java-node-budget"]' :
            !["timeout", "failed", "tool-unavailable"].includes(failure.status) || JSON.stringify(failure.reasons) !== JSON.stringify([failure.status === "timeout" && failure.reasons[0] === "java-total-time-budget" ? "java-total-time-budget" : `java-message-${failure.status}`])) throw new Error("java-combined-failure-coverage");
        Object.assign(row, failure);
    }
    const checked = match(input, specification, value.messages.facts, baseCoverage);
    if (JSON.stringify(checked) !== JSON.stringify(value)) throw new Error("java-combined-not-reproducible");
    return checked;
}

/** v3的complete只表示支持子集已观察，未知schema/投递语义仍在limitations中，不是业务保证。 */
export function combinedMessageContractStatus(graph: ContractGraph, input: ContractInput, combined: CombinedJavaContracts): "complete" | "partial" {
    const unsupported = graph.services.some(service => service.missingRoots.length || service.ambiguousFiles || service.unsupportedAdapters.some(adapter => !["spring-web", "openfeign", "spring-kafka"].includes(adapter)));
    const missing = input.config.services.some(service => !input.config.specs.some(spec => spec.serviceId === service.id) && !service.adapters.some(adapter => ["spring-web", "openfeign", "spring-kafka"].includes(adapter)));
    return unsupported || missing || graph.coverage.some(row => row.status !== "parsed") ||
        [...combined.http.coverage, ...combined.messages.coverage].some(row => row.status !== "parsed") || combined.http.unresolved.length || combined.messages.unresolved.length ||
        combined.messages.omittedEndpoints || combined.messages.omittedRelations || combined.http.limitations.some(value => value.startsWith("client-symbol-not-bound:")) ||
        combined.messages.limitations.some(value => value.startsWith("channel-binding-not-observed:") || value.startsWith("channel-not-observed:")) ? "partial" : "complete";
}

/** 封存时收集实际出现的全部工具身份，去重并稳定排序；不以HTTP子集代替消息工具证明。 */
export function contractJavaTools(graph: ContractGraph) {
    const tools = [...(graph.http?.facts ?? []).map(f => f.tool), ...(graph.messages?.facts ?? []).map(f => f.declarations.tool)];
    return [...new Map(tools.map(tool => [JSON.stringify(tool), tool])).entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, tool]) => tool);
}

/** 缓存复用前只probe固定助手，inspect不调用此函数；取消不能被吞成普通cache miss。 */
export async function combinedJavaToolCurrent(graph: ContractMessageGraph, index: ProjectIndex, input: ContractInput, signal?: AbortSignal): Promise<boolean> {
    try {
        const response = await executeJavaSemantic(selectionFor(index, input).config, { action: "probe" }, signal);
        return graph.facts.every(facts => JSON.stringify(facts.declarations.tool) === JSON.stringify(response.tool));
    } catch (error) { if (signal?.aborted) throw error; return false; }
}

/** 服务scope只缩小展示；跨服务关系和候选全部过滤，原始共同facts不能直接透传。 */
export function scopeMessageGraph(graph: ContractMessageGraph, serviceId: string) {
    const endpoints = graph.endpoints.filter(endpoint => endpoint.serviceId === serviceId), ids = new Set(endpoints.map(endpoint => endpoint.id));
    return { ...graph, facts: graph.facts.filter(facts => facts.declarations.serviceId === serviceId), endpoints,
        relations: graph.relations.filter(relation => ids.has(relation.producer) && ids.has(relation.consumer)),
        unresolved: graph.unresolved.filter(row => ids.has(row.endpoint)).map(row => ({ ...row, candidates: row.candidates.filter(id => ids.has(id)), omittedCandidates: null })),
        coverage: graph.coverage.filter(row => row.serviceId === serviceId), omittedEndpoints: null, omittedRelations: null,
        limitations: [...graph.limitations.filter(value => !value.startsWith("channel-not-observed:") && (!value.startsWith("channel-binding-not-observed:") || value.split(":")[2] === serviceId)), "scope-only-cross-service-relations-hidden", "scope-omission-counts-unknown"] };
}
