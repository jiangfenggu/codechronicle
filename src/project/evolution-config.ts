/** 演进独立配置：默认关闭；语义维护和别名均须显式开启；生成独立授权；提交触发独立显式开启，不能借已有模型配置自动调用。 */
import { relativePath } from "./paths";
import type { CommitTriggerConfig } from "./commit-trigger-types";
import type { EvolutionConfig, EvolutionOptions } from "./evolution-types";
export const EVOLUTION_DEFAULTS: Readonly<EvolutionConfig> = Object.freeze({ enabled: false, semantic: { enabled: false as const }, allowGeneration: false, onIndexedCommit: false, aliasRanking: false, maxEntries: 2000, maxRevisions: 10000, maxPairs: 5000, maxSuggestions: 100, maxInputBytes: 32000000, maxOutputBytes: 32000000 });
export function parseEvolutionConfig(raw: unknown): EvolutionConfig | undefined {
    if (raw === undefined)
        return undefined;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("memoryEvolution 必须为对象");
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).some(key => ![...Object.keys(EVOLUTION_DEFAULTS), "commitTrigger", "maintenanceGeneration"].includes(key)))
        throw new Error("memoryEvolution 含未知字段");
    for (const key of ["enabled", "allowGeneration", "onIndexedCommit", "aliasRanking"])
        if (o[key] !== undefined && typeof o[key] !== "boolean")
            throw new Error("演进开关必须布尔值");
    let maintenanceGeneration: { modelId: string } | undefined;
    if (o.maintenanceGeneration !== undefined) {
        const m = o.maintenanceGeneration;
        if (!m || typeof m !== "object" || Array.isArray(m) || Object.keys(m).join(",") !== "modelId" || typeof (m as {modelId?:unknown}).modelId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test((m as {modelId:string}).modelId)) throw new Error("maintenanceGeneration仅允许明确modelId");
        if (o.enabled !== true || o.allowGeneration !== true) throw new Error("维护生成需要enabled与allowGeneration显式开启");
        maintenanceGeneration = { modelId: (m as {modelId:string}).modelId };
    }
    if (o.allowGeneration === true && !maintenanceGeneration) throw new Error("allowGeneration需要独立maintenanceGeneration配置");
    if(o.aliasRanking===true&&o.enabled!==true)throw new Error("别名排名需要显式启用memoryEvolution");
    if (o.semantic !== undefined) {
        if (!o.semantic || typeof o.semantic !== "object" || Array.isArray(o.semantic) || Object.keys(o.semantic).some(key => key !== "enabled") || ((o.semantic as {
            enabled?: unknown;
        }).enabled !== undefined && typeof (o.semantic as {enabled?:unknown}).enabled !== "boolean"))
            throw new Error("演进semantic仅支持enabled布尔字段");
    }
    const n = (key: keyof EvolutionConfig, min: number, max: number) => { const value = o[key] ?? EVOLUTION_DEFAULTS[key]; if (o[key] === null || !Number.isSafeInteger(value) || Number(value) < min || Number(value) > max)
        throw new Error("演进预算无效"); return Number(value); };
    if((o.semantic as {enabled?:unknown}|undefined)?.enabled===true&&o.enabled!==true)throw new Error("语义维护需要显式启用memoryEvolution");
    const trigger = parseCommitTrigger(o.commitTrigger, o.onIndexedCommit === true);
    if (o.onIndexedCommit === true && o.enabled !== true) throw new Error("onIndexedCommit 需要同时显式启用 memoryEvolution.enabled");
    return { enabled: o.enabled === true, semantic: { enabled: (o.semantic as {enabled?:unknown}|undefined)?.enabled===true }, allowGeneration: o.allowGeneration === true, ...(maintenanceGeneration ? { maintenanceGeneration } : {}), onIndexedCommit: o.onIndexedCommit === true, ...(trigger ? { commitTrigger: trigger } : {}), aliasRanking: o.aliasRanking===true, maxEntries: n("maxEntries", 1, 2000), maxRevisions: n("maxRevisions", 1, 10000), maxPairs: n("maxPairs", 1, 5000), maxSuggestions: n("maxSuggestions", 1, 100), maxInputBytes: n("maxInputBytes", 4096, 32000000), maxOutputBytes: n("maxOutputBytes", 4096, 32000000) };
}

