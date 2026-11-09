/**
 * 确定性维护候选分组：不生成 UUID、不读写文件、不审核。原提案与演进分析复用相同选择算法。
 * Java 对照：纯领域分析器；调用者提供原生当前性与重复键，不复制另一套资格判定。
 */
import type { KnowledgeRevision } from "./domain-store";
import type { ExperienceRevision } from "./experience-store";
export type MaintenanceAnalysisEntry = KnowledgeRevision | ExperienceRevision;
export interface MaintenanceAnalysisGroup {
    action: "revalidate" | "structure-conditions" | "exact-duplicate";
    entries: MaintenanceAnalysisEntry[];
}
/**
 * 按稳定输入顺序检测失效、缺结构条件和精确重复。20项分组、maxPairs和旧命令过滤顺序保持原样。
 * @returns 完整候选及比较次数；超预算整体抛错，不发布前一部分作为完整结果。
 */
export function analyzeMaintenanceGroups(entries: MaintenanceAnalysisEntry[], options: {
    action?: string;
    id?: string;
}, limits: {
    maxEntries: number;
    maxPairs: number;
    maxProposals: number;
}, current: (entry: MaintenanceAnalysisEntry) => boolean, duplicateKey: (entry: MaintenanceAnalysisEntry) => string | null) {
    if (entries.length > limits.maxEntries)
        throw new Error("整理条目超过 maxEntries；请缩小范围，未写入任何提案");
    const groups: MaintenanceAnalysisGroup[] = [], buckets = new Map<string, MaintenanceAnalysisEntry[]>();
    let pairs = 0;
    for (const entry of entries) {
        if (entry.decision !== "accepted" || entry.lifecycle === "archived" && !(options.action === "revalidate" && options.id === entry.id))
            continue;
        if (!current(entry)) {
            if (options.action === undefined || options.action === "revalidate")
                groups.push({ action: "revalidate", entries: [entry] });
        }
        else if (!entry.scenarioRule) {
            if (options.action === undefined || options.action === "structure-conditions")
                groups.push({ action: "structure-conditions", entries: [entry] });
        }
        else if (options.action === undefined || options.action === "exact-duplicate") {
            const key = duplicateKey(entry);
            if (key === null)
                continue;
            const bucket = buckets.get(key) ?? [];
            bucket.push(entry);
            buckets.set(key, bucket);
        }
    }
    for (const bucket of buckets.values())
        for (let start = 0; start < bucket.length; start += 20) {
            const group = bucket.slice(start, start + 20);
            if (group.length < 2)
                continue;
            pairs += group.length - 1;
            if (pairs > limits.maxPairs)
                throw new Error("整理比较超过 maxPairs；未写入任何提案");
            groups.push({ action: "exact-duplicate", entries: group });
        }
    const filtered = options.id === undefined ? groups : groups.filter(group => group.entries.some(entry => entry.id === options.id));
    if (filtered.length > limits.maxProposals)
        throw new Error("整理提案超过 maxProposals；未写入任何提案");
    return { groups: filtered, pairs };
}
