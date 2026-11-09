/** 明确关系意图四步流程。改变方向就清除旧预览/确认，GET 只读，写操作只在确认后的事件函数执行。 */
import { useEffect, useState } from "react";
import { request, query, record, rows, text } from "./api";
import { Badge, PlainData } from "./components";
const uuid = () => crypto.randomUUID(), operationId = () => uuid().replace(/-/g, "");
function Result({ value }: {
    value: Record<string, unknown>;
}) { const out = record(value.outcome); return <div className="command-result"><Badge value={text(value.status)}/><p>{value.authority === "committed" ? "已核对原生关系记录；未批准或应用维护提案。" : "关系操作结果尚未完整确认，请先查询。"}</p><p>日志 {text(value.journalStatus)}；原生 {text(out.nativeState)}</p>{!!out.proposalId && <a href={`#maintenance?proposalId=${text(out.proposalId)}`}>打开关系维护提案</a>}<PlainData value={value} label="关系命令与原生结果"/></div>; }
export function RelationCommandLookup() {
    const [id, setId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("relationCommand") ?? ""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const lookup = async (value = id) => { try {
        setResult(await request<Record<string, unknown>>(`relation-commands/${value}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    useEffect(() => { if (id)
        void lookup(id); const changed = () => { const next = new URLSearchParams(location.hash.split("?")[1]).get("relationCommand"); if (next) {
        setId(next);
        void lookup(next);
    } }; window.addEventListener("hashchange", changed); return () => window.removeEventListener("hashchange", changed); }, []);
    return <section className="section relation-command-lookup"><h2>查询关系命令</h2><form className="toolbar" onSubmit={e => { e.preventDefault(); void lookup(); }}><label>关系命令 ID<input value={id} onChange={e => setId(e.target.value)}/></label><button disabled={!id}>查询关系记录</button></form>{error && <p role="alert">{error}</p>}{result && <Result value={result}/>}</section>;
}
export function RelationActions({ view, csrf, enabled, analysisId, suggestionId }: {
    view: Record<string, unknown>;
    csrf: string;
    enabled: boolean;
    analysisId: string;
    suggestionId: string;
}) {
    const [owner, setOwner] = useState(""), [target, setTarget] = useState(""), [action, setAction] = useState(""), [relation, setRelation] = useState(""), [preview, setPreview] = useState<Record<string, unknown> | null>(null), [intentId, setIntentId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("relationIntent") ?? ""), [saved, setSaved] = useState<Record<string, unknown> | null>(null), [confirmed, setConfirmed] = useState(false), [decision, setDecision] = useState("accept"), [note, setNote] = useState(""), [pending, setPending] = useState(false), [submitted, setSubmitted] = useState(""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const sources = rows(view.sources), suggestion = record(view.suggestion), intent = record(saved?.intent), review = record(saved?.review), conversion = record(saved?.conversion);
    const clear = () => { setPreview(null); setConfirmed(false); setError(""); };
    const selection = { analysisId, suggestionId, expectedHash: text(suggestion.suggestionHash), ownerRef: owner, targetRef: target, action, relation };
    const previewIt = async () => { setPending(true); clear(); try {
        const data = await query("relation-preview", selection, new AbortController().signal);
        setPreview(record(data.data.preview));
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "关系预览失败");
    }
    finally {
        setPending(false);
    } };
    const load = async (id = intentId) => { if (!id)
        return; setPending(true); setConfirmed(false); setSubmitted(""); setSaved(null); try {
        const q = await query("relation-intent", { intentId: id }, new AbortController().signal);
        const selection = record(record(q.data.intent).preview).selection;
        const bound = record(selection);
        if (bound.analysisId !== analysisId || bound.suggestionId !== suggestionId)
            throw new Error("保存意图不属于当前建议，请打开其原分析。");
        setSaved(q.data);
        setIntentId(id);
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "关系意图读取失败");
    }
    finally {
        setPending(false);
    } };
    useEffect(() => { if (intentId)
        void load(intentId); }, []);
    const post = async (kind: "relation-save" | "relation-review" | "relation-convert") => {
        if (!enabled || pending || submitted || !confirmed)
            return;
        const requestId = uuid(), op = kind === "relation-convert" ? text(conversion.operationId, operationId()) : operationId();
        const body = kind === "relation-save" ? { requestId, selection, expectedPreviewHash: preview?.previewHash } : kind === "relation-review" ? { requestId, intentId, expectedHash: intent.intentHash, decision, note, operationId: op } : { requestId, intentId, expectedHash: intent.intentHash, reviewHash: review.reviewHash, operationId: op };
        setPending(true);
        setSubmitted(requestId);
        setError("");
        const chosen = kind === "relation-save" ? text(preview?.previewHash).slice(0, 32) : intentId;
        setIntentId(chosen);
        location.hash = `evolution?analysisId=${analysisId}&suggestionId=${suggestionId}&relationIntent=${chosen}&relationCommand=${requestId}`;
        try {
            setResult(await request<Record<string, unknown>>(`commands/${kind}`, { method: "POST", csrf, body }));
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "应答未知"} 保留关系命令 ID，先查询。`);
        }
        finally {
            setPending(false);
        }
    };
    const lookup = async () => { try {
        setResult(await request<Record<string, unknown>>(`relation-commands/${submitted}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    const relationDisabled = !enabled || pending || !!submitted;
    return <section className="relation-actions"><h3>明确关系意图</h3><p>异常提示没有指定修复方向。请明确持有者、目标、动作和字段；原生阻断保持。</p>
 {!intentId && <form className="memory-review" onSubmit={e => { e.preventDefault(); void previewIt(); }}><label>关系持有者<select aria-label="关系持有者" value={owner} disabled={pending} onChange={e => { setOwner(e.target.value); clear(); }}><option value="">请选择完整 K 修订</option>{sources.map(s => <option key={text(s.reference)} value={text(s.reference)}>{text(s.title)} · {text(s.reference)}</option>)}</select></label><label>关系目标<select aria-label="关系目标" value={target} disabled={pending} onChange={e => { setTarget(e.target.value); clear(); }}><option value="">请选择完整 K 修订</option>{sources.map(s => <option key={text(s.reference)} value={text(s.reference)}>{text(s.title)} · {text(s.reference)}</option>)}</select></label><label>明确关系动作<select aria-label="明确关系动作" value={action} disabled={pending} onChange={e => { setAction(e.target.value); setRelation(""); clear(); }}><option value="">请选择动作</option><option value="remove-relation">撤销一条关系</option><option value="supersede">新增替代关系</option><option value="conflict">新增冲突关系</option></select></label><label>明确关系字段<select aria-label="明确关系字段" value={relation} disabled={pending} onChange={e => { setRelation(e.target.value); clear(); }}><option value="">请选择字段</option>{action !== "conflict" && <option value="supersedes">supersedes · 替代</option>}{action !== "supersede" && <option value="conflicts">conflicts · 冲突</option>}</select></label><button disabled={pending || !owner || !target || !action || !relation || owner === target || view.status !== "current"}>预览明确关系计划</button></form>}
 {preview && !intentId && <><PlainData value={preview} label="关系完整来源、方向、草稿和影响"/><p className="mono break">预览摘要 {text(preview.previewHash)}</p><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={relationDisabled} onChange={e => setConfirmed(e.target.checked)}/>我确认具体关系方向和完整预览，仅保存意图。</label><button disabled={relationDisabled || !confirmed} onClick={() => void post("relation-save")}>保存这份关系意图</button></>}
 {intentId && <><p className="mono break">意图 ID {intentId}</p><button disabled={pending} onClick={() => void load()}>读取保存的关系意图</button></>}
 {saved && <><Badge value={text(saved.status)}/><PlainData value={intent} label="封存关系意图与原生计划"/>{!!saved.review ? <><h4>已保存意图决定</h4><Badge value={review.decision === "accept" ? "accepted" : "rejected"}/><p>{text(review.note)}</p></> : <form className="memory-review" onSubmit={e => { e.preventDefault(); void post("relation-review"); }}><h4>独立确认关系意图</h4><label>意图审核决定<select aria-label="意图审核决定" disabled={relationDisabled} value={decision} onChange={e => { setDecision(e.target.value); setConfirmed(false); }}><option value="accept">接受明确意图</option><option value="reject">驳回明确意图</option></select></label><label>关系意图审核理由<textarea disabled={relationDisabled} maxLength={4000} value={note} onChange={e => setNote(e.target.value)}/></label><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={relationDisabled || saved.status !== "current"} onChange={e => setConfirmed(e.target.checked)}/>我已核对封存意图、完整来源与原生阻断。</label><button disabled={relationDisabled || saved.status !== "current" || !confirmed || !note.trim()}>提交关系意图审核</button></form>}
 {!!saved.conversion && <><p>关系转换 {text(conversion.status)}</p><p className="mono break">操作 {text(conversion.operationId)}</p><a href={`#maintenance?proposalId=${text(conversion.proposalId)}`}>查看关系维护提案</a></>}
 {review.decision === "accept" && conversion.status !== "converted" && conversion.status !== "outcome-unknown" && <form className="memory-review" onSubmit={e => { e.preventDefault(); void post("relation-convert"); }}><label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={relationDisabled} onChange={e => setConfirmed(e.target.checked)}/>只生成未审核手工提案或恢复关联，不应用关系。</label><button disabled={relationDisabled || !confirmed || !saved.conversion && saved.status !== "current"}>{saved.conversion ? "恢复关系转换" : "生成关系维护提案"}</button></form>}</>}
 {error && <p role="alert" className="notice error">{error}</p>}{submitted && <><p className="mono break">关系命令 {submitted}</p><button disabled={pending} onClick={() => void lookup()}>查询本次关系命令</button></>}{result && <Result value={result}/>}</section>;
}
