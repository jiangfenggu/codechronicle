/** 候选Web命令：所见完整摘要+独立确认。requestId查询不重放，恢复使用原生operationId和新requestId。 */
import { useEffect, useRef, useState } from "react";
import { request, record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { PlainData, QueryStatus } from "./components";
function remember(bundleId: string, requestId: string) { history.replaceState(null, "", `#workflow?bundleId=${encodeURIComponent(bundleId)}&candidateCommand=${encodeURIComponent(requestId)}`); }
export function CandidateCommandResult({ value }: { value: Record<string, unknown> }) {
    const o = record(value.outcome), committed = value.authority === "committed";
    return <div className="command-result" aria-live="polite"><strong>{committed ? value.action === "candidate-review" ? "已核对独立检查决定" : "已核对原生候选提交" : "尚未确认全部动作完成"}</strong>
        <p>命令日志：{text(value.journalStatus)}；原生状态：{text(o.nativeState, "未知")}。</p><p>{committed ? "此结果不会替代原生知识接受，也不会重复追加候选。" : "保留命令标识，先查询结果。明确恢复需要新请求，继续使用原生操作标识。"}</p>
        <p className="mono break">原生操作 {text(o.operationId)}</p>
        {Array.isArray(o.outputRevisions) && o.outputRevisions.map((v, i) => { const match = /^([KX]):([a-f0-9]{24}):1$/.exec(text(v)); return match && <p key={i}><a href={`#memories?kind=${match[1] === "K" ? "knowledge" : "experience"}&id=${match[2]}`}>打开原生人审：{text(v)}</a></p>; })}
        <PlainData value={value} label="命令记录与权威回执观察"/>
    </div>;
}
export function CandidateCommandLookup() {
    const [id, setId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("candidateCommand") ?? ""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const load = async () => { try { setResult(await request<Record<string, unknown>>(`candidate-commands/${encodeURIComponent(id)}`)); setError(""); } catch(e) { setError(e instanceof Error ? e.message : "查询失败"); } };
    useEffect(() => { if(id) void load(); }, []);
    return <section className="section candidate-command-lookup"><h2>候选命令查询</h2><form className="toolbar" onSubmit={e=>{e.preventDefault();void load();}}><label className="grow">候选命令 ID<input value={id} onChange={e=>setId(e.target.value)}/></label><button disabled={!id}>查询保存的候选命令</button></form>{error&&<p role="alert">{error}</p>}{result&&<CandidateCommandResult value={result}/>}</section>;
}
export function CandidateActions({ bundleId, csrf, onRefresh }: { bundleId: string; csrf: string; onRefresh: () => void }) {
    const q = useQuery("candidate-action", { id: bundleId }), [caps,setCaps]=useState<Record<string,unknown>>({}), [decision,setDecision]=useState("accept"), [note,setNote]=useState(""), [confirmed,setConfirmed]=useState(false), [importConfirmed,setImportConfirmed]=useState(false), [pending,setPending]=useState(false), [submitted,setSubmitted]=useState(""), [result,setResult]=useState<Record<string,unknown>|null>(null), [error,setError]=useState("");
    const pendingRef = useRef(false), resultFocus=useRef<HTMLDivElement>(null);
    useEffect(()=>{const c=new AbortController();void request<Record<string,unknown>>("capabilities",{signal:c.signal}).then(setCaps).catch(()=>{});return()=>c.abort();},[]);
    const view=record(q.data?.data), review=record(view.review), operation=record(view.operation), ready=!!q.data&&!q.loading&&!q.error;
    const refresh=()=>{if(pendingRef.current)return;setSubmitted("");setConfirmed(false);setImportConfirmed(false);setError("");q.refresh();onRefresh();};
    const submit=async(action:"candidate-review"|"candidate-import")=>{
        if(!ready||pendingRef.current||submitted)return;
        if(action==="candidate-review"? !view.reviewable||!confirmed||!note.trim():!view.importable||!importConfirmed)return;
        pendingRef.current=true;setPending(true);setError("");setResult(null);
        const requestId=crypto.randomUUID(),operationId=action==="candidate-import"&&typeof operation.operationId==="string"?operation.operationId:crypto.randomUUID().replace(/-/g,"");
        const body=action==="candidate-review"?{version:1,requestId,projectId:view.projectId,bundleId,expectedHash:view.planHash,decision,note,operationId}:{version:1,requestId,projectId:view.projectId,kind:view.kind,bundleId,planHash:view.planHash,reviewHash:review.reviewHash,operationId};
        setSubmitted(requestId);remember(bundleId,requestId);
        try{setResult(await request<Record<string,unknown>>(`commands/${action}`,{method:"POST",csrf,body}));}
        catch(e){setError(`${e instanceof Error?e.message:"应答未知"} 保留命令ID，先查询本次命令。`);}
        finally{pendingRef.current=false;setPending(false);resultFocus.current?.focus();}
    };
    const lookup=async()=>{try{setResult(await request<Record<string,unknown>>(`candidate-commands/${submitted}`));setError("");}catch(e){setError(e instanceof Error?e.message:"查询失败");}};
    return <section className="candidate-actions"><h3>候选检查与明确导入</h3><QueryStatus {...q} onRetry={refresh}/>{q.data&&<>
        <p>来源：{view.origin==="model-draft"?"模型草稿":"人类草稿"}；账本：{text(view.kind)}。先核对完整材料，检查只决定是否导入 candidate。</p>
        <p className="mono break">候选摘要 {text(view.planHash)}</p><PlainData value={{drafts:view.drafts,evidence:view.evidence,coverage:view.coverage}} label="核对完整候选、条件、反例与来源"/>
        {rows(view.drafts).map((d,i)=><article key={i}><h4>{text(d.title)}</h4><p className="workflow-copy">{text(d.statement??d.solution)}</p></article>)}
        {view.review&&<><h4>独立检查记录</h4><p>{review.decision==="accept"?"已批准导入候选，尚未因此接受知识":"已拒绝此候选材料"}</p><PlainData value={review} label="完整独立检查决定"/></>}
        {caps.candidateReview===true&&!view.review&&<form className="memory-review" onSubmit={e=>{e.preventDefault();void submit("candidate-review");}}><h4>独立检查</h4>{!view.reviewable&&<p className="notice">来源已变化，当前材料不能继续检查。请先通过 CLI 准备新的完整计划。</p>}
            <label>候选检查决定<select value={decision} disabled={pending||!!submitted} onChange={e=>{setDecision(e.target.value);setConfirmed(false);}}><option value="accept">批准导入候选</option><option value="reject">拒绝此候选材料</option></select></label>
            <label>候选检查理由<textarea value={note} maxLength={4000} rows={3} disabled={pending||!!submitted} onChange={e=>setNote(e.target.value)}/></label>
            <label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={!ready||!view.reviewable||pending||!!submitted} onChange={e=>setConfirmed(e.target.checked)}/>我已核对完整候选及来源，确认这次独立检查不等于接受知识。</label>
            <button className="primary" disabled={!ready||!view.reviewable||!note.trim()||!confirmed||pending||!!submitted}>提交候选检查</button></form>}
        {review.decision==="accept"&&<><h4>拟写入的原生候选</h4><p className="mono break">目标账本摘要 {text(view.targetLedgerHash)}</p><PlainData value={{outputs:view.outputs,reviewHash:review.reviewHash,operation:view.operation}} label="完整导入范围与恢复状态"/></>}
        {caps.candidateImport===true&&review.decision==="accept"&&<form className="memory-review" onSubmit={e=>{e.preventDefault();void submit("candidate-import");}}><h4>{view.operation?"显式恢复原导入":"导入待审核候选"}</h4><p>仅写入 candidate；原模型／人类来源保持，后续须在原生人审页面单独接受。</p>{!view.importable&&<p className="notice">当前材料或原生状态不允许继续。请查询原命令，保留旧记录。</p>}
            <label className="task-confirm"><input type="checkbox" checked={importConfirmed} disabled={!ready||!view.importable||pending||!!submitted} onChange={e=>setImportConfirmed(e.target.checked)}/>我已核对目标账本、检查摘要和新增修订，明确执行本次导入或恢复。</label>
            <button className="primary" disabled={!ready||!view.importable||!importConfirmed||pending||!!submitted}>{view.operation?"恢复原导入与展示":"导入 candidate"}</button></form>}
        {caps.candidateReview!==true&&caps.candidateImport!==true&&<p className="hint">当前服务只开放候选材料查看，未开放检查或导入权限。</p>}
    </>}{error&&<p role="alert" className="notice error">{error}</p>}<div ref={resultFocus} tabIndex={-1}>{submitted&&<><p className="mono break">候选命令 ID：{submitted}</p><button disabled={pending} onClick={()=>void lookup()}>查询本次候选命令</button></>}{result&&<CandidateCommandResult value={result}/>}</div><button disabled={pending} onClick={refresh}>刷新候选检查与导入状态</button></section>;
}
