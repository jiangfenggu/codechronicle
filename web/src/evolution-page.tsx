/** 保存演进的只读页面。打开/筛选不会分析或转换建议，历史时间不被当作确定因果顺序。 */
import { useEffect, useState } from "react";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { record, rows, text } from "./api";
import { Badge, PlainData, QueryStatus, Pager, Empty, Evidence } from "./components";
import {RelationCommandLookup} from "./relation-actions";
import { EvolutionCommandLookup, EvolutionSuggestionActions } from "./evolution-actions";
import type { SourceSelection } from "./types";
export function EvolutionPage({ onSource, csrf }: {
    onSource: (source: SourceSelection) => void;
    csrf: string;
}) {
    const [section, setSection] = useState(new URLSearchParams(location.hash.split("?")[1]).has("suggestionId") ? "suggestions" : "nodes"), [draft, setDraft] = useState({ analysisId: new URLSearchParams(location.hash.split("?")[1]).get("analysisId") ?? "", id: "", relation: "" }), [filter, setFilter] = useState(draft), [selected, setSelected] = useState<Record<string, unknown> | null>(() => { const id = new URLSearchParams(location.hash.split("?")[1]).get("suggestionId"); return id ? { id } : null; }), pages = usePages();
    const q = useQuery("evolution", { ...filter, section, limit: "20", cursor: pages.cursor }), refresh = () => { setSelected(null); pages.reset(); q.refresh(); };
    // URL 恢复只携带选择 ID；读取列表后再补显示字段，不把 URL 文字当作可信原生正文。
    useEffect(() => { if (selected?.id && !selected.type) {
        const row = rows(q.data?.data.items).find(row => row.id === selected.id);
        if (row)
            setSelected(row);
    } }, [q.data, selected]);
    const label = (row: Record<string, unknown>) => text(row.reference ?? row.reason ?? row.id ?? row.from, "覆盖信息");
    return <><div className="page-heading"><div><span className="eyebrow">EVOLUTION / 记录与演变</span><h1>知识演进</h1><p>按完整修订与原生回执阅读历史，确定性建议仍需独立人工复核。</p></div><button onClick={refresh}>刷新保存分析</button></div>
 <div className="notice"><p>浏览不会执行分析或治理。生成分析请运行 evolution-plan；建议审核和提案转换需分别确认，后续仍走原生维护审核与应用。</p></div>
 <form className="toolbar" onSubmit={e => { e.preventDefault(); setFilter({ ...draft }); pages.reset(); setSelected(null); }}><label>分析 ID（留空看最近尝试）<input value={draft.analysisId} onChange={e => setDraft({ ...draft, analysisId: e.target.value })}/></label><label>条目 / 修订引用<input value={draft.id} onChange={e => setDraft({ ...draft, id: e.target.value })} placeholder="K:id 或 X:id:revision"/></label><label>资料<select aria-label="资料" id="evolution-section" value={section} onChange={e => { setSection(e.target.value); pages.reset(); setSelected(null); }}>{[["nodes", "修订时间线"], ["suggestions", "独立建议"], ["edges", "因果与关系"], ["events", "来源事件"], ["operations", "原生应用回执"], ["coverage", "覆盖与缺口"]].map(([id, title]) => <option key={id} value={id}>{title}</option>)}</select></label><button className="primary">筛选保存结果</button></form>
 <QueryStatus {...q} onRetry={refresh}/>{q.data && <><div className="status-row"><Badge value={text(q.data.data.status)}/>{!!q.data.data.analysisId && <span className="mono break">分析 {text(q.data.data.analysisId)}</span>}</div><p className="hint">记录时间仅为声明；revision-next 和 operation-output 表达原生因果。历史正文不获得当前场景资格。下列节点状态为分析生成时的观察，资料过期后不可当作当前结论。</p></>}
 <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>完整引用 / 记录</th><th>记录状态</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map((row, i) => <tr key={text(row.reference ?? row.id, String(i))}><td><strong>{text(row.title ?? row.type ?? row.kind, "记录")}</strong><small className="record-id mono">{label(row)}</small>{!!row.recordedAt && <small className="record-id">记录时间 {text(row.recordedAt)}</small>}</td><td>{row.decision ? <><Badge value={text(row.decision)}/><small className="record-id">{row.latest ? "最新" : "历史"} · {row.sourceCurrent ? "来源当前" : "来源需复核"} · {text(row.lifecycle)}</small></> : row.state === "pending-review-not-converted" ? "分析时：未审核/未转换（最新状态见详情）" : text(row.state ?? row.outcome ?? row.to, "只读观察")}</td><td><button className="link" onClick={() => setSelected(row)}>查看演进记录</button></td></tr>)}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty title={q.data.data.status === "not-built" ? "尚未生成演进分析" : "本范围没有已发布记录"}>缺失、失败或中断不会自动重分析。请核对显式分析结果。</Empty>}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>
 {selected && <aside className="detail-panel"><div className="section-heading"><h2>演进依据</h2><button aria-label="关闭演进详情" onClick={() => setSelected(null)}>×</button></div><h3>{text(selected.title ?? selected.type ?? selected.kind)}</h3><p className="mono break">{label(selected)}</p>
 {!!selected.record && <><p className="prose">{text(record(selected.record).statement ?? record(selected.record).solution, "")}</p><Evidence value={record(selected.record).evidence} onSource={onSource}/></>}
 {!!selected.counterEvidence && <p className="notice">{text(selected.counterEvidence)}</p>}
 {Array.isArray(selected.sources) && <div className="table-wrap"><table><thead><tr><th>来源</th><th>指纹观察</th></tr></thead><tbody>{rows(selected.sources).map((source, i) => <tr key={i}><td className="mono break">{text(source.reference)}</td><td>{text(source.state)}<small className="record-id mono">旧 {text(source.before).slice(0, 12)}<br />今 {text(source.after, "缺失").slice(0, 12)}</small></td></tr>)}</tbody></table></div>}
 <PlainData value={selected} label="完整派生记录与来源"/>{section === "suggestions" && !!q.data?.data.analysisId && <EvolutionSuggestionActions key={text(q.data.data.analysisId) + text(selected.id)} analysisId={text(q.data.data.analysisId)} suggestionId={text(selected.id)} csrf={csrf} onSource={onSource}/>}</aside>}</div>
 {!!q.data?.data.analysisCoverage && <PlainData value={{ options: q.data.data.options, coverage: q.data.data.analysisCoverage }} label="分析范围、窗口与覆盖缺口"/>}
 <EvolutionCommandLookup /><RelationCommandLookup/></>;
}
