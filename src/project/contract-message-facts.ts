/** 消息JSON的独立核验：复用HTTP来源/表达式规则，按原生索引核对声明和调用归属。 */
import { javaFactObject as object, javaFactText as text, javaFactList as list, javaFactValidator } from "./contract-java-validation-common";
import { javaContractFactsToProtocol, validateJavaContractFacts } from "./contract-java-facts";
import { semanticContains } from "./semantic-source";
import type { JavaContractSource } from "./contract-java-types";
import type { JavaContractExpression } from "./contract-java-types";
import type { JavaMessageCall, JavaMessageFacts, MessageReceiverReason } from "./contract-message-types";
import type { SemanticToolIdentity } from "./semantic-types";
import type { SourceFile } from "./types";

const reasons: MessageReceiverReason[] = ["receiver-expression-unsupported", "nested-class-receiver-unresolved", "flow-scope-unresolved", "local-declaration-shadows-field", "receiver-field-missing", "receiver-field-ambiguous"];
const sameSource = (a: JavaContractSource, b: JavaContractSource) => a.fileId === b.fileId && a.start === b.start && a.end === b.end && a.contentHash === b.contentHash;
const rangeKeys = ["fileId", "start", "end"];

/**
 * unknown变为可信形状的唯一入口，不能用as直接绕过字段和范围校验。
 * @param raw 固定消息action的响应，不接受配置路径或自报仓库权限
 * @param files 原生范围选择且摘要已核对的源码文件
 * @param maxNodes 声明与调用共用的整批输出节点预算，失败不返还
 * @returns 绑定完整原文摘要的语法事实，仍不授予static-linked关系资格
 */
export function validateJavaMessageFacts(raw: unknown, files: SourceFile[], serviceId: string, repository: string,
    tool: SemanticToolIdentity, maxNodes: number, maxDepth: number): JavaMessageFacts {
    if (!Number.isSafeInteger(maxNodes) || maxNodes < 1 || maxNodes > 200000 || !Number.isSafeInteger(maxDepth) || maxDepth < 1 || maxDepth > 64) throw new Error("message-facts-budget-invalid");
    const value = object(raw, ["version", "kind", "declarations", "calls", "omissions", "visits"]);
    if (value.version !== 1 || value.kind !== "java-message-facts" || !Number.isSafeInteger(value.visits) || Number(value.visits) < 0 || Number(value.visits) > maxNodes * 8 + files.length) throw new Error("message-facts-protocol-or-visits");
    let nodes = 0;
    const accountNode = () => { if (++nodes > maxNodes) throw new Error("message-facts-shared-node-budget"); };
    const declarations = validateJavaContractFacts(value.declarations, files, serviceId, repository, tool, maxNodes, maxDepth, accountNode);
    const validator = javaFactValidator(files, repository, maxNodes, maxDepth, accountNode);
    const source = (raw: unknown) => validator.source(object(raw, rangeKeys));
    const owner = (name: string, anchor: JavaContractSource) => {
        const types = declarations.types.filter(type => type.qualifiedName === name && semanticContains(type.source, anchor));
        if (types.length !== 1) throw new Error("message-owner-not-unique");
        return types[0]!;
    };
    const seen = new Set<string>();
    const unique = (anchor: JavaContractSource) => {
        const key = `${anchor.fileId}:${anchor.start}:${anchor.end}`;
        if (seen.has(key)) throw new Error("message-source-duplicate");
        seen.add(key);
    };
    const calls = list(value.calls, maxNodes).map(raw => {
        const row = object(raw, [...rangeKeys, "ownerType", "ownerMethod", "methodName", "receiverKind", "receiverName", "receiverSource", "bindingSource", "bindingType", "reason", "arguments", "argumentGaps"]);
        const anchor = validator.source(row); unique(anchor);
        const ownerType = text(row.ownerType), type = owner(ownerType, anchor), method = source(row.ownerMethod);
        if (!semanticContains(method, anchor) || type.methods.filter(candidate => sameSource(candidate.source, method)).length !== 1) throw new Error("message-method-source-mismatch");
        if (!["send", "sendDefault"].includes(String(row.methodName)) || !["name", "this-field", "unknown"].includes(String(row.receiverKind)) || row.reason !== null && !reasons.includes(row.reason as MessageReceiverReason)) throw new Error("message-call-enum-invalid");
        const receiverName = text(row.receiverName), receiver = row.receiverSource === null ? null : source(row.receiverSource), binding = row.bindingSource === null ? null : source(row.bindingSource);
        if (receiver && !semanticContains(anchor, receiver)) throw new Error("message-receiver-outside-call");
        if (row.receiverKind === "unknown" ? receiverName !== "" || row.reason !== "receiver-expression-unsupported" || binding !== null : !receiverName || !receiver) throw new Error("message-receiver-shape");
        const fields = type.fields.filter(field => field.name === receiverName);
        let bindingType: JavaMessageCall["bindingType"] = null;
        if (row.bindingType !== null) {
            const rawType = object(row.bindingType, [...rangeKeys, "kind", "name", "nameSource"]), anchor = validator.source(rawType), name = text(rawType.name);
            if (!binding || row.reason !== null || !semanticContains(binding, anchor) || !["named", "unsupported"].includes(String(rawType.kind)) || (rawType.kind === "named" ? !name : name !== "")) throw new Error("message-binding-type-invalid");
            const nameSource = rawType.nameSource === null ? null : source(rawType.nameSource);
            if (rawType.kind === "named") {
                if (!nameSource || !semanticContains(anchor, nameSource)) throw new Error("message-binding-name-source");
                // JDK负责语法识别，本层再把命名token与原文核对；不从整段泛型文本删括号猜类型。
                const original = files.find(file => file.id === nameSource.fileId)!.text.slice(nameSource.start, nameSource.end);
                const normalized = original.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\r\n]*/g, "").replace(/\s+/g, "");
                if (normalized !== name || !/^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u.test(name)) throw new Error("message-binding-name-source-mismatch");
            } else if (nameSource !== null) throw new Error("message-unsupported-type-name-source");
            bindingType = { source: anchor, kind: rawType.kind as "named" | "unsupported", name, nameSource };
        }
        if (row.reason === null) {
            if (!binding || !bindingType || fields.length !== 1 || !sameSource(fields[0]!.source, binding) || row.receiverKind === "unknown") throw new Error("message-field-binding-invalid");
        } else if (row.reason === "local-declaration-shadows-field") {
            if (row.receiverKind !== "name" || !binding || !semanticContains(method, binding) || semanticContains(anchor, binding)) throw new Error("message-local-shadow-invalid");
        } else {
            if (binding !== null || row.reason === "flow-scope-unresolved" && row.receiverKind !== "name") throw new Error("message-unresolved-binding-invalid");
            if (row.reason === "receiver-field-missing" && fields.length !== 0 || row.reason === "receiver-field-ambiguous" && fields.length < 2) throw new Error("message-field-count-mismatch");
        }
        const args = list(row.arguments, maxNodes).map(item => validator.expression(item, anchor));
        for (let i = 0; i < args.length; i++) {
            if (receiver && args[i]!.source.start < receiver.end || i > 0 && args[i]!.source.start < args[i - 1]!.source.end) throw new Error("message-argument-order-invalid");
        }
        const argumentGaps = list(row.argumentGaps, args.length).map((raw, index) => list(raw, maxNodes).map(raw => {
            const gap = object(raw, [...rangeKeys, "reason"]), anchor = validator.source(gap);
            if (!semanticContains(args[index]!.source, anchor) || !["topic-local-binding-unresolved", "topic-pattern-binding-unresolved", "topic-receiver-field-unresolved"].includes(String(gap.reason))) throw new Error("message-argument-gap-invalid");
            return { source: anchor, reason: gap.reason as JavaMessageCall["argumentGaps"][number][number]["reason"] };
        }));
        if (argumentGaps.length !== args.length) throw new Error("message-argument-gap-count");
        return { source: anchor, ownerType, ownerMethod: method, methodName: row.methodName as JavaMessageCall["methodName"],
            receiverKind: row.receiverKind as JavaMessageCall["receiverKind"], receiverName, receiverSource: receiver,
            bindingSource: binding, bindingType, reason: row.reason as MessageReceiverReason | null, arguments: args, argumentGaps };
    });
    const omissions = list(value.omissions, maxNodes).map(raw => {
        const row = object(raw, [...rangeKeys, "ownerType", "reason"]), anchor = validator.source(row); unique(anchor);
        const ownerType = text(row.ownerType); owner(ownerType, anchor);
        if (!["constructor-body-not-covered", "initializer-block-not-covered", "field-initializer-not-covered"].includes(String(row.reason))) throw new Error("message-omission-reason-invalid");
        return { source: anchor, ownerType, reason: row.reason as JavaMessageFacts["omissions"][number]["reason"] };
    });
    if (Number(value.visits) > maxNodes * 8 && !declarations.files.some(file => file.status === "budget-excluded") || calls.length > 0 && value.visits === 0) throw new Error("message-visits-coverage-mismatch");
    return { version: 1, kind: "java-message-facts", declarations, calls, omissions, visits: Number(value.visits) };
}

