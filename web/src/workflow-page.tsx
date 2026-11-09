import { CandidateActions, CandidateCommandLookup } from "./candidate-actions";
import { GenerationWorkspace } from "./generation-actions";
/** 候选工作区只读页面。React state只管理所见材料，不生成任务或决定原生审核状态。 */
import { useEffect, useRef, useState } from "react";
import { record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { Badge, Empty, Pager, PlainData, QueryStatus } from "./components";
import { WorkflowReportPanel } from "./workflow-report";
const kinds = { generations: { label: "模型请求", route: "generation-runs", detail: "generation-run", sections: [["requests", "请求与用量"], ["input", "发送范围"], ["prompt", "实际提示词"], ["output", "成功文本"], ["evidence", "来源材料"], ["materializations", "本地草稿记录"]] },
    candidates: { label: "独立候选", route: "candidate-bundles", detail: "candidate-bundle", sections: [["drafts", "完整候选正文"], ["evidence", "来源材料"], ["review", "独立检查"], ["coverage", "覆盖与缺口"]] },
    imports: { label: "原生导入", route: "candidate-imports", detail: "candidate-import", sections: [] } };
type Kind = keyof typeof kinds;
const labels: Record<string, string> = { planned: "已封存计划", complete: "生成记录完成", materialized: "已形成独立草稿", "approved-for-candidate-import": "仅批准导入候选", "pending-independent-review": "待独立检查", committed: "候选已写入账本", "prepared-not-committed": "已准备，尚未提交", "not-started": "未开始", incomplete: "记录未完成", conflict: "原生状态冲突", "outcome-unknown": "请求结果未知", failed: "失败", interrupted: "中断", rejected: "检查已拒绝", "human-draft": "人类草稿", "model-draft": "模型草稿" };
export const workflowLabel = (v: unknown) => labels[text(v)] ?? text(v);
export function WorkflowPage({csrf}: {csrf: string}) {
    const [generationOpen, setGenerationOpen] = useState(() => new URLSearchParams(location.hash.split("?")[1]).has("generationTask"));
    const [kind, setKind] = useState<Kind>("candidates"), [selected, setSelected] = useState(() => new URLSearchParams(location.hash.split("?")[1]).has("candidateCommand") ? "" : new URLSearchParams(location.hash.split("?")[1]).get("bundleId") ?? ""), [idDraft, setIdDraft] = useState(""), [reportSeed, setReportSeed] = useState<{ runIds: string; bundleIds: string; operationIds: string } | null>(null), pages = usePages();
    const q = useQuery(kinds[kind].route, { limit: "20", cursor: pages.cursor }), reportFocus = useRef<HTMLElement>(null);
    const choose = (id: string) => { setSelected(id); setIdDraft(id); };
    const refresh = () => { pages.reset(); setSelected(""); q.refresh(); };
    useEffect(() => { if (reportSeed) reportFocus.current?.focus(); }, [reportSeed]);
    const report = (id: string) => setReportSeed({ runIds: kind === "generations" ? id : "", bundleIds: kind === "candidates" ? id : "", operationIds: kind === "imports" ? id : "" });
    return <><div className="page-heading"><div><span className="eyebrow">CANDIDATES / 来源与决定</span><h1>候选工作区</h1><p>逐步核对模型请求、完整草稿、独立检查与原生导入。</p></div><button onClick={refresh}>刷新保存材料</button></div>
        <ol className="workflow-stages" aria-label="候选流程"><li>模型请求<span>成功文本仍待解析</span></li><li>独立候选<span>检查只批准导入</span></li><li>原生导入<span>写入待审核候选</span></li><li>原生人审<span>接受后仍核对来源</span></li></ol>
        <p className="notice">查看和下载保持只读。候选检查与导入须分别授权、确认；不会自动执行模型请求或接受知识。</p>
        <button onClick={() => { setGenerationOpen(v => !v); setSelected(""); }}>{generationOpen ? "收起生成任务" : "生成与人工草稿任务"}</button>
        {generationOpen && q.data && !q.loading && <GenerationWorkspace csrf={csrf} onCandidate={id => { setGenerationOpen(false); setKind("candidates"); choose(id); pages.reset(); history.replaceState(null,"",`#workflow?bundleId=${encodeURIComponent(id)}`); q.refresh(); }}/>}
        <div className="segmented workflow-tabs" aria-label="候选资料类别">{(Object.keys(kinds) as Kind[]).map(key => <button key={key} aria-pressed={kind === key} onClick={() => { setKind(key); setSelected(""); setIdDraft(""); pages.reset(); }}>{kinds[key].label}</button>)}</div>
        <form className="toolbar" onSubmit={e => { e.preventDefault(); choose(idDraft.trim()); }}><label className="grow">保存记录 ID<input value={idDraft} onChange={e => setIdDraft(e.target.value)} placeholder="32位记录标识"/></label><button disabled={!idDraft.trim()}>读取指定记录</button></form>
        <CandidateCommandLookup/><QueryStatus {...q} onRetry={refresh}/><section className="section"><div className="table-wrap"><table><thead><tr><th>记录 / 来源</th><th>保存状态</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map(row => <tr key={text(row.id)}><td><strong>{Array.isArray(row.titles) ? row.titles.join("、") : text(row.kind, kinds[kind].label)}</strong><small className="record-id mono">{text(row.id)}</small>{!!row.origin && <small>{workflowLabel(row.origin)} · {text(row.repository)}</small>}</td><td>{workflowLabel(row.status)}{!!row.laterRevisions && <small className="record-id">已有后续人工修订</small>}</td><td><button onClick={() => choose(text(row.id))}>查看保存材料</button></td></tr>)}</tbody></table></div>
        {q.data?.coverage.total === 0 && <Empty title="尚无此类保存材料">先通过已实现的 CLI 准备材料，再在此核对。页面不会自动开始生成。</Empty>}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>
        {selected && <WorkflowDetail key={kind + selected} kind={kind} id={selected} csrf={csrf} close={() => setSelected("")} report={() => report(selected)}/>}
        <section ref={reportFocus} tabIndex={-1} className="section workflow-report"><h2>闭环报告</h2><p className="hint">明确选择记录，导出状态与来源。完整正文需要单独选择；未选导入不会被推断为不存在。</p><WorkflowReportPanel key={JSON.stringify(reportSeed)} seed={reportSeed}/></section>
    </>;
}
function WorkflowDetail({ kind, id, close, report, csrf }: { kind: Kind; id: string; csrf: string; close: () => void; report: () => void }) {
    const [section, setSection] = useState(kinds[kind].sections[0]?.[0] ?? ""), pages = usePages(), heading = useRef<HTMLHeadingElement>(null);
    const q = useQuery(kinds[kind].detail, { id, ...(section ? { section, limit: "10", cursor: pages.cursor } : {}) });
    useEffect(() => { const origin = document.activeElement as HTMLElement | null; heading.current?.focus(); return () => origin?.focus(); }, []);
    const data = q.data?.data;
    return <section className="section workflow-detail"><div className="section-heading"><h2 ref={heading} tabIndex={-1}>保存的完整材料</h2><button aria-label="关闭候选材料" onClick={close}>×</button></div><p className="mono break">{id}</p>
        {!!kinds[kind].sections.length && <label>材料部分<select aria-label="材料部分" value={section} onChange={e => { setSection(e.target.value); pages.reset(); }}>{kinds[kind].sections.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>}
        <QueryStatus {...q} onRetry={() => { pages.reset(); q.refresh(); }}/>{data && <><div className="status-row"><strong>{workflowLabel(data.status)}</strong>{!!data.freshness && <Badge value={text(data.freshness)}/>}<button onClick={report}>加入报告选择</button></div>
            <PlainData value={{ ...data, items: undefined }} label="状态、摘要与覆盖"/>
            {kind === "imports" ? <><p>独立检查批准与原生人审分别记录。下列状态来自权威账本，候选已提交不表示已被接受。</p>{rows(data.nativeReview).map(row => <article className="workflow-record" key={text(row.importedReference)}><h3>{text(row.latestReference)}</h3><Badge value={text(row.decision)}/><p>来源当前：{row.sourceCurrent === null ? "未知" : row.sourceCurrent ? "是" : "否"}；场景未评估。</p><PlainData value={row} label="最初候选与当前完整修订"/></article>)}</> : rows(data.items).map((row, index) => <article key={index} className="workflow-record"><h3>{text(row.title ?? row.reference ?? row.operationId, `记录 ${index + 1}`)}</h3>
                {typeof row.text === "string" ? <pre className="workflow-text">{row.text}</pre> : <><p className="workflow-copy">{text(row.statement ?? row.solution, "")}</p>{!!row.problem && <p>{text(row.problem)}</p>}{["conditions", "contraindications", "uncertainties"].map(key => Array.isArray(row[key]) && <div key={key}><h4>{{ conditions: "适用条件", contraindications: "反例与不适用条件", uncertainties: "不确定性" }[key]}</h4><ul>{(row[key] as unknown[]).map((v, i) => <li key={i}>{text(v)}</li>)}</ul></div>)}</>}
                <PlainData value={record(row)} label="完整原始记录"/></article>)}
            {kind !== "imports" && <Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/>}</>}
        {kind === "candidates" && data && !q.loading && !q.error && <CandidateActions bundleId={id} csrf={csrf} onRefresh={()=>q.refresh()}/> }
    </section>;
}
