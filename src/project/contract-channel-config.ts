/** 消息通道绑定只限定已声明服务/仓库，不允许凭同名topic扩大读取范围。 */
import type { ContractConfig, ContractService } from "./contract-types";
import type { ContractChannelBinding } from "./contract-message-types";

/** 旧配置不调用此入口；显式列表的拼写、重复与引用错误在启动解析器前拒绝。 */
export function parseChannelBindings(raw: unknown, services: ContractService[], channels: ContractConfig["channels"]): ContractChannelBinding[] {
    if (!Array.isArray(raw) || raw.length > 10000) throw new Error("contract-channel-bindings-budget");
    const seen = new Set<string>();
    return raw.map(item => {
        if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("contract-channel-binding-shape");
        const value = item as Record<string, unknown>, consumer = value.direction === "consumer";
        const expected = ["channelId", "serviceId", "symbol", "member", "direction", ...(consumer ? ["parameterTypes"] : [])].sort().join(",");
        if (Object.keys(value).sort().join(",") !== expected || !["producer", "consumer"].includes(String(value.direction))) throw new Error("contract-channel-binding-fields");
        const string = (key: string): string => {
            const text = value[key];
            if (typeof text !== "string" || !text || text.length > 2000 || /[\x00-\x20]/.test(text)) throw new Error("contract-channel-binding-text");
            return text;
        };
        const channelId = string("channelId"), serviceId = string("serviceId"), symbol = string("symbol"), member = string("member");
        const service = services.find(s => s.id === serviceId);
        if (!service?.adapters.includes("spring-kafka") || !channels.some(c => c.id === channelId)) throw new Error("contract-channel-binding-reference");
        if (!/^[\p{ID_Start}_$][\p{ID_Continue}$]*(?:\.[\p{ID_Start}_$][\p{ID_Continue}$]*)*$/u.test(symbol) || !/^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(member)) throw new Error("contract-channel-binding-symbol");
        let binding: ContractChannelBinding;
        if (consumer) {
            if (!Array.isArray(value.parameterTypes) || value.parameterTypes.length > 100 || value.parameterTypes.some(t => typeof t !== "string" || !t.trim() || t.length > 2000 || /[\x00-\x1f]/.test(t))) throw new Error("contract-channel-binding-parameters");
            binding = { channelId, serviceId, symbol, member, direction: "consumer", parameterTypes: [...value.parameterTypes] as string[] };
        } else binding = { channelId, serviceId, symbol, member, direction: "producer" };
        const key = JSON.stringify(binding);
        if (seen.has(key)) throw new Error("contract-channel-binding-duplicate");
        seen.add(key); return binding;
    });
}
