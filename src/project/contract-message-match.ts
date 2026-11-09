/**
 * 纯消息关联：先证明端点自身唯一归属，再按显式通道/环境关联双边。
 * 消息允许多个消费者，不能照搬HTTP“唯一provider”的规则，也不能把topic同名当broker相同。
 */
import { context, evaluate, uniqueSources } from "./contract-java-expression";
import { hash } from "./paths";
import type { ContractConfig } from "./contract-types";
import type { ContractMessageEndpoint, ContractMessageGraph, JavaMessageFacts } from "./contract-message-types";
import type { JavaContractExpression, JavaContractType, JavaContractSource } from "./contract-java-types";

const TEMPLATE = "org.springframework.kafka.core.KafkaTemplate", LISTENER = "org.springframework.kafka.annotation.KafkaListener";

/**
 * 调用方先独立核验facts，并传入规格/HTTP消耗后的剩余预算。
 * 保存与缓存读取调用同一函数重算结果；不读取磁盘、环境变量或broker。
 */
export function matchJavaMessages(config: ContractConfig, factsList: JavaMessageFacts[], initialCoverage: ContractMessageGraph["coverage"], signal?: AbortSignal): ContractMessageGraph {
    if (!config.enabled) throw new Error("message-contracts-disabled");
    const result: ContractMessageGraph = { version: 1, kind: "java-message-contracts", facts: factsList, endpoints: [], relations: [], unresolved: [], coverage: structuredClone(initialCoverage), omittedEndpoints: 0, omittedRelations: 0,
        limitations: ["syntax-import-identity-not-classpath-verification", "explicit-channel-mapping-not-runtime-broker-proof", "payload-serialization-and-wire-schema-not-verified", "consumer-groups-do-not-prove-delivery-semantics"] };
    const started = performance.now(), budget = { remaining: config.maxNodes * 4 };
    const check = () => { signal?.throwIfAborted(); if (performance.now() - started > config.timeoutMs) throw new Error("message-match-time-budget"); };
    const gap = (serviceId: string, fileId: string, reason: string) => {
        const row = result.coverage.find(row => row.serviceId === serviceId && row.fileId === fileId);
        if (row) { if (row.status === "parsed") row.status = "partial"; if (!row.reasons.includes(reason) && row.reasons.length < 100) row.reasons.push(reason); }
    };
    const typeCounts = new Map<string, number>();
    for (const facts of factsList) for (const type of facts.declarations.types) {
        const key = `${facts.declarations.serviceId}:${type.qualifiedName}`; typeCounts.set(key, (typeCounts.get(key) ?? 0) + 1);
    }
    for (const facts of factsList) {
        check(); const declarations = facts.declarations, service = config.services.find(service => service.id === declarations.serviceId);
        if (!service?.adapters.includes("spring-kafka")) throw new Error("message-facts-service-not-selected");
        for (const file of declarations.files) {
            const owners = config.services.filter(candidate => candidate.roots.some(root => file.fileId === root || file.fileId.startsWith(root + "/")));
            if (owners.length !== 1 || owners[0]!.id !== service.id) throw new Error("message-facts-service-range");
        }
        for (const file of declarations.files) if (file.status !== "parsed") gap(service.id, file.fileId, file.status);
        for (const omitted of facts.omissions) gap(service.id, omitted.source.fileId, omitted.reason);
        const emit = (type: JavaContractType, direction: "producer" | "consumer", member: string, parameters: string[], topic: string | null, group: string | null, source: JavaContractSource, evidence: JavaContractSource[], issues: string[]) => {
            check();
            if (result.endpoints.length >= config.maxOperations) { result.omittedEndpoints++; gap(service.id, source.fileId, "message-operation-budget"); return; }
            const candidates = (config.channelBindings ?? []).filter(binding => binding.serviceId === service.id && binding.direction === direction && binding.symbol === type.qualifiedName && binding.member === member &&
                (binding.direction === "producer" || JSON.stringify(binding.parameterTypes) === JSON.stringify(parameters))).map(binding => config.channels.find(channel => channel.id === binding.channelId)!).filter(channel => channel && channel.topic === topic);
            if (candidates.length !== 1) issues.push(candidates.length ? "channel-binding-ambiguous" : "channel-binding-missing");
            const channel = candidates.length === 1 ? candidates[0]! : null;
            if (channel && !channel.repositories.includes(declarations.repository)) issues.push("channel-repository-outside-scope");
            if (!service.environment) issues.push("message-environment-unknown");
            if (typeCounts.get(`${service.id}:${type.qualifiedName}`) !== 1) issues.push("message-symbol-ambiguous");
            if (direction === "consumer" && type.methods.filter(method => method.name === member && JSON.stringify(method.parameterTypes) === JSON.stringify(parameters)).length !== 1) issues.push("listener-method-ambiguous");
            const ownCoverage = result.coverage.filter(row => row.serviceId === service.id && row.fileId === source.fileId);
            if (ownCoverage.length !== 1 || !ownCoverage[0]!.contentHash || ownCoverage[0]!.contentHash !== source.contentHash) issues.push("message-source-coverage-missing");
            const body: Omit<ContractMessageEndpoint, "id"> = { serviceId: service.id, direction, symbol: type.qualifiedName, member, parameterTypes: parameters,
                environment: service.environment ?? null, channelId: channel?.id ?? null, broker: channel?.broker ?? null, topic, version: channel?.version ?? null, consumerGroup: group,
                source, evidence: uniqueSources([type.source, source, ...evidence]), eligible: issues.length === 0, gaps: [...new Set(issues)] };
            result.endpoints.push({ id: hash(JSON.stringify(["java-message-endpoint-v1", body])), ...body });
            for (const reason of body.gaps) gap(service.id, source.fileId, reason);
        };
        const resolveValues = (expr: JavaContractExpression, type: JavaContractType) => evaluate(expr, type, declarations, config.maxSchemaDepth, budget);
        for (const call of facts.calls) {
            check(); const type = declarations.types.find(type => type.qualifiedName === call.ownerType && type.source.fileId === call.source.fileId && type.source.start <= call.source.start && type.source.end >= call.source.end);
            if (!type) throw new Error("message-call-owner-missing");
            const issues: string[] = call.reason ? [call.reason] : [], evidence = [call.ownerMethod];
            for (const gap of call.argumentGaps[0] ?? []) { issues.push(gap.reason); evidence.push(gap.source); }
            const field = type.fields.find(field => call.bindingSource && field.source.start === call.bindingSource.start && field.source.end === call.bindingSource.end);
            const name = call.bindingType?.kind === "named" ? call.bindingType.name : null, resolved = name ? context(declarations, type).resolve(name) : null;
            if (name && type.typeParameters.includes(name.split(".")[0]!)) issues.push("receiver-type-parameter-shadows-framework");
            if (!resolved || resolved.name !== TEMPLATE) issues.push(resolved?.reason ?? "kafka-template-type-unresolved");
            if (resolved) evidence.push(...resolved.evidence); if (field) evidence.push(field.source);
            if (call.methodName !== "send" || ![2, 3].includes(call.arguments.length)) issues.push("kafka-send-form-not-covered");
            const topic = call.arguments[0] && call.methodName === "send" && !call.argumentGaps[0]?.length ? resolveValues(call.arguments[0], type) : null;
            const topicText = topic && !topic.reason && !topic.arrayValue && !topic.methodConstants && topic.values.length === 1 && typeof topic.values[0] === "string" ? topic.values[0] : null;
            if (topicText === null || !topicText.trim()) issues.push(topic?.reason ?? "message-topic-unresolved");
            if (topic) evidence.push(...topic.evidence);
            emit(type, "producer", call.receiverName, [], topicText, null, call.source, evidence, issues);
        }
        for (const type of declarations.types) for (const method of type.methods) for (const annotation of method.annotations) {
            check(); const resolution = context(declarations, type).resolve(annotation.name);
            // 自定义同名注解仍显示未解析线索；其他不相关注解不会变成消息端点。
            if (resolution.name !== LISTENER && annotation.name.split(".").at(-1) !== "KafkaListener") continue;
            const issues: string[] = resolution.name === LISTENER ? [] : [resolution.reason ?? "kafka-listener-identity-unresolved"];
            const evidence = [annotation.source, ...resolution.evidence];
            if (method.annotations.filter(item => context(declarations, type).resolve(item.name).name === LISTENER).length > 1) issues.push("multiple-kafka-listeners-not-covered");
            if (annotation.arguments.some(arg => !["topics", "groupId", "id"].includes(arg.name))) issues.push("kafka-listener-attribute-not-covered");
            if (method.modifiers.some(modifier => ["private", "static"].includes(modifier)) || method.typeParameters.length || type.parents.length) issues.push("kafka-listener-dispatch-not-covered");
            const topicExpr = annotation.arguments.find(arg => arg.name === "topics")?.expression;
            const topics = topicExpr ? resolveValues(topicExpr, type) : null;
            if (topics) evidence.push(...topics.evidence);
            const strings = topics && !topics.reason && !topics.methodConstants && topics.values.length > 0 && topics.values.every(value => typeof value === "string" && value.trim()) ? topics.values as string[] : [];
            if (!strings.length) issues.push(topics?.reason ?? "listener-topics-unresolved");
            const groupExpr = annotation.arguments.find(arg => arg.name === "groupId")?.expression, group = groupExpr ? resolveValues(groupExpr, type) : null;
            if (group) evidence.push(...group.evidence);
            const groupText = group && !group.reason && !group.arrayValue && group.values.length === 1 && typeof group.values[0] === "string" ? group.values[0] : null;
            for (const topic of strings.length ? [...new Set(strings)] : [null]) emit(type, "consumer", method.name, method.parameterTypes, topic, groupText, method.source, evidence, [...issues]);
        }
    }
    const complete = (serviceId: string) => { const rows = result.coverage.filter(row => row.serviceId === serviceId); return rows.length > 0 && rows.every(row => row.status === "parsed"); };
    const eligible = (endpoint: ContractMessageEndpoint) => endpoint.eligible && complete(endpoint.serviceId);
    const matched = new Set<string>(), groups = new Map<string, { producers: ContractMessageEndpoint[]; consumers: ContractMessageEndpoint[] }>();
    const unresolved = (endpoint: ContractMessageEndpoint, reason: string, candidates: ContractMessageEndpoint[] = []) => result.unresolved.push({ endpoint: endpoint.id, reason, candidates: candidates.slice(0, 20).map(item => item.id), omittedCandidates: Math.max(0, candidates.length - 20) });
    for (const endpoint of result.endpoints) {
        check(); if (!eligible(endpoint)) { unresolved(endpoint, endpoint.eligible ? "message-service-coverage-incomplete" : "message-endpoint-ineligible"); continue; }
        const key = JSON.stringify([endpoint.channelId, endpoint.broker, endpoint.topic, endpoint.version, endpoint.environment]), group = groups.get(key) ?? { producers: [], consumers: [] };
        (endpoint.direction === "producer" ? group.producers : group.consumers).push(endpoint); groups.set(key, group);
    }
    for (const group of groups.values()) {
        // 乘积先计算，再只展开剩余额度；不会为了统计遗漏遍历数千万条组合。
        const total = group.producers.length * group.consumers.length, allowed = Math.max(0, Math.min(total, config.maxRelations - result.relations.length));
        result.omittedRelations += total - allowed;
        for (let index = 0; index < allowed; index++) {
            check(); const producer = group.producers[Math.floor(index / group.consumers.length)]!, consumer = group.consumers[index % group.consumers.length]!;
            const body = { grade: "static-linked" as const, producer: producer.id, consumer: consumer.id, channelId: producer.channelId!, environment: producer.environment!,
                assumptions: ["explicit-endpoint-channel-broker-version-map", "static-declaration-and-call-sources", "classpath-runtime-and-payload-schema-not-verified"] };
            result.relations.push({ id: hash(JSON.stringify(body)), ...body }); matched.add(producer.id); matched.add(consumer.id);
        }
        for (const endpoint of [...group.producers, ...group.consumers]) if (!matched.has(endpoint.id)) {
            const peers = endpoint.direction === "producer" ? group.consumers : group.producers;
            unresolved(endpoint, peers.length ? "message-relation-budget" : "message-peer-not-found", peers);
        }
    }
    for (const binding of config.channelBindings ?? []) if (!result.endpoints.some(endpoint => endpoint.serviceId === binding.serviceId && endpoint.symbol === binding.symbol && endpoint.member === binding.member && endpoint.direction === binding.direction && endpoint.channelId === binding.channelId))
        result.limitations.push(`channel-binding-not-observed:${binding.channelId}:${binding.serviceId}:${binding.symbol}:${binding.member}`);
    for (const channel of config.channels) if (!result.endpoints.some(endpoint => endpoint.channelId === channel.id)) result.limitations.push(`channel-not-observed:${channel.id}`);
    check();
    if (Buffer.byteLength(JSON.stringify(result)) > config.maxOutputBytes) throw new Error("message-match-output-budget");
    return result;
}