/** 严格解析 5a 的目标和本地分析预算；不存在或关闭时不创建任何触发记录。 */
function parseCommitTrigger(raw: unknown, enabled: boolean): CommitTriggerConfig | undefined {
    if (raw === undefined) {
        if (enabled) throw new Error("onIndexedCommit=true 必须配置 commitTrigger");
        return undefined;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("commitTrigger 必须为对象");
    const o = raw as Record<string, unknown>;
    const allowed = ["targets", "maxCommits", "maxDiffChars", "maxDraftBytes", "maxComparisonBytes"];
    if (Object.keys(o).sort().join(",") !== [...allowed].sort().join(",")) throw new Error("commitTrigger 必须显式声明全部目标与预算，且不得含未知字段");
    if (!Array.isArray(o.targets) || o.targets.length < 1 || o.targets.length > 32) throw new Error("commitTrigger.targets 必须为1～32个目标");
    const targets = o.targets.map((value) => {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("commitTrigger目标必须为对象");
        const item = value as Record<string, unknown>;
        if (Object.keys(item).sort().join(",") !== "repository,targetRef" || typeof item.repository !== "string" || (item.repository.length > 128 || item.repository.includes("/") || relativePath(item.repository) !== item.repository) || typeof item.targetRef !== "string" || (!item.targetRef.startsWith("refs/heads/") || item.targetRef.length > 240 || /[\x00-\x20~^:?*\[\\]/.test(item.targetRef) || item.targetRef.includes("..") || item.targetRef.includes("@{") || item.targetRef.split("/").some(p => !p || p.startsWith(".") || p.endsWith(".") || p.endsWith(".lock")))) throw new Error("commitTrigger目标仓库或ref无效");
        return { repository: item.repository, targetRef: item.targetRef };
    });
    if (new Set(targets.map(item => `${item.repository}\0${item.targetRef}`)).size !== targets.length) throw new Error("commitTrigger目标不得重复");
    const budget = (key: string, fallback: number, min: number, max: number) => {
        const value = o[key] === undefined ? fallback : o[key];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) throw new Error(`commitTrigger.${key}预算无效`);
        return value;
    };
    if (!enabled) throw new Error("配置 commitTrigger 需要 onIndexedCommit=true");
    return { targets, maxCommits: budget("maxCommits", 100, 1, 10000), maxDiffChars: budget("maxDiffChars", 12000, 0, 1000000), maxDraftBytes: budget("maxDraftBytes", 4000000, 4096, 32000000), maxComparisonBytes: budget("maxComparisonBytes", 8000000, 4096, 64000000) };
}
/** 窗口按原记录时间过滤，不推导跨机器因果；scope 只允许一个仓库ID，存在性由索引核对。 */
export function parseEvolutionOptions(raw: unknown): EvolutionOptions {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        throw new Error("演进范围必须对象");
    const o = raw as Record<string, unknown>;
    if (Object.keys(o).some(key => !["scope", "since"].includes(key)))
        throw new Error("演进范围含未知字段");
    if (o.scope !== undefined && (typeof o.scope !== "string" || !o.scope.trim() || /[\\/:\x00-\x1f]/.test(o.scope)))
        throw new Error("演进 scope 必须为单仓库 ID");
    if (o.since !== undefined && (typeof o.since !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(o.since) || !Number.isFinite(Date.parse(o.since)) || new Date(o.since).toISOString() !== o.since))
        throw new Error("演进 since 必须为规范 UTC ISO 时间");
    return { ...(o.scope === undefined ? {} : { scope: o.scope as string }), ...(o.since === undefined ? {} : { since: o.since as string }) };
}