/**
 * 缓存重读反向投影到原协议，再逐项重建原文摘要/行列；不启动Java或修改保存的事实。
 * JSON相等同时拒绝额外字段、错误的旧contentHash、伪造行列以及丢失的来源信息。
 */
export function validateStoredJavaMessageFacts(facts: JavaMessageFacts, files: SourceFile[], maxNodes: number, maxDepth: number): JavaMessageFacts {
    const range = (source: JavaContractSource) => ({ fileId: source.fileId, start: source.start, end: source.end });
    const expression = (value: JavaContractExpression): unknown => ({ ...range(value.source), kind: value.kind, value: value.value, children: value.children.map(expression) });
    const raw = { version: facts.version, kind: facts.kind, declarations: javaContractFactsToProtocol(facts.declarations), visits: facts.visits,
        calls: facts.calls.map(call => ({ ...range(call.source), ownerType: call.ownerType, ownerMethod: range(call.ownerMethod), methodName: call.methodName,
            receiverKind: call.receiverKind, receiverName: call.receiverName, receiverSource: call.receiverSource ? range(call.receiverSource) : null,
            bindingSource: call.bindingSource ? range(call.bindingSource) : null, bindingType: call.bindingType ? { ...range(call.bindingType.source), kind: call.bindingType.kind, name: call.bindingType.name, nameSource: call.bindingType.nameSource ? range(call.bindingType.nameSource) : null } : null, reason: call.reason, arguments: call.arguments.map(expression),
            argumentGaps: call.argumentGaps.map(gaps => gaps.map(gap => ({ ...range(gap.source), reason: gap.reason }))) })),
        omissions: facts.omissions.map(item => ({ ...range(item.source), ownerType: item.ownerType, reason: item.reason })) };
    const checked = validateJavaMessageFacts(raw, files, facts.declarations.serviceId, facts.declarations.repository, facts.declarations.tool, maxNodes, maxDepth);
    if (JSON.stringify(checked) !== JSON.stringify(facts)) throw new Error("message-stored-facts-mismatch");
    return checked;
}
