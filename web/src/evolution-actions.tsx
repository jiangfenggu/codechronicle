/** 建议审核和转换分别确认。页面保存所见摘要，未知响应只查状态，不自动重复 POST。 */
import {RelationActions} from "./relation-actions";
import { useEffect, useState } from "react";
import { request, record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { PlainData, Badge, QueryStatus, Evidence } from "./components";
import type { SourceSelection } from "./types";
export function EvolutionCommandLookup() {
    const [id, setId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("evolutionCommand") ?? ""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    const lookup = async (value = id) => { try {
        setResult(await request<Record<string, unknown>>(`evolution-commands/${value}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    useEffect(() => { if (id)
        void lookup(id); const changed = () => { const next = new URLSearchParams(location.hash.split("?")[1]).get("evolutionCommand"); if (next) {
        setId(next);
        void lookup(next);
    } }; window.addEventListener("hashchange", changed); return () => window.removeEventListener("hashchange", changed); }, []);
    return <section className="section evolution-command-lookup"><h2>查询演进命令</h2><form className="toolbar" onSubmit={e => { e.preventDefault(); void lookup(); }}><label>演进命令 ID<input value={id} onChange={e => setId(e.target.value)}/></label><button disabled={!id}>查询保存命令</button></form>{error && <p role="alert" className="notice error">{error}</p>}{result && <EvolutionCommandResult value={result}/>}</section>;
}
function EvolutionCommandResult({ value }: {
    value: Record<string, unknown>;
}) {
    const outcome = record(value.outcome), committed = value.authority === "committed";
    return <div className="command-result"><Badge value={text(value.status)}/><p>{committed ? outcome.type === "evolution-review" ? "已核对原生建议决定；未批准或应用维护提案。" : "已核对原生提案关联；后续仍需独立审核与应用。" : "尚未确认全部动作完成。保留命令 ID，先查询原生状态。"}</p><p>命令日志：{text(value.journalStatus)}；原生观察：{text(outcome.nativeState, "未确认")}</p>{!!outcome.proposalId && <a href={`#maintenance?proposalId=${text(outcome.proposalId)}`}>打开原生整理提案</a>}<PlainData value={value} label="命令记录与原生结果"/></div>;
}
export function EvolutionSuggestionActions({ analysisId, suggestionId, csrf, onSource }: {
    analysisId: string;
    suggestionId: string;
    csrf: string;
    onSource: (source: SourceSelection) => void;
}) {
    const q = useQuery("evolution-suggestion", { analysisId, id: suggestionId }), [caps, setCaps] = useState<Record<string, unknown>>({}), [decision, setDecision] = useState("accept"), [note, setNote] = useState(""), [reviewConfirmed, setReviewConfirmed] = useState(false), [convertConfirmed, setConvertConfirmed] = useState(false), [pending, setPending] = useState(false), [submitted, setSubmitted] = useState(""), [result, setResult] = useState<Record<string, unknown> | null>(null), [error, setError] = useState("");
    useEffect(() => { const controller = new AbortController(); void request<Record<string, unknown>>("capabilities", { signal: controller.signal }).then(setCaps).catch(() => { }); return () => controller.abort(); }, []);
    const view = record(q.data?.data), suggestion = record(view.suggestion), review = record(view.review), preview = record(view.preview), conversion = record(view.conversion);
    const ready = !q.loading && !q.error;
    const refresh = () => { setReviewConfirmed(false); setConvertConfirmed(false); setSubmitted(""); setError(""); q.refresh(); };
    const submit = async (action: "evolution-review" | "evolution-convert") => {
        if (!ready || pending || submitted)
            return;
        const requestId = crypto.randomUUID(), operationId = action === "evolution-convert" && typeof conversion.operationId === "string" ? conversion.operationId : crypto.randomUUID().replace(/-/g, "");
        setSubmitted(requestId);
        setPending(true);
        setError("");
        location.hash = `evolution?analysisId=${analysisId}&suggestionId=${suggestionId}&evolutionCommand=${requestId}`;
        const body = { requestId, analysisId, suggestionId, expectedHash: suggestion.suggestionHash, operationId, ...action === "evolution-review" ? { decision, note } : { reviewHash: review.reviewHash, planHash: preview.planHash } };
        try {
            setResult(await request<Record<string, unknown>>(`commands/${action}`, { method: "POST", csrf, body }));
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "应答未知"} 保留命令 ID，先查询结果。`);
        }
        finally {
            setPending(false);
        }
    };
    const lookup = async () => { try {
        setResult(await request<Record<string, unknown>>(`evolution-commands/${submitted}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    return <section className="evolution-actions"><h3>完整建议与原生来源</h3><QueryStatus {...q} onRetry={refresh}/>{q.data && <><Badge value={text(view.status)}/><p>{text(suggestion.reason)}</p><p className="notice">{text(suggestion.counterEvidence)}</p><p className="mono break">建议摘要 {text(suggestion.suggestionHash)}</p>
 {rows(view.sources).map(source => <article key={text(source.reference)} className="section"><strong>{text(source.title)}</strong><p className="mono break">{text(source.reference)}</p><p className="prose">{text(record(source.record).statement ?? record(source.record).solution, "")}</p><Evidence value={record(source.record).evidence} onSource={onSource}/><PlainData value={source} label="完整修订、规则、反例与来源"/></article>)}
 {!!view.review && <><h3>已保存的建议决定</h3><Badge value={review.decision === "accept" ? "accepted" : "rejected"}/><p className="prose">{text(review.note)}</p><PlainData value={review} label="独立建议审核记录"/></>}
 {caps.evolutionReview === true && !view.review && <form className="memory-review" onSubmit={e => { e.preventDefault(); void submit("evolution-review"); }}><h3>审核这条建议</h3><p>这里只保存建议决定，不批准或应用原生维护提案。</p>{!view.reviewable && <p className="notice">资料过期或来源被裁剪，请生成可核对完整来源的新分析。</p>}<label>建议审核决定<select value={decision} disabled={pending || !!submitted} onChange={e => { setDecision(e.target.value); setReviewConfirmed(false); }}><option value="accept">接受建议</option><option value="reject">驳回建议</option></select></label><label>建议审核理由<textarea maxLength={4000} rows={3} value={note} disabled={pending || !!submitted} onChange={e => setNote(e.target.value)}/></label><label className="task-confirm"><input type="checkbox" checked={reviewConfirmed} disabled={!ready || !view.reviewable || pending || !!submitted} onChange={e => setReviewConfirmed(e.target.checked)}/>我已核对完整来源、条件、反例和本次建议。</label><button className="primary" disabled={!ready || !view.reviewable || !reviewConfirmed || !note.trim() || pending || !!submitted}>提交建议审核</button></form>}
 {!!view.preview && <><h3>拟生成的原生维护计划</h3><p className="mono break">计划摘要 {text(preview.planHash)}</p><PlainData value={preview.plan} label="完整计划、影响与原生阻断"/></>}
 {!!view.conversion && <><p>已有转换：{text(conversion.status)}</p><p className="mono break">原生操作 {text(conversion.operationId)}</p>{!!conversion.proposalId && <a href={`#maintenance?proposalId=${text(conversion.proposalId)}`}>查看原生整理提案</a>}</>}
 {caps.evolutionConvert === true && review.decision === "accept" && view.conversionSupported === true && !!view.preview && conversion.status !== "converted" && conversion.status !== "outcome-unknown" && <form className="memory-review" onSubmit={e => { e.preventDefault(); void submit("evolution-convert"); }}><h3>{view.conversion ? "显式恢复转换" : "生成待审核提案"}</h3><p>只生成提案或补齐关联回执；不会把建议接受当成维护批准。</p><label className="task-confirm"><input type="checkbox" checked={convertConfirmed} disabled={!ready || pending || !!submitted} onChange={e => setConvertConfirmed(e.target.checked)}/>我已核对完整原生计划，确认本次转换。</label><button className="primary" disabled={!ready || !convertConfirmed || pending || !!submitted}>{view.conversion ? "恢复本次转换" : "生成待审核提案"}</button></form>}
 {view.conversionSupported === false && <RelationActions key={analysisId+suggestionId} view={view} analysisId={analysisId} suggestionId={suggestionId} csrf={csrf} enabled={caps.relationGovernance===true}/> }
 </>}{error && <p role="alert" className="notice error">{error}</p>}{submitted && <><p className="mono break">演进命令 ID：{submitted}</p><button disabled={pending} onClick={() => void lookup()}>查询本次演进命令</button></>}{result && <EvolutionCommandResult value={result}/>}<button disabled={pending} onClick={refresh}>刷新完整建议与转换状态</button></section>;
}
