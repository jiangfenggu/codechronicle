/** 缓存页面只读投影：只读保存计划和指定操作，不调用整库 inspect/list 维护服务。 */
import { QueryError, QuerySnapshot } from "./query-snapshot";
import { parseCachePlanRecord } from "./cache-plan-record";
import { parseCachePrepared, parseCacheJournal, cachePhysicalState, MAX_PREPARED_BYTES } from "./cache-quarantine-store";
import { hash } from "./paths";
import type { ProjectConfig } from "./types";
import type { CachePrepared } from "./cache-quarantine-store";
/** 原生实际状态函数保留双硬链接/冲突语义；预留源/目标读两次的保守字节，回调不来自 HTTP。 */
export function cacheActualView(cfg: ProjectConfig, prepared: CachePrepared) {
    let remaining = cfg.cacheMaintenance?.maxScanBytes ?? 64000000;
    return prepared.record.plan.items.map((item, index) => { const state = cachePhysicalState(cfg, prepared, index, remaining); remaining -= state.scannedBytes; return { sourceRelative: item.sourceRelative, state: state.state, reason: state.reason }; });
}
/** 只读保存计划及审核链。返回 not-evaluated，不能把 approved 当成扫描后的当前资格。 */
export function queryCachePlans(s: QuerySnapshot, id?: string) {
    if (id !== undefined && !/^[a-f0-9]{32}$/.test(id))
        throw new QueryError(400, "cache-plan-id-invalid");
    const names = s.list("maintenance/cache-plans", 1000);
    if (names.some(name => !/^[a-f0-9]{32}\.json$/.test(name)))
        throw new QueryError(409, "cache-plan-directory-invalid");
    const selected = id ? names.filter(name => name === id + ".json") : names;
    if (id && !selected.length)
        throw new QueryError(404, "cache-plan-not-found");
    const items = selected.map(name => { const record = parseCachePlanRecord(s.json(`maintenance/cache-plans/${name}`, 1000000)); if (record.plan.projectId !== s.projectId || record.plan.id + ".json" !== name)
        throw new QueryError(409, "cache-plan-identity"); return { ...record, current: "not-evaluated-use-explicit-command", state: record.reviews.at(-1)?.decision ?? "pending-review" }; });
    return { data: { status: "saved", currentness: "not-evaluated" }, items };
}
/** 列表读元数据，单项复用原生物理状态函数；预算预留后两次观察，未知和冲突不自动修复。 */
export function queryCacheOperations(s: QuerySnapshot, id?: string) {
    if (id !== undefined && !/^[a-f0-9]{32}$/.test(id))
        throw new QueryError(400, "cache-operation-id-invalid");
    const ids = s.list("maintenance/quarantine", 1000, "directory");
    if (ids.some(id => !/^[a-f0-9]{32}$/.test(id)))
        throw new QueryError(409, "cache-operation-directory-invalid");
    const selected = id ? ids.filter(value => value === id) : ids;
    if (id && !selected.length)
        throw new QueryError(404, "cache-operation-not-found");
    const items = selected.map(value => {
        const prefix = `maintenance/quarantine/${value}`, prepared = parseCachePrepared(s.json(`${prefix}/prepared.json`, MAX_PREPARED_BYTES));
        if (prepared.projectId !== s.projectId || prepared.operationId !== value)
            throw new QueryError(409, "cache-operation-identity");
        const raw = s.json(`${prefix}/journal.json`, 1000000), journal = raw === null ? null : parseCacheJournal(raw, prepared);
        if (!id)
            return { operationId: value, bindingHash: prepared.bindingHash, planHash: prepared.record.planHash, phase: journal?.phase ?? null, status: journal?.status ?? "journal-missing", items: prepared.record.plan.items.length, actual: "select-operation-to-observe" };
        const reserve = prepared.record.plan.items.reduce((sum, item) => sum + item.bytes * 2, 0);
        s.accountNativeReads(reserve);
        const actual = cacheActualView(s.cfg, prepared);
        s.bind(`cache-actual:${id}`, hash(JSON.stringify(actual)), () => { s.accountNativeReads(reserve); return hash(JSON.stringify(cacheActualView(s.cfg, prepared))); });
        return { prepared, journal, actual };
    });
    return { data: { status: "saved", selection: id ? "physical-state-observed" : "metadata-only" }, items };
}
