/**
 * Java消息事实DTO。只有语法来源，不包含“已经发送”“框架依赖已编译”或broker连接成功声明。
 * Java对照：interface类似record的编译期形状，但来自JSON的字段仍须运行时校验。
 */
import type { JavaContractFacts, JavaContractExpression, JavaContractSource } from "./contract-java-types";
import type { ContractHttpGraph } from "./contract-java-types";

/** 联合类型以direction收窄字段：生产绑定字段，消费绑定完整方法签名。 */
export type ContractChannelBinding = {
    channelId: string;
    serviceId: string;
    symbol: string;
    member: string;
} & ({ direction: "producer"; parameterTypes?: never } | { direction: "consumer"; parameterTypes: string[] });

export type MessageReceiverReason = "receiver-expression-unsupported" | "nested-class-receiver-unresolved" |
    "flow-scope-unresolved" | "local-declaration-shadows-field" | "receiver-field-missing" | "receiver-field-ambiguous";

/** receiver字段来源只说明本类声明绑定；是不是标准KafkaTemplate由独立框架匹配器决定。 */
export interface JavaMessageCall {
    source: JavaContractSource;
    ownerType: string;
    ownerMethod: JavaContractSource;
    methodName: "send" | "sendDefault";
    receiverKind: "name" | "this-field" | "unknown";
    receiverName: string;
    receiverSource: JavaContractSource | null;
    bindingSource: JavaContractSource | null;
    /** 固定JDK类型AST的原始命名类型；数组/类型注解不通过文本替换猜框架。 */
    bindingType: { source: JavaContractSource; kind: "named" | "unsupported"; name: string; nameSource: JavaContractSource | null } | null;
    reason: MessageReceiverReason | null;
    arguments: JavaContractExpression[];
    /** 与每个实参一一对应；局部/模式变量遮蔽必须阻断注解常量算法的复用。 */
    argumentGaps: { source: JavaContractSource; reason: "topic-local-binding-unresolved" | "topic-pattern-binding-unresolved" | "topic-receiver-field-unresolved" }[][];
}

export interface JavaMessageFacts {
    version: 1;
    kind: "java-message-facts";
    /** 原有声明事实继续使用v1；不把新调用字段塞进旧缓存格式。 */
    declarations: JavaContractFacts;
    calls: JavaMessageCall[];
    omissions: {
        source: JavaContractSource;
        ownerType: string;
        reason: "constructor-body-not-covered" | "initializer-block-not-covered" | "field-initializer-not-covered";
    }[];
    /** 固定助手实际访问次数，含模式预扫描；用于预算核验，不等于可发送消息数。 */
    visits: number;
}

export interface ContractMessageEndpoint {
    id: string;
    serviceId: string;
    direction: "producer" | "consumer";
    symbol: string;
    member: string;
    parameterTypes: string[];
    environment: string | null;
    channelId: string | null;
    broker: string | null;
    topic: string | null;
    version: string | null;
    consumerGroup: string | null;
    source: JavaContractSource;
    evidence: JavaContractSource[];
    eligible: boolean;
    gaps: string[];
}

export interface ContractMessageGraph {
    version: 1;
    kind: "java-message-contracts";
    facts: JavaMessageFacts[];
    endpoints: ContractMessageEndpoint[];
    relations: { id: string; grade: "static-linked"; producer: string; consumer: string; channelId: string; environment: string; assumptions: string[] }[];
    unresolved: { endpoint: string; reason: string; candidates: string[]; omittedCandidates: number }[];
    coverage: ContractHttpGraph["coverage"];
    omittedEndpoints: number;
    omittedRelations: number;
    limitations: string[];
}
