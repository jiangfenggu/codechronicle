/**
 * namespace退役资格纯规则：保留原因取并集，年龄永远不能覆盖当前性/无归属/引用保护。
 * 本模块只给候选清单，不执行DELETE，不接受从CLI直接传来的“闭包完整”布尔值。
 */
import { hash } from "./paths";
import type { NamespaceInventoryRow, describeNamespaceInventory } from "./vector-namespace-inventory";
import type { NamespaceProtection } from "./namespace-retirement-protection";
import { assertNamespaceProtection } from "./namespace-retirement-protection";

export interface NamespaceRetentionPolicy { minimumAgeDays: number; keepNewest: number; maxCandidates: number }
export type NamespaceDecisionReason = "current-configuration" | "retained-reference" | "whole-database-reference" | "unmanaged" | "within-retention" | "minimum-generations" | "unknown-clock" | "candidate-budget";
export interface NamespaceDecision { namespace: string; eligible: boolean; reasons: NamespaceDecisionReason[]; rows: number; vectorBytes: number; rowsHash: string; metadataHash: string }

/** 缺省只在明确规划时提供，未知/null/负数/不安全整数拒绝，避免拼写错误变成默认清理。 */
export function parseNamespaceRetentionPolicy(raw: unknown): NamespaceRetentionPolicy {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "keepNewest,maxCandidates,minimumAgeDays") throw new Error("namespace-retention-policy-shape");
    const value = raw as NamespaceRetentionPolicy;
    if (!Number.isSafeInteger(value.minimumAgeDays) || value.minimumAgeDays < 1 || value.minimumAgeDays > 36500 ||
        !Number.isSafeInteger(value.keepNewest) || value.keepNewest < 1 || value.keepNewest > 10000 ||
        !Number.isSafeInteger(value.maxCandidates) || value.maxCandidates < 1 || value.maxCandidates > 1000) throw new Error("namespace-retention-policy-budget");
    return { ...value };
}

const timestamp = (value: string | null): number | null => value !== null && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value ? Date.parse(value) : null;
/** 按同步时间降序；同一时间全部保留，不能因namespace排序不同而随机删除边界世代。 */
function newestSet(rows: NamespaceInventoryRow[], policy: NamespaceRetentionPolicy, now: number): Set<string> {
    const known = rows.filter(row => row.ownership === "managed" && timestamp(row.lastSyncedAt) !== null && timestamp(row.lastSyncedAt)! <= now)
        .sort((a,b) => timestamp(b.lastSyncedAt)! - timestamp(a.lastSyncedAt)! || (a.namespace < b.namespace ? -1 : 1));
    const threshold = known[Math.min(policy.keepNewest, known.length) - 1]?.lastSyncedAt;
    return new Set(threshold == null ? [] : known.filter(row => row.lastSyncedAt! >= threshold).map(row => row.namespace));
}

/**
 * proof必须由原生只读保护读取器创建，且绑定这个库存/配置/范围；普通对象不能自报complete。
 * 计费预算只缩小候选集合，每个遗漏条目仍有明确candidate-budget原因。
 */
export function qualifyNamespaceRetirement(inventory: ReturnType<typeof describeNamespaceInventory>, protection: NamespaceProtection, rawPolicy: unknown, at: string) {
    assertNamespaceProtection(protection, inventory);
    const policy = parseNamespaceRetentionPolicy(rawPolicy), now = timestamp(at); if (now === null || now > Date.now()) throw new Error("namespace-retention-clock-invalid");
    const newest = newestSet(inventory.namespaces, policy, now), referenced = new Set(protection.references.map(ref => ref.namespace));
    let count = 0;
    const decisions: NamespaceDecision[] = inventory.namespaces.map(row => {
        const reasons: NamespaceDecisionReason[] = [];
        if (row.namespace === protection.current.namespace) reasons.push("current-configuration");
        if (protection.wholeDatabaseReferences.length) reasons.push("whole-database-reference");
        if (referenced.has(row.namespace)) reasons.push("retained-reference");
        if (row.ownership === "unmanaged") reasons.push("unmanaged");
        else {
            const time = timestamp(row.lastSyncedAt), created = timestamp(row.createdAt);
            if (time === null || created === null || time < created || time > now || created > now) reasons.push("unknown-clock");
            else if (now - time < policy.minimumAgeDays * 86400000) reasons.push("within-retention");
            if (newest.has(row.namespace)) reasons.push("minimum-generations");
        }
        if (!reasons.length && count >= policy.maxCandidates) reasons.push("candidate-budget");
        const eligible = !reasons.length; if (eligible) count++;
        return { namespace: row.namespace, eligible, reasons, rows: row.rows, vectorBytes: row.vectorBytes, rowsHash: row.rowsHash, metadataHash: row.metadataHash };
    });
    const body = { version: 1 as const, kind: "namespace-retirement-eligibility" as const, projectId: inventory.projectId, inventoryHash: inventory.inventoryHash, protectionHash: protection.protectionHash,
        policy, policyHash: hash(JSON.stringify(policy)), at, decisions, eligibleCount: count, execution: "planning-only-independent-approval-required" as const };
    return { ...body, eligibilityHash: hash(JSON.stringify(body)) };
}
