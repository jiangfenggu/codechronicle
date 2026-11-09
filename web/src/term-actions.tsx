/** 术语写入仅由确认后的事件触发；响应失败保留请求ID，刷新和effect只做GET。 */
import { useEffect, useState } from "react";
import { request, query, record, rows, text } from "./api";
import { Badge, PlainData } from "./components";
const op = () => crypto.randomUUID().replace(/-/g, "");
export function TermCommandResult({ value }: {
    value: Record<string, unknown>;
}) { const result = record(value.outcome); return <div className="command-result"><Badge value={text(value.status)}/><p>{value.authority === "committed" ? "已核对原子术语修订与回执；未修改 K/X 或自动开启排名。" : "术语提交尚未确认，保留命令 ID 并查询。"}</p><p>日志 {text(value.journalStatus)}；原生决定 {text(result.decision)}</p><p className="mono break">{text(result.reference)}</p><PlainData value={value} label="术语命令与原生回执"/></div>; }
export function TermCommandLookup() { const [id, setId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("termCommand") ?? ""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState(""); const load = async (value = id) => { try {
    setResult(await request<Record<string, unknown>>(`term-commands/${value}`));
    setError("");
}
catch (e) {
    setError(e instanceof Error ? e.message : "查询失败");
} }; useEffect(() => { if (id)
    void load(); const change = () => { const id = new URLSearchParams(location.hash.split("?")[1]).get("termCommand"); if (id) {
    setId(id);
    void load(id);
} }; window.addEventListener("hashchange", change); return () => window.removeEventListener("hashchange", change); }, []); return <section className="section term-command-lookup"><h2>查询术语命令</h2><form className="toolbar" onSubmit={e => { e.preventDefault(); void load(); }}><label>术语命令 ID<input value={id} onChange={e => setId(e.target.value)}/></label><button disabled={!id}>查询术语提交</button></form>{error && <p role="alert">{error}</p>}{result && <TermCommandResult value={result}/>}</section>; }
export function TermReviewForm({ row, csrf, enabled, onRefresh }: {
    row: Record<string, unknown>;
    csrf: string;
    enabled: boolean;
    onRefresh: () => void;
}) {
    const r = record(row.record), [decision, setDecision] = useState(r.decision === "accepted" ? "revoke" : "accept"), [note, setNote] = useState(""), [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState(false), [id, setId] = useState(""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const eligible = enabled && row.latest === true && (r.decision === "accepted" || r.decision === "candidate" && row.sourceCurrent === true);
    const submit = async () => { if (!eligible || !confirmed || pending || id || !note.trim())
        return; const requestId = crypto.randomUUID(); setId(requestId); setPending(true); setError(""); location.hash = `terms?termCommand=${requestId}`; try {
        setResult(await request<Record<string, unknown>>("commands/term-review", { method: "POST", csrf, body: { requestId, termId: r.termId, revision: r.revision, expectedHash: r.recordHash, decision, note, operationId: op() } }));
    }
    catch (e) {
        setError(`${e instanceof Error ? e.message : "应答未知"} 先查询原命令。`);
    }
    finally {
        setPending(false);
    } };
    return <section className="term-review"><h3>独立术语人审</h3><p>接受或驳回候选需要当前来源；撤销已接受状态允许来源失效。修订和历史保持。</p><form className="memory-review" onSubmit={e => { e.preventDefault(); void submit(); }}><label>术语审核决定<select aria-label="术语审核决定" value={decision} disabled={!eligible || pending || !!id} onChange={e => { setDecision(e.target.value); setConfirmed(false); }}>{r.decision === "accepted" ? <option value="revoke">撤销接受</option> : <><option value="accept">接受候选</option><option value="reject">驳回候选</option></>}</select></label><label>术语审核理由<textarea maxLength={4000} value={note} disabled={!eligible || pending || !!id} onChange={e => setNote(e.target.value)}/></label><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={!eligible || pending || !!id} onChange={e => setConfirmed(e.target.checked)}/>我已核对完整术语、原文出处、范围与反例。</label><button disabled={!eligible || pending || !!id || !confirmed || !note.trim()}>提交术语审核</button></form>{error && <p role="alert" className="notice error">{error}</p>}{id && <button onClick={() => void request<Record<string, unknown>>(`term-commands/${id}`).then(setResult).catch(e => setError(String(e)))}>查询本次术语审核</button>}{result && <TermCommandResult value={result}/>}<button disabled={pending} onClick={onRefresh}>刷新核对术语新修订</button></section>;
}
export function TermDraftForm({ analysis, available, csrf, enabled }: {
    analysis: Record<string, unknown>;
    available: Record<string, unknown>[];
    csrf: string;
    enabled: boolean;
}) {
    const [chosen, setChosen] = useState<Record<string, unknown>[]>([]), [canonical, setCanonical] = useState(""), [note, setNote] = useState(""), [reviseId, setReviseId] = useState(""), [previous, setPrevious] = useState<Record<string, unknown> | null>(null), [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState(false), [id, setId] = useState(""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const select = (candidate: Record<string, unknown>) => { setConfirmed(false); setCanonical(""); setChosen(values => values.some(c => c.id === candidate.id) ? values.filter(c => c.id !== candidate.id) : values.length < 8 ? [...values, candidate] : values); };
    const loadPrevious = async () => { setConfirmed(false); setPrevious(null); try {
        const controller = new AbortController(), data = await query("terms", { termId: reviseId, latest: "true", limit: "1" }, controller.signal), current = rows(data.data.items).find(r => r.latest === true);
        if (!current)
            throw new Error("没有找到最新术语；请核对ID和历史分页");
        setPrevious(record(current.record));
        setError("");
    }
    catch (e) {
        setError(String(e));
    } };
    const eligible = enabled && analysis.status === "complete" && chosen.length > 0 && chosen.some(c => c.normalized === canonical) && (!reviseId || !!previous);
    const submit = async () => {
        if (!eligible || pending || id || !confirmed || !note.trim())
            return;
        const requestId = crypto.randomUUID();
        setId(requestId);
        setPending(true);
        setError("");
        location.hash = `terms?termCommand=${requestId}`;
        const body = { requestId, analysisId: analysis.analysisId, analysisHash: analysis.bundleHash, candidateIds: chosen.map(c => c.id), canonicalForm: canonical, note, operationId: op(), ...previous ? { termId: previous.termId, revision: previous.revision, expectedHash: previous.recordHash } : {} };
        try {
            setResult(await request<Record<string, unknown>>(`commands/${previous ? "term-revise" : "term-propose"}`, { method: "POST", csrf, body }));
        }
        catch (e) {
            setError(`${String(e)} 保留命令ID，先查询。`);
        }
        finally {
            setPending(false);
        }
    };
    return <section className="section term-draft"><h2>组合有出处的术语候选</h2><p>最多选择8个词形候选；规范词必须来自选择。新建/完整修订都只追加 candidate。</p><div>{available.map(c => <label className="task-confirm" key={text(c.id)}><input type="checkbox" disabled={!enabled || pending || !!id} checked={chosen.some(v => v.id === c.id)} onChange={() => select(c)}/>{text(c.normalized)}</label>)}</div><PlainData value={{ selected: chosen, sources: analysis.sources, request: analysis.request }} label="所选原词、原字段上下文与范围"/>
 <form className="memory-review" onSubmit={e => { e.preventDefault(); void submit(); }}><label>规范词<select aria-label="规范词" value={canonical} disabled={pending || !!id} onChange={e => { setCanonical(e.target.value); setConfirmed(false); }}><option value="">请选择所选原词</option>{chosen.map(c => <option key={text(c.id)} value={text(c.normalized)}>{text(c.normalized)}</option>)}</select></label><label>修订术语 ID（留空新建）<input value={reviseId} disabled={pending || !!id} onChange={e => { setReviseId(e.target.value); setPrevious(null); setConfirmed(false); }}/></label>{reviseId && <button type="button" disabled={pending || !!id} onClick={() => void loadPrevious()}>核对原术语完整修订</button>}{previous && <PlainData value={previous} label="修订前完整术语"/>}<label>术语草稿理由<textarea maxLength={4000} value={note} disabled={pending || !!id} onChange={e => setNote(e.target.value)}/></label><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={!eligible || pending || !!id} onChange={e => setConfirmed(e.target.checked)}/>我确认原词与出处，只创建待审核术语修订。</label><button disabled={!eligible || !confirmed || !note.trim() || pending || !!id}>{previous ? "提交完整术语修订" : "提交术语候选草稿"}</button></form>{error && <p role="alert" className="notice error">{error}</p>}{id && <button onClick={() => void request<Record<string, unknown>>(`term-commands/${id}`).then(setResult).catch(e => setError(String(e)))}>查询本次术语草稿</button>}{result && <TermCommandResult value={result}/>}</section>;
}
