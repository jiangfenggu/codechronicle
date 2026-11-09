/** 术语只读工作台。浏览不提取/审核，不将别名写入 query、intent 或检索排名。 */
import { useEffect, useState } from "react";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { request, record, rows, text } from "./api";
import { Badge, PlainData, QueryStatus, Pager, Empty } from "./components";
import { TermReviewForm, TermDraftForm, TermCommandLookup } from "./term-actions";
export function TermsPage({ csrf }: {
    csrf: string;
}) {
    const [capabilities, setCapabilities] = useState<Record<string, unknown>>({});
    useEffect(() => { const c = new AbortController(); void request<Record<string, unknown>>("capabilities", { signal: c.signal }).then(setCapabilities).catch(() => { }); return () => c.abort(); }, []);
    const [draft, setDraft] = useState({ analysisId: "", termId: "" }), [filter, setFilter] = useState(draft), [selected, setSelected] = useState<Record<string, unknown> | null>(null), pages = usePages();
    const candidates = !!filter.analysisId, route = candidates ? "term-candidates" : "terms", params: Record<string, string> = candidates ? { analysisId: filter.analysisId } : { termId: filter.termId };
    const q = useQuery(route, { ...params, limit: "20", cursor: pages.cursor }), refresh = () => { setSelected(null); pages.reset(); q.refresh(); };
    return <><div className="page-heading"><div><span className="eyebrow">TERMS / 原词与出处</span><h1>术语与别名</h1><p>规范化词形、人工决定与记忆资格分别保存。</p></div><button onClick={refresh}>刷新术语记录</button></div>
 <p className="notice">浏览只读；候选组合、修订与人审需独立确认。别名评分仅在本机配置显式开启后用于已合格候选，不改变query或场景资格。</p>
 <form className="toolbar" onSubmit={e => { e.preventDefault(); setFilter({ ...draft }); setSelected(null); pages.reset(); q.refresh(); }}><label>候选分析 ID<input value={draft.analysisId} onChange={e => setDraft({ analysisId: e.target.value, termId: "" })}/></label><label>术语 ID（查看历史）<input value={draft.termId} onChange={e => setDraft({ termId: e.target.value, analysisId: "" })}/></label><button>查询术语资料</button></form>
 <QueryStatus {...q} onRetry={refresh}/>{q.data && <Badge value={text(q.data.data.status)}/>}
 <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>词形 / 规范词</th><th>状态</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map(row => { const r = candidates ? row : record(row.record); return <tr key={text(r.id ?? r.termId) + text(r.revision, "")}><td><strong>{text(r.normalized ?? r.canonicalForm)}</strong><small className="record-id mono">{text(r.id ?? r.termId)}{r.revision ? ` · r${r.revision}` : ""}</small></td><td>{candidates ? "待人审候选" : <><Badge value={text(r.decision)}/><small className="record-id">{row.latest ? "最新" : "历史"} · {row.sourceCurrent ? "来源当前" : "来源需复核"}</small></>}</td><td><button className="link" onClick={() => setSelected(row)}>查看术语出处</button></td></tr>; })}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty title="尚无本范围术语记录">先显式准备候选；页面不会自动建库或提取。</Empty>}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>
 {selected && <aside className="detail-panel"><div className="section-heading"><h2>原词与完整出处</h2><button aria-label="关闭术语详情" onClick={() => setSelected(null)}>×</button></div><h3>{text(selected.normalized ?? record(selected.record).canonicalForm)}</h3><p>区间是原字段的 UTF-16 单元位置，规范化不改变原文坐标。</p>{rows(selected.occurrences ?? record(selected.record).sourceOccurrences).map((o, i) => <article key={i} className="section"><strong>{text(o.original)}</strong><p className="mono break">{text(o.reference)} · {text(o.field)} [{text(o.start)}, {text(o.end)})</p><small className="mono break">原词摘要 {text(o.textHash)}</small></article>)}<PlainData value={selected} label="完整术语、来源字段原文与限制"/>{!candidates && <TermReviewForm key={text(record(selected.record).termId) + text(record(selected.record).revision)} row={selected} csrf={csrf} enabled={capabilities.termReview === true && !q.loading && !q.error} onRefresh={refresh}/>}</aside>}</div>
 {candidates && q.data && <PlainData value={{ request: q.data.data.request, coverage: q.data.data.analysisCoverage, sources: q.data.data.sources }} label="白名单、字段原文与覆盖缺口"/>}{candidates && q.data && <TermDraftForm key={filter.analysisId} analysis={q.data.data} available={rows(q.data.data.items)} csrf={csrf} enabled={capabilities.termReview === true && !q.loading && !q.error}/>}<TermCommandLookup /></>;
}
