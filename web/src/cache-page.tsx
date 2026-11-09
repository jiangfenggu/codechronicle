/** 原生缓存管理界面：GET只看保存记录，规划/审核/隔离/恢复各自明确确认，失败后按原请求ID查询。 */
import { useEffect, useState } from "react";
import { request, record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { Badge, Empty, Pager, PlainData, QueryStatus } from "./components";
import type { Session } from "./types";
type Action = "cache-plan" | "cache-review" | "cache-apply" | "cache-restore";
interface Capabilities {
    cachePlan: boolean;
    reviewActions: string[];
    applyActions: string[];
}
interface CacheCommand {
    requestId: string;
    action: string | null;
    status: string;
    native: unknown;
    observation?: string;
}
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function CachePage({ session }: {
    session: Session;
}) {
    const [tab, setTab] = useState("cache-plans"), [selected, setSelected] = useState<Record<string, unknown> | null>(null), [cap, setCap] = useState<Capabilities | null>(null), pages = usePages(), q = useQuery(tab, { limit: "10", cursor: pages.cursor });
    const refresh = () => { setSelected(null); pages.reset(); q.refresh(); };
    useEffect(() => { const controller = new AbortController(); void request<Capabilities>("capabilities", { signal: controller.signal }).then(setCap).catch(() => setCap(null)); return () => controller.abort(); }, []);
    const initial = new URLSearchParams(location.hash.split("?")[1] ?? "").get("cacheRequestId") ?? "", [lookupId, setLookupId] = useState(uuid.test(initial) ? initial : ""), [lookup, setLookup] = useState<CacheCommand | null>(null), [error, setError] = useState("");
    const inspect = async (id: string) => { if (!uuid.test(id)) {
        setError("请输入完整缓存请求 ID。");
        return;
    } try {
        setLookup(await request<CacheCommand>(`cache-commands/${id}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    useEffect(() => { if (uuid.test(initial))
        void inspect(initial); }, []);
    return <><div className="page-heading"><div><span className="eyebrow">CACHE / 可恢复的缓存维护</span><h1>缓存与隔离</h1><p>查看原生计划与实际位置，批准、隔离和恢复分别执行。</p></div><button onClick={refresh}>刷新缓存记录</button></div>
 <section className="section"><div className="task-body"><p className="hint">页面不会自动扫描整库。计划列表只显示原审核记录，当前性在明确规划／批准／隔离时按原生保护规则复核。</p>
 {cap?.cachePlan ? <CacheAction action="cache-plan" csrf={session.csrfToken} payload={{}} onDone={refresh} title="生成新的精确缓存计划" explanation="扫描完整原生缓存保护闭包，仅写未引用且可重建缓存的计划；不批准、不移动。服务重启或其他任务变化会令旧计划过期。"/> : <p className="notice">规划未开放：需 allowTasks、原生缓存维护开关和 server.allowedActions 中的 cache-plan。</p>}
 </div></section><section className="section"><div className="task-body"><div className="submission-lookup"><label>缓存请求 ID<input className="mono" value={lookupId} onChange={e => setLookupId(e.target.value)}/></label><button onClick={() => void inspect(lookupId)}>查询缓存请求</button></div>{error && <p role="alert" className="notice error">{error}</p>}{lookup && <CacheCommandStatus value={lookup}/>}</div></section>
 <div className="toolbar"><div className="segmented"><button aria-pressed={tab === "cache-plans"} onClick={() => { setTab("cache-plans"); setSelected(null); pages.reset(); }}>缓存计划</button><button aria-pressed={tab === "cache-operations"} onClick={() => { setTab("cache-operations"); setSelected(null); pages.reset(); }}>隔离与恢复操作</button></div></div><QueryStatus {...q} onRetry={refresh}/>
 <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>计划 / 操作</th><th>原生记录状态</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map(row => { const plan = record(row.plan), id = text(plan.id ?? row.operationId); return <tr key={id}><td className="mono">{id}<small className="record-id">{tab === "cache-plans" ? rows(plan.items).length : text(row.items)} 项缓存</small></td><td><Badge value={text(row.state ?? row.status)}/><small className="record-id">{tab === "cache-plans" ? "保护闭包尚未重新扫描" : text(row.phase, "尚未执行")}</small></td><td><button className="link" aria-label={`查看缓存 ${id}`} onClick={() => setSelected(row)}>查看 →</button></td></tr>; })}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty title="暂无保存的缓存记录"/>}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>
 {selected && <aside className="detail-panel"><div className="section-heading"><h2>缓存依据</h2><button aria-label="关闭缓存详情" onClick={() => setSelected(null)}>×</button></div>{tab === "cache-plans" ? <CachePlan key={text(record(selected.plan).id)} row={selected} cap={cap} csrf={session.csrfToken} onDone={refresh}/> : <CacheOperation key={text(selected.operationId)} id={text(selected.operationId)} cap={cap} csrf={session.csrfToken}/>}</aside>}</div></>;
}
function CacheCommandStatus({ value }: {
    value: CacheCommand;
}) { const native = record(value.native); return <div className="command-result"><Badge value={value.status === "recorded" ? "请求结果已记录" : value.status}/><p className="mono break">{value.requestId}</p>{value.status === "outcome-unknown" && <p>请求中断或原生操作未完成。保留原 ID 核对资料，查询不会自动重放。</p>}{Object.keys(native).length ? <><p>原生状态：{text(native.status ?? native.state)} {text(native.phase, "")}</p><PlainData value={native} label="核对原生绑定与实际状态"/></> : <p>原生结果尚未核验，不能解释为未执行或已成功。</p>}</div>; }
function CacheAction({ action, payload, csrf, title, explanation, onDone, onSubmitted }: {
    onSubmitted?: () => void;
    action: Action;
    payload: Record<string, unknown>;
    csrf: string;
    title: string;
    explanation: string;
    onDone?: () => void;
}) {
    const payloadKey = JSON.stringify(payload);
    useEffect(() => { if (!id)
        setConfirmed(false); }, [payloadKey]);
    const [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState(false), [id, setId] = useState(""), [result, setResult] = useState<CacheCommand | null>(null), [error, setError] = useState("");
    const inspect = async () => { try {
        setResult(await request<CacheCommand>(`cache-commands/${id}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    const submit = async () => { if (pending || id || !confirmed)
        return; const requestId = crypto.randomUUID(); setId(requestId); setPending(true); setError(""); onSubmitted?.(); location.hash = `cache?cacheRequestId=${requestId}`; try {
        setResult(await request<CacheCommand>(`commands/${action}`, { method: "POST", csrf, body: { requestId, ...payload } }));
    }
    catch (e) {
        setError(`${e instanceof Error ? e.message : "请求失败"} 请先按原请求 ID 查询，不会自动重发。`);
    }
    finally {
        setPending(false);
    } };
    return <section className="memory-review"><h3>{title}</h3><p className="hint">{explanation}</p><PlainData value={payload} label="核对本次精确绑定"/><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={pending || !!id} onChange={e => setConfirmed(e.target.checked)}/>我已核对完整清单和本次动作，明确执行。</label><button className="primary" disabled={pending || !!id || !confirmed} onClick={() => void submit()}>{pending ? "核验执行中…" : title}</button>{error && <p className="notice error" role="alert">{error}</p>}{id && <><p className="mono break">缓存请求：{id}</p><button disabled={pending} onClick={() => void inspect()}>查询此缓存请求</button></>}{result && <><CacheCommandStatus value={result}/>{onDone && <button onClick={onDone}>刷新核对原生记录</button>}</>}</section>;
}
function CachePlan({ row, cap, csrf, onDone }: {
    row: Record<string, unknown>;
    cap: Capabilities | null;
    csrf: string;
    onDone: () => void;
}) {
    const plan = record(row.plan), review = rows(row.reviews).at(-1), [decision, setDecision] = useState("accept"), [note, setNote] = useState(""), [submitted, setSubmitted] = useState(false);
    return <><p className="mono break">planHash {text(row.planHash)}</p><PlainData value={row} label="完整精确计划、来源和批准链"/><p className="hint">“已批准”是历史审核状态；当前是否仍允许移动由原生执行前完整扫描决定。</p>
 {cap?.reviewActions.includes("cache-review") && <><label>缓存审核决定<select disabled={submitted} value={decision} onChange={e => setDecision(e.target.value)}><option value="accept">批准完整计划</option><option value="reject">驳回完整计划</option></select></label><label>缓存审核理由<textarea disabled={submitted} rows={3} maxLength={2000} value={note} onChange={e => setNote(e.target.value)}/></label>{note.trim() && <CacheAction onSubmitted={() => setSubmitted(true)} action="cache-review" csrf={csrf} title="提交缓存审核" payload={{ id: plan.id, planHash: row.planHash, decision, note }} explanation="只保存原生审核链，不移动或删除缓存。批准需要重新核验完整保护闭包。" onDone={onDone}/>}</>}
 {cap?.applyActions.includes("cache-apply") && review?.decision === "approved" && <CacheAction action="cache-apply" csrf={csrf} title="隔离此批准缓存" payload={{ id: plan.id, planHash: row.planHash, approvalHash: review.approvalHash, operationId: plan.id }} explanation="只移动完整批准清单中的可重建 JSON 向量到独立隔离目录。引用变化、来源变化或冲突会拒绝/保留；不永久删除。" onDone={onDone}/>}
 </>;
}
function CacheOperation({ id, cap, csrf }: {
    id: string;
    cap: Capabilities | null;
    csrf: string;
}) {
    const q = useQuery("cache-operations", { id }), entry = rows(q.data?.data.items)[0], prepared = record(entry?.prepared), journal = record(entry?.journal);
    return <><QueryStatus {...q} onRetry={q.refresh}/>{entry && <><Badge value={text(journal.status, "journal-missing")}/><p>阶段：{text(journal.phase, "尚无日志")}</p><PlainData value={entry} label="完整准备材料、执行日志与实际源/目标"/>
 <div className="table-wrap"><table><thead><tr><th>来源</th><th>实际状态</th></tr></thead><tbody>{rows(entry.actual).map(row => <tr key={text(row.sourceRelative)}><td className="mono break">{text(row.sourceRelative)}</td><td>{text(row.state)}<small className="record-id">{text(row.reason)}</small></td></tr>)}</tbody></table></div>
 {cap?.applyActions.includes("cache-restore") && <CacheAction key={id + text(journal.revision)} action="cache-restore" csrf={csrf} title="明确恢复原路径" payload={{ operationId: id, bindingHash: prepared.bindingHash }} explanation="按原准备材料恢复；原路径有独立新文件时保留双方并记录冲突，不覆盖新缓存。" onDone={q.refresh}/>}</>}</>;
}
