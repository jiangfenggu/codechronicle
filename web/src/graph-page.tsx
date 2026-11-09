/**
 * 只读图探索：筛选收窄已保存图，路径只存在浏览器内存中，不写知识关系或自动提升边等级。
 * React状态保存“当前视图”，图版本摘要保存“这条路径依据什么”；两者分开防止跨版本拼接。
 */
import { useEffect, useRef, useState } from "react";
import { useQuery } from "./use-query";
import { Badge, Empty, Pager, PlainData, QueryStatus } from "./components";
import { usePages } from "./pages";
import type { GraphData, GraphNode, Layout, SourceSelection } from "./types";
import "./graph-exploration.css";

const grades: Record<string,string> = { "static-binding": "静态绑定", "syntax-reference": "语法引用", "possible-dispatch": "可能分派", all: "全部已保存等级" };
interface TrailStep { id: string; name: string }
export function GraphPage({ onSource }: { onSource: (source: SourceSelection) => void }) {
    const [kind,setKind]=useState("code"),[scope,setScope]=useState(""),[draft,setDraft]=useState(""),[language,setLanguage]=useState("");
    const [resolution,setResolution]=useState("static-binding"),[direction,setDirection]=useState("both"),[depth,setDepth]=useState("1");
    const [seed,setSeed]=useState(""),[selected,setSelected]=useState<GraphNode|null>(null),[trail,setTrail]=useState<TrailStep[]>([]),[notice,setNotice]=useState("");
    const [view,setView]=useState("graph"),[layout,setLayout]=useState<Layout|null>(null),pages=usePages(),basis=useRef<string|null>(null);
    const q=useQuery("graph",{kind,scope,...(language?{language}:{}),resolution,direction,seed,depth,limit:"80",cursor:pages.cursor});
    const data=q.data?.data as unknown as GraphData|undefined;
    const resetSelection=()=>{pages.reset();setSelected(null);};
    const restart=()=>{resetSelection();setSeed("");setTrail([]);basis.current=null;setNotice("");};
    // 文件/工具/图快照变化时旧路径不能继续。仅更新内存状态；不补建索引或解析图。
    useEffect(()=>{
        if(q.error?.status===409 || data&&data.status!=="current"){
            setSelected(null);setTrail([]);setSeed("");basis.current=null;
            if(q.error||data?.status==="stale"||data?.status==="invalid-or-stale")setNotice("图资料已变化，探索路径已清空。请核对来源后重新开始。");
            return;
        }
        if(data?.graphBasis){
            if(basis.current&&basis.current!==data.graphBasis){setSelected(null);setTrail([]);setSeed("");pages.reset();setNotice("图版本已更新，旧探索路径已清空。");}
            basis.current=data.graphBasis;
        }
    },[data?.graphBasis,data?.status,q.error]);
    useEffect(()=>{
        setLayout(null);if(!data?.nodes?.length||q.error)return;
        const worker=new Worker(new URL("./graph-layout.worker.ts",import.meta.url),{type:"module"});
        worker.onmessage=(event:MessageEvent<Layout>)=>setLayout(event.data);worker.onerror=()=>setView("list");
        worker.postMessage({ids:data.nodes.map(node=>node.id),edges:data.edges.slice(0,500)});return()=>worker.terminate();
    },[data,q.error]);
    const positions=new Map(layout?.nodes.map(node=>[node.id,node])??[]);
    const explore=(node:GraphNode)=>{
        const old=trail.findIndex(step=>step.id===node.id);
        if(old<0&&trail.length>=20){setNotice("探索路径已达到20步，请先回到前面的节点或清空路径。");return;}
        setTrail(old>=0?trail.slice(0,old+1):[...trail,{id:node.id,name:node.name}]);setSeed(node.id);resetSelection();setNotice("");
    };
    const visible=data&&!q.error;
    return <><div className="page-heading"><div><span className="eyebrow">GRAPH / 可核对的关系</span><h1>代码图探索</h1><p>按语言与关系等级浏览，沿双边来源核对代码。</p></div><button onClick={()=>{restart();q.refresh();}}>刷新图</button></div>
        <form className="toolbar graph-filters" onSubmit={e=>{e.preventDefault();setScope(draft);restart();}}>
            <label>图类型<select aria-label="图类型" value={kind} onChange={e=>{setKind(e.target.value);setLanguage("");restart();}}><option value="code">JS / TS 静态图</option><option value="semantic">深度语义图</option></select></label>
            <label>语言<select aria-label="图语言" value={language} onChange={e=>{setLanguage(e.target.value);restart();}}><option value="">全部语言</option>{(data?.languages??[]).map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>关系等级<select aria-label="关系等级" value={resolution} onChange={e=>{setResolution(e.target.value);restart();}}>{Object.entries(grades).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
            <label>展开方向<select aria-label="展开方向" value={direction} onChange={e=>{setDirection(e.target.value);restart();}}><option value="both">双向</option><option value="incoming">入向 · 谁引用它</option><option value="outgoing">出向 · 它引用谁</option></select></label>
            <label>展开跳数<select aria-label="展开跳数" value={depth} onChange={e=>{setDepth(e.target.value);restart();}}>{[0,1,2,3].map(value=><option key={value} value={String(value)}>{value} 跳</option>)}</select></label>
            <label className="grow">仓库 / 文件前缀<input value={draft} onChange={e=>setDraft(e.target.value)} placeholder="例如 root/src"/></label><button className="primary">筛选图</button>
            <div className="segmented" aria-label="图显示方式"><button type="button" aria-pressed={view==="graph"} onClick={()=>setView("graph")}>关系图</button><button type="button" aria-pressed={view==="list"} onClick={()=>setView("list")}>节点列表</button></div>
        </form>
        {notice&&<p className="notice" role="status">{notice}</p>}<QueryStatus {...q} onRetry={()=>{restart();q.refresh();}}/>
        {visible&&<>
            <nav aria-label="图探索路径" className="graph-trail"><button className="link" onClick={restart}>当前筛选全图</button>{trail.map((step,index)=><span key={step.id}><span aria-hidden="true"> › </span><button className="link" aria-current={index===trail.length-1?"step":undefined} onClick={()=>{setTrail(trail.slice(0,index+1));setSeed(step.id);resetSelection();}}>{step.name}</button></span>)}</nav>
            <div className="graph-summary"><Badge value={data.status}/><span>本页 {data.nodes.length} 个节点 · {data.edges.length} 条边</span><span>省略 {data.omittedNodes??0} 个节点 / {data.omittedEdges??0} 条边</span>{seed&&<button className="link" onClick={restart}>取消一跳筛选</button>}</div>
            <div className="graph-grade-legend"><span>实线：静态绑定</span><span>短虚线：语法引用</span><span>长虚线：可能分派</span><span>可能分派保留假设，不能当作运行事实。</span></div>
            <div className={selected?"graph-workspace has-selection":"graph-workspace"}><section className="graph-canvas">
                {!data.nodes.length?<Empty title={data.status==="not-built"?"尚未构建此图":data.status==="disabled"?"深度解析尚未启用":"当前范围没有可展示节点"}>请核对语言、图类型、文件范围和已保存覆盖缺口。</Empty>:
                view==="graph"&&layout?<div className="svg-scroll"><svg viewBox={`0 0 ${layout.width} ${layout.height}`} width={layout.width} height={layout.height} aria-label="代码关系图" role="group"><defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#91a5be"/></marker></defs>
                    {data.edges.map(edge=>{const from=positions.get(edge.from),to=positions.get(edge.to);return from&&to?<path key={edge.id} className="graph-edge" strokeDasharray={edge.resolution==="possible-dispatch"?"10 6":edge.resolution==="syntax-reference"?"3 4":undefined} markerEnd="url(#arrow)" d={`M${from.x+190},${from.y+29} C${from.x+220},${from.y+29} ${to.x-30},${to.y+29} ${to.x},${to.y+29}`}><title>{edge.kind} · {grades[edge.resolution]??edge.resolution}</title></path>:null;})}
                    {data.nodes.map(node=>{const p=positions.get(node.id);return p?<g key={node.id} role="button" tabIndex={0} aria-label={`选择节点 ${node.name}`} aria-pressed={selected?.id===node.id} className={`graph-node ${selected?.id===node.id?"is-selected":""}`} transform={`translate(${p.x},${p.y})`} onClick={()=>setSelected(node)} onKeyDown={e=>{if(e.key==="Enter"||e.key===" "){e.preventDefault();setSelected(node);}}}><title>{node.name} · {node.fileId}</title><rect width="190" height="58" rx="7"/><text x="13" y="23">{node.name.length>24?node.name.slice(0,22)+"…":node.name}</text><text x="13" y="43" className="node-kind">{node.language} · {node.kind} · L{node.startLine}</text></g>:null;})}
                </svg></div>:view==="list"?<div className="table-wrap"><table><thead><tr><th>节点</th><th>语言 / 类型</th><th>来源</th></tr></thead><tbody>{data.nodes.map(node=><tr key={node.id}><td><button className="link" onClick={()=>setSelected(node)}>{node.name}</button></td><td>{node.language} / {node.kind}</td><td className="mono">{node.fileId}:L{node.startLine}</td></tr>)}</tbody></table></div>:<p className="empty">正在布局…</p>}
            </section>{selected&&<aside className="detail-panel"><div className="section-heading"><h2>节点证据</h2><button aria-label="关闭节点详情" onClick={()=>setSelected(null)}>×</button></div><h3>{selected.name}</h3><p className="mono break">{selected.fileId}</p><p>{selected.language} · {selected.kind} · 第 {selected.startLine}–{selected.endLine} 行</p><div className="button-stack"><button className="primary" onClick={()=>onSource(selected)}>查看来源原文</button><button onClick={()=>explore(selected)}>{depth==="1"?"展开此节点一跳":`展开此节点 ${depth} 跳`}</button></div>
                <p className="hint">仅展示范围内已保存的关系；未知调用和省略不代表不存在关联。</p>
                <ul className="graph-edge-evidence">{data.edges.filter(edge=>edge.from===selected.id||edge.to===selected.id).map(edge=><li key={edge.id}><strong>{edge.kind} · {grades[edge.resolution]??edge.resolution}</strong><div className="button-stack"><button onClick={()=>onSource({...edge.source,label:"关系起点"})}>查看关系起点</button><button onClick={()=>onSource({...edge.target,label:"目标声明"})}>查看目标声明</button></div>{edge.assumptions.length>0&&<ul>{edge.assumptions.map((assumption,index)=><li key={index}>{assumption}</li>)}</ul>}</li>)}</ul>
                <PlainData value={data.edges.filter(edge=>edge.from===selected.id||edge.to===selected.id)} label="本页相关边与来源"/>
            </aside>}</div>
            <Pager data={q.data} previous={pages.previous} onNext={cursor=>{setSelected(null);pages.next(cursor);}} onPrevious={()=>{setSelected(null);pages.back();}} onReset={resetSelection}/>
            <PlainData value={{coverage:data.coverage,unresolved:data.unresolved,omissions:data.omissions}} label="覆盖情况与未解析缺口"/>
        </>}
    </>;
}
