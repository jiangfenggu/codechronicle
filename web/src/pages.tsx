/**
 * 只读工作台页面：筛选/选择属于 UI 状态，审核、来源和关系条件始终来自原生 API。
 * Java 对照：这里相当于 ViewModel/DTO 展示层，不能在页面复制一套领域资格算法。
 */
import { useEffect,useState } from "react";
import type { FormEvent } from "react";
import { record, rows, text, request } from "./api";
import { useQuery } from "./use-query";
import { Badge, Empty, Evidence, Pager, PlainData, QueryStatus } from "./components";
import {CancelTask} from "./task-controls";
import {MaintenanceActions,MaintenanceRecovery} from "./maintenance-actions";
import {MemoryReview,CommandLookup} from "./memory-review";
import type { Page, SourceSelection } from "./types";
/** 分页历史只保存服务端游标，筛选变化时重置；409 后重新读取第一页。 */
export function usePages() {
    const [cursors, setCursors] = useState<string[]>([""]);
    return { cursor: cursors.at(-1)!, previous: cursors.length > 1, next: (cursor: string) => setCursors(old => [...old, cursor]),
        back: () => setCursors(old => old.length > 1 ? old.slice(0, -1) : old), reset: () => setCursors([""]) };
}
export function Overview({ navigate }: {
    navigate: (page: Page) => void;
}) {
    const q = useQuery("project"), repositories = rows(q.data?.data.repositories), capabilities = record(q.data?.data.capabilities);
    return <><div className="page-heading"><div><span className="eyebrow">PROJECT / 当前项目</span><h1>从来源开始，理解项目。</h1><p>核对源码、关系与记忆，让每一步判断都有据可查。</p></div><button onClick={q.refresh}>刷新概览</button></div>
    <QueryStatus {...q} onRetry={q.refresh}/>{q.data && <>
      <div className="project-strip"><div><span>项目身份</span><strong className="mono">{text(q.data.data.projectId, "尚未建立")}</strong></div><div><span>已索引文件</span><strong>{q.data.coverage.indexedFiles}</strong></div><div><span>源码遗漏</span><strong>{q.data.coverage.sourceOmissions}</strong></div></div>
      <section className="section"><div className="section-heading"><h2>仓库与基线</h2><span>{repositories.length} 个仓库</span></div>
        {repositories.length ? <div className="table-wrap"><table><thead><tr><th>仓库</th><th>来源类型</th><th>当前 HEAD</th><th>查看</th></tr></thead><tbody>{repositories.map(repo => <tr key={text(repo.id)}><td><strong>{text(repo.id)}</strong></td><td>{repo.git ? "Git 仓库" : "源码目录"}</td><td className="mono">{text(repo.head, "无提交记录")}</td><td><button className="link" onClick={() => navigate("sources")}>浏览源码 ↗</button></td></tr>)}</tbody></table></div> : <Empty title="尚未建立索引">请先用现有 CLI 执行 index，再刷新概览。查看页面不会自动建库。</Empty>}
      </section><div className="overview-grid"><section className="section"><div className="section-heading"><h2>沿着证据阅读</h2></div><div className="reading-links">
        <button onClick={() => navigate("sources")}><span className="reading-symbol">F</span><span><strong>源码与声明</strong><small>按范围定位文件，查看绑定摘要的原文片段。</small></span><b>→</b></button>
        <button onClick={() => navigate("graph")}><span className="reading-symbol">↗</span><span><strong>代码与契约</strong><small>查看静态关系，区分已知连线与未解析缺口。</small></span><b>→</b></button>
        <button onClick={() => navigate("memories")}><span className="reading-symbol">K/X</span><span><strong>知识与经验</strong><small>核对人工决定、来源当前性和完整历史修订。</small></span><b>→</b></button>
      </div></section><section className="section capability"><h2>本机能力</h2><dl><dt>JS / TS 图</dt><dd>已保存事实查询</dd><dt>深度语言图</dt><dd>{capabilities.semantic ? "已配置" : "未启用"}</dd><dt>跨服务契约</dt><dd>{capabilities.contracts ? "已配置" : "未启用"}</dd><dt>工作台操作</dt><dd>{capabilities.tasks?"任务已显式开放":"只读查看"}</dd></dl><p className="hint">已配置不等于已构建或完整覆盖。进入对应页面查看实际结果与缺口。</p><p className="hint">存储盘点、演进投影和写任务将分批接入；当前通过已有 CLI 操作。</p></section></div>
    </>}</>;
}
export function Sources({ onSource }: {
    onSource: (source: SourceSelection) => void;
}) {
    const [draft, setDraft] = useState({ scope: "", q: "" }), [filter, setFilter] = useState(draft), pages = usePages(), q = useQuery("sources", { ...filter, limit: "25", cursor: pages.cursor });
    const submit = (event: FormEvent) => { event.preventDefault(); pages.reset(); setFilter({ ...draft }); };
    return <><div className="page-heading"><div><span className="eyebrow">SOURCE / 文件与声明</span><h1>源码浏览</h1><p>文件路径、声明线索和原文，始终绑定当前索引。</p></div><button onClick={() => { pages.reset(); q.refresh(); }}>刷新来源</button></div>
    <form className="toolbar" onSubmit={submit}><label>仓库 / 文件前缀<input value={draft.scope} onChange={e => setDraft({ ...draft, scope: e.target.value })} placeholder="例如 root/src"/></label><label className="grow">路径或声明<input value={draft.q} onChange={e => setDraft({ ...draft, q: e.target.value })} placeholder="搜索文件名、函数或类型"/></label><button className="primary">筛选来源</button></form>
    <QueryStatus {...q} onRetry={() => { pages.reset(); q.refresh(); }}/>
    <section className="section"><div className="table-wrap"><table><thead><tr><th>文件</th><th>语言</th><th>声明线索</th><th>大小</th><th>摘要</th></tr></thead><tbody>{rows(q.data?.data.items).map(file => <tr key={text(file.fileId)}><td><button className="link mono" onClick={() => onSource({ fileId: text(file.fileId), contentHash: text(file.contentHash) })}>{text(file.fileId)}</button></td><td>{text(file.language)}</td><td className="symbol-cell">{rows(file.symbols).slice(0, 5).map(symbol => <span key={text(symbol.name) + text(symbol.line)}>{text(symbol.name)} <small>L{text(symbol.line)}</small></span>)}</td><td>{text(file.bytes)} B</td><td className="mono" title={text(file.contentHash)}>{text(file.contentHash).slice(0, 10)}</td></tr>)}</tbody></table></div>
      {q.data?.coverage.total === 0 && <Empty />}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section></>;
}
/** 通用列表共用分页/失败状态，详情仍按领域类型展示，避免把所有资料降级为一块 JSON。 */
export function Records({ kind, onSource, taskControl,csrf }: {
    csrf?:string;
    taskControl?:{csrf:string};
    kind: "memories" | "maintenance" | "jobs" | "artifacts";
    onSource: (source: SourceSelection) => void;
}) {
    const [memoryKind, setMemoryKind] = useState(()=>new URLSearchParams(location.hash.split("?")[1]).get("kind")==="experience"?"experience":"knowledge"), [mode, setMode] = useState("latest"), [selected, setSelected] = useState<Record<string, unknown> | null>(null), pages = usePages();
    const [proposalFilter,setProposalFilter]=useState(()=>kind==="maintenance"?new URLSearchParams(location.hash.split("?")[1]).get("proposalId")??"":"");
    const [memoryId, setMemoryId] = useState(() => kind === "memories" ? new URLSearchParams(location.hash.split("?")[1]).get("id") ?? "" : "");
    const [allowReview,setAllowReview]=useState(false),[allowApply,setAllowApply]=useState(false);
    useEffect(()=>{if(!["memories","maintenance"].includes(kind)||!csrf)return;const controller=new AbortController();void request<{allowReview:boolean;allowApply:boolean}>("capabilities",{signal:controller.signal}).then(value=>{setAllowReview(value.allowReview===true);setAllowApply(value.allowApply===true);}).catch(()=>setAllowReview(false));return()=>controller.abort();},[kind,csrf]);
    const params: Record<string, string> = kind === "memories" ? { kind: memoryKind, mode, limit: "20", cursor: pages.cursor, ...(memoryId ? { id: memoryId } : {}) } : { limit: "20", cursor: pages.cursor,...kind==="maintenance"&&proposalFilter?{id:proposalFilter}:{} };
    const q = useQuery(kind, params,kind==="jobs"&&!pages.cursor?5000:0), titles = { memories: ["MEMORY / 原生记忆", "知识与经验", "审核决定、来源当前性与场景资格是不同事实。"], maintenance: ["MAINTENANCE / 人工治理", "整理提案", "阅读完整提案与当前性；审核和应用需要独立授权与确认。"], jobs: ["RUNS / 已有记录", "运行记录", "查看已保存任务与结果。刷新页面不会重新执行任务。"], artifacts: ["ARTIFACTS / 登记依据", "结果产物", "只有原生事件登记且摘要一致的文本产物可以下载。"] }[kind];
    // 过滤由后端在分页前执行，不在第一页猜测目标。刷新会再次取当前修订；历史模式不自动选旧修订。
    useEffect(()=>{if(kind!=="memories"||!memoryId||mode!=="latest"||selected)return;const row=rows(q.data?.data.items).find(row=>record(row.record).id===memoryId);if(row)setSelected(row);},[q.data]);
    return <><div className="page-heading"><div><span className="eyebrow">{titles[0]}</span><h1>{titles[1]}</h1><p>{titles[2]}</p></div><button onClick={() => { pages.reset(); setSelected(null); q.refresh(); }}>刷新记录</button></div>
    {kind==="maintenance"&&proposalFilter&&<p className="notice mono break">指定提案 {proposalFilter} <button onClick={()=>{setProposalFilter("");setSelected(null);pages.reset();}}>显示全部提案</button></p>}
    {kind==="memories"&&memoryId&&<p className="notice mono break">指定记忆 {memoryId} <button onClick={()=>{setMemoryId("");setSelected(null);pages.reset();history.replaceState(null,"",`#memories?kind=${memoryKind}`);}}>显示全部记忆</button></p>}
    {kind === "memories" && <div className="toolbar"><label>记忆类型<select value={memoryKind} onChange={e => { setMemoryKind(e.target.value); setMemoryId(""); history.replaceState(null,"",`#memories?kind=${e.target.value}`); pages.reset(); setSelected(null); }}><option value="knowledge">K · 领域知识</option><option value="experience">X · 工程经验</option></select></label><label>版本范围<select value={mode} onChange={e => { setMode(e.target.value); pages.reset(); setSelected(null); }}><option value="latest">最新修订</option><option value="history">全部历史</option></select></label><span className="hint">本页面未执行任务场景匹配</span></div>}
    {kind==="memories"&&<CommandLookup/>}{kind==="maintenance"&&<CommandLookup>{value=>csrf&&allowApply?<MaintenanceRecovery result={value} csrf={csrf}/>:null}</CommandLookup>}
    <QueryStatus {...q} onRetry={() => { pages.reset(); q.refresh(); }}/>
    <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>{kind === "memories" ? "条目 / 修订" : "记录"}</th><th>状态</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map((row, i) => {
            const item = kind === "memories" ? record(row.record) : kind === "maintenance" ? record(row.proposal) : row, id = text(item.id, String(i));
            const title = kind === "memories" ? text(item.title) : kind === "maintenance" ? text(record(record(row.latest).plan).action) : kind === "jobs" ? text(row.action) : text(row.name);
            return <tr key={id + text(item.revision, "")} className={selected === row ? "selected" : ""}><td><strong>{title}</strong><small className="record-id mono">{id}{item.revision ? ` · r${item.revision}` : ""}</small></td><td>{kind === "memories" ? <><Badge value={text(item.decision)}/><small className="record-id">{row.sourceCurrent ? "来源当前" : "来源失效"} · {row.latest ? "最新" : "历史"}</small></> : <Badge value={text(row.state ?? row.status, "已登记")}/>}</td><td><button className="link" onClick={() => setSelected(row)} aria-label={`查看 ${title}`}>查看 →</button></td></tr>;
        })}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty />}<Pager data={q.data} previous={pages.previous} onNext={cursor => { setSelected(null); pages.next(cursor); }} onPrevious={() => { setSelected(null); pages.back(); }} onReset={() => { setSelected(null); pages.reset(); }}/></section>
    {selected && <aside className="detail-panel"><div className="section-heading"><h2>记录详情</h2><button onClick={() => setSelected(null)} aria-label="关闭记录详情">×</button></div>{kind === "memories" ? <MemoryDetail key={text(record(selected.record).id) + text(record(selected.record).revision)+memoryKind} row={selected} kind={memoryKind} onSource={onSource} reviewCsrf={allowReview?csrf:undefined} onRefresh={()=>{setSelected(null);pages.reset();q.refresh();}}/> : kind === "maintenance" ? <><Badge value={text(selected.state)}/><p>{record(selected.freshness).current ? "提案依据仍当前；查看不构成批准。" : "提案已应用或依据有变化，请核对当前性原因。"}</p><PlainData value={selected} label="完整提案、差异与依据"/>{csrf&&(allowReview||allowApply)&&<MaintenanceActions key={text(record(selected.proposal).id)+text(record(selected.latest).revision)} view={selected} csrf={csrf} allowReview={allowReview} allowApply={allowApply} onRefresh={()=>{setSelected(null);pages.reset();q.refresh();}}/>}</> : kind === "jobs" ? <JobDetail key={text(selected.id)} id={text(selected.id)} onSource={onSource} taskControl={taskControl}/> : <ArtifactDetail id={text(selected.id)}/>}</aside>}</div></>;
}
function MemoryDetail({ row, kind, onSource,reviewCsrf,onRefresh }: {
    reviewCsrf?:string;onRefresh:()=>void;
    row: Record<string, unknown>;
    kind: string;
    onSource: (source: SourceSelection) => void;
}) {
    const [history, setHistory] = useState(false), item = record(row.record);
    return <><h3>{text(item.title)}</h3><div className="status-row"><Badge value={text(item.decision)}/><Badge value={text(item.lifecycle, "active")}/><span>{row.sourceCurrent ? "来源当前" : "来源失效"}</span></div><p className="prose">{text(item.statement ?? item.problem, "")}</p>{item.solution && <><h4>处理方式</h4><p className="prose">{text(item.solution)}</p></>}
    {item.conditions && <><h4>适用条件</h4><PlainData value={{ conditions: item.conditions, contraindications: item.contraindications }} label="条件与反例"/></>}
    <Evidence value={item.evidence} onSource={onSource}/><p className="hint">{row.baseConditionsMet === false ? "未进入原生基础可用集合。" : "来源有效仍需人工决定与任务场景匹配。"}当前未评估具体场景。</p><PlainData value={row} label="完整修订与原生锚点"/>
    <button onClick={() => setHistory(value => !value)}>{history ? "收起历史" : "查看完整修订历史"}</button>{history && <MemoryHistory id={text(item.id)} kind={kind}/>} {reviewCsrf&&<MemoryReview row={row} kind={kind} csrf={reviewCsrf} onRefresh={onRefresh}/>}</>;
}
function MemoryHistory({ id, kind }: {
    id: string;
    kind: string;
}) { const pages = usePages(), q = useQuery("memory", { id, kind, limit: "5", cursor: pages.cursor }); return <div className="history"><QueryStatus {...q} onRetry={() => { pages.reset(); q.refresh(); }}/>{rows(q.data?.data.items).map(row => { const item = record(row.record); return <article key={text(item.revision)}><h4>修订 {text(item.revision)} · <Badge value={text(item.decision)}/></h4><p className="prose">{text(item.statement ?? item.solution)}</p><p className="hint">{text(item.rationale)}</p><PlainData value={row}/></article>; })}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></div>; }
export function JobDetail({ id, onSource, taskControl }: {
    taskControl?:{csrf:string};
    id: string;
    onSource: (source: SourceSelection) => void;
}) { const [interval,setIntervalMs]=useState(1000),q = useQuery("job", { id },interval), item = rows(q.data?.data.items)[0], result = record(item?.result);
useEffect(()=>{setIntervalMs(["queued","running"].includes(text(item?.status))?1000:5000);},[item?.status]);
return <><QueryStatus {...q} onRetry={q.refresh}/>{item && <><Badge value={text(item.status)}/>{taskControl&&<CancelTask id={id} status={text(item.status)} csrf={taskControl.csrf} requested={item.cancelRequested===true} onChanged={q.refresh}/>}<p className="hint">创建于 {text(item.createdAt)} · 结束于 {text(item.finishedAt)}</p>{item.result !== null && item.result !== undefined ? <><p className="prose">{typeof item.result === "string" ? item.result : text(result.answer ?? result.summary, "")}</p><Evidence value={result.evidence} onSource={onSource}/><PlainData value={item.result} label="完整任务结果（原文）"/></> : <Empty title="此任务暂无完成结果"/>}</>}</>; }
function ArtifactDetail({ id }: {
    id: string;
}) {
    const q = useQuery("artifact", { id }), [error, setError] = useState("");
    const download = async () => {
        setError("");
        try {
            // 下载前重新请求核验，不能把已显示的旧正文当作刚刚验证的产物。
            const value = await request<{
                data: {
                    content: string;
                    name: string;
                };
            }>(`artifacts/${id}`);
            if (typeof value.data?.content !== "string")
                throw new Error("产物格式无效");
            const blob = new Blob([value.data.content], { type: "text/plain;charset=utf-8" }), href = URL.createObjectURL(blob), a = document.createElement("a");
            a.href = href;
            a.download = `artifact-${id.slice(0, 16)}.txt`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(href), 1000);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : "下载失败");
        }
    };
    return <><QueryStatus {...q} onRetry={q.refresh}/>{error && <p role="alert">{error}</p>}{q.data && <><h3>{text(q.data.data.name)}</h3><button onClick={() => void download()}>下载核验后的文本</button><pre className="artifact-text">{text(q.data.data.content)}</pre></>}</>;
}
export function Contracts({ onSource }: {
    onSource: (source: SourceSelection) => void;
}) {
    const [scope, setScope] = useState(""), [draft, setDraft] = useState(""), [section, setSection] = useState("endpoints"), [selected, setSelected] = useState<Record<string, unknown> | null>(null), pages = usePages();
    const q = useQuery("contracts", { scope, section, limit: "25", cursor: pages.cursor });
    const sections = [['endpoints', 'Java HTTP 端点'], ['http-relations', 'HTTP 静态关联'], ['message-endpoints', '消息生产与消费'], ['message-relations', '消息静态关联'], ['message-coverage', '消息覆盖'], ['message-unresolved', '未关联消息'], ['operations', '规格操作'], ['schemas', '结构声明'], ['relations', '规格引用'], ['services', '服务'], ['coverage', '规格覆盖'], ['http-coverage', 'Java 覆盖'], ['unresolved', '未解析关系']];
    return <><div className="page-heading"><div><span className="eyebrow">CONTRACT / 跨服务证据</span><h1>契约关系</h1><p>规格声明和静态关联各自保留来源与假设；不表示运行时验证。</p></div><button onClick={() => { pages.reset(); setSelected(null); q.refresh(); }}>刷新契约</button></div>
    <form className="toolbar" onSubmit={e => { e.preventDefault(); setScope(draft); pages.reset(); setSelected(null); }}><label>服务 ID<input value={draft} onChange={e => setDraft(e.target.value)} placeholder="留空查看全部已配置服务"/></label><label>资料类型<select value={section} onChange={e => { setSection(e.target.value); pages.reset(); setSelected(null); }}>{sections.map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label><button className="primary">筛选契约</button></form>
    <QueryStatus {...q} onRetry={() => { pages.reset(); q.refresh(); }}/>{q.data && <div className="status-row"><Badge value={text(q.data.data.status)}/><span>{section.startsWith("message-") ? scope ? "仅显示本服务；跨服务关联已隐藏" : `消息关系预算遗漏 ${text(record(q.data.data.messageCoverage).omittedRelations, "0")} 条` : `范围外关联省略 ${text(q.data.data.scopeOmittedRelations, "0")} 条`}</span></div>}
    <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>声明 / 操作</th><th>服务 / 等级</th><th>来源</th></tr></thead><tbody>{rows(q.data?.data.items).map((row, i) => {
            const source = record(row.source ?? (Array.isArray(row.evidence) ? row.evidence[0] : null));
            const producer = record(row.producerEndpoint), consumer = record(row.consumerEndpoint);
            const label = producer.id ? `${text(producer.topic)} · ${text(producer.serviceId)} → ${text(consumer.serviceId)}` : `${text(row.httpMethod ?? record(row.signature).method ?? row.method, "")} ${text(row.path ?? record(row.signature).path ?? row.topic ?? row.name ?? row.id ?? row.fileId ?? row.reason, "查看关系")}`;
            return <tr key={text(row.id, String(i))}><td><button className="link" onClick={() => setSelected(row)}>{label}</button></td><td>{text(row.serviceId ?? row.grade ?? row.status)}</td><td>{typeof source.fileId === "string" && typeof source.contentHash === "string" ? <button className="link mono" onClick={() => onSource({ fileId: source.fileId as string, contentHash: source.contentHash as string, startLine: Number(source.startLine) || 1 })}>{source.fileId as string}</button> : "见完整依据"}</td></tr>;
        })}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty title={q.data.data.status === "disabled" ? "契约能力尚未启用" : q.data.data.status === "not-built" ? "尚未构建契约" : "此范围暂无契约记录"}/>}<Pager data={q.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>{selected && <aside className="detail-panel"><div className="section-heading"><h2>声明与依据</h2><button aria-label="关闭契约详情" onClick={() => setSelected(null)}>×</button></div><ContractEvidence value={selected} onSource={onSource}/><PlainData value={selected} label="完整声明、假设与依据"/></aside>}</div>
    {q.data && <PlainData value={{ limitations: q.data.data.limitations, httpLimitations: q.data.data.httpLimitations, messageLimitations: q.data.data.messageLimitations, messageCoverage: q.data.data.messageCoverage }} label="解析范围与限制"/>}</>;
}
/** 双边端点由后端同一快照投影，页面只显示来源，不重新匹配服务或猜测关系。 */
function ContractEvidence({ value, onSource }: {
    value: Record<string, unknown>;
    onSource: (source: SourceSelection) => void;
}) {
    const message = !!value.producerEndpoint;
    const endpoints = (message ? [record(value.producerEndpoint), record(value.consumerEndpoint)] : [record(value.clientEndpoint), record(value.providerEndpoint)]).filter(endpoint => endpoint.id);
    const anchors = endpoints.length ? endpoints.flatMap(endpoint => rows(endpoint.evidence)) : [record(value.source), record(value.target), ...rows(value.evidence)];
    // 多个AST节点可能位于同一行；源码抽屉按行跳转，所以相同文件/摘要/行只展示一个入口。
    // 完整列范围仍保存在下方原始依据中，不能为精简UI删掉原生证据。
    const sourceRows = [...new Map(anchors.filter(anchor => typeof anchor.fileId === "string" && typeof anchor.contentHash === "string").map(anchor => [JSON.stringify([anchor.fileId, anchor.contentHash, anchor.startLine]), anchor])).values()];
    return <>{endpoints.length === 2 && <div className="contract-pair"><div><strong>{text(endpoints[0]?.serviceId)}</strong><span>{message ? "生产者" : "消费者"}</span></div><span aria-label="静态关联">→</span><div><strong>{text(endpoints[1]?.serviceId)}</strong><span>{message ? "消费者" : "提供者"}</span></div></div>}
    {value.grade && <Badge value={text(value.grade)}/>}<p className="hint">规格或静态关系不表示运行时已验证。完整条件与缺口见下方记录。</p>
    <div className="evidence-list">{sourceRows.map((anchor, i) => <button key={i} className="link mono" onClick={() => onSource({ fileId: text(anchor.fileId), contentHash: text(anchor.contentHash), startLine: Number(anchor.startLine) || 1 })}>{text(anchor.fileId)} · L{text(anchor.startLine)}</button>)}</div>
    {value.assumptions && <PlainData value={value.assumptions} label="静态关联假设"/>}</>;
}
