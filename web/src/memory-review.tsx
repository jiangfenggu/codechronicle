/**
 * 人审表单只提交操作者确认的修订/hash/理由，不在浏览器判断来源或授予场景资格。
 * 命令 ID 在 POST 前保留；断连后只读查询，不换 ID 自动重试。原文与草稿始终按文本显示。
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { request, record, text } from "./api";
import { Badge, PlainData } from "./components";
import type { CommandView } from "./types";
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const draftFields: Record<string, string[]> = { knowledge: ["kind", "title", "statement", "evidence", "uncertainties", "applicability", "supersedes", "conflicts", "lifecycle", "scenarioRule"], experience: ["title", "problem", "conditions", "solution", "contraindications", "repositories", "sourceEvents", "evidence", "lifecycle", "scenarioRule"] };
export function CommandStatus({ value }: {
    value: CommandView;
}) {
    return <div className="command-result"><Badge value={value.status === "accepted" ? "已受理" : value.status === "completed" ? "命令已完成" : value.status}/><p>原生提交：{value.authority === "committed" ? value.maintenance?"已核对原生整理记录或回执":"已核对完整新修订" : value.authority === "not-committed" ? "本次命令未提交" : "尚无法确认"}</p>
  {value.maintenance&&<><p>整理 {value.maintenance.kind} · 提案 r{value.maintenance.revision} · {value.maintenance.type==="maintenance-review"?"审核／修订记录":"账本内应用回执"}</p>
    {value.maintenance.type==="maintenance-apply"&&<p>展示：{value.maintenance.projection==="complete"?"当次发布完成":value.maintenance.projection==="pending"?"待恢复":"尚未核验"}。恢复展示需要另发明确请求，保持同一 operationId。</p>}</>}
  {value.journalStatus&&<p>命令日志状态：{value.journalStatus}；只读查询不会修复日志或重新应用。</p>}
  {value.output && <p>输出修订 r{value.output.revision} · 展示{value.output.projection === "complete" ? "已完成" : "待恢复"}</p>}
  {value.status === "rejected" && <p>所见修订、来源或规则未通过原生校验，或项目正被其他写入占用。请刷新记录并核对；旧命令不会再次执行。</p>}
  {value.status === "outcome-unknown" && <p>保留原命令 ID，核对账本和原始记录。不要把未知状态当作失败并重复审核。</p>}
  {value.output?.projection === "pending" && <p>账本已提交，展示文件待恢复。不要再次审核来修复展示。</p>}
  <code className="break">{value.requestId}</code><PlainData value={value} label="命令绑定与结果"/></div>;
}
/** 刷新后可从 URL fragment 找回命令；该 ID 不是凭证，查询仍需本机会话。 */
export function CommandLookup({children}:{children?:(value:CommandView)=>import("react").ReactNode}={}) {
    const initial = new URLSearchParams(location.hash.split("?")[1] ?? "").get("commandId") ?? "";
    const [id, setId] = useState(uuid.test(initial) ? initial : ""), [result, setResult] = useState<CommandView | null>(null), [error, setError] = useState(""), [loading, setLoading] = useState(false);
    const lookup = async (value: string) => { if (!uuid.test(value)) {
        setError("请输入完整命令 ID。");
        return;
    } setLoading(true); setError(""); try {
        setResult(await request<CommandView>(`commands/${value}`));
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "命令查询失败");
    }
    finally {
        setLoading(false);
    } };
    useEffect(() => { if (uuid.test(initial))
        void lookup(initial); }, []);
    return <section className="section command-lookup"><div className="section-heading"><h2>审核命令查询</h2><span>只读 · 不重复执行</span></div><div className="task-body"><div className="submission-lookup"><label>审核命令 ID<input value={id} onChange={e => setId(e.target.value)} className="mono"/></label><button disabled={loading} onClick={() => void lookup(id)}>查询审核结果</button></div>{error && <p className="notice error" role="alert">{error}</p>}{result && <><CommandStatus value={result}/>{children?.(result)}</>}</div></section>;
}
export function MemoryReview({ row, kind, csrf, onRefresh }: {
    row: Record<string, unknown>;
    kind: string;
    csrf: string;
    onRefresh: () => void;
}) {
    const item = record(row.record), [decision, setDecision] = useState("accept"), [note, setNote] = useState(""), [draft, setDraft] = useState(() => JSON.stringify(Object.fromEntries((draftFields[kind] ?? []).filter(key => Object.hasOwn(item, key)).map(key => [key, item[key]])), null, 2));
    const [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState(false), [id, setId] = useState(""), [result, setResult] = useState<CommandView | null>(null), [error, setError] = useState("");
    const lookup = async () => { setError(""); try {
        setResult(await request<CommandView>(`commands/${id}`));
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "命令查询失败");
    } };
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (id || pending || !confirmed || !note.trim())
            return;
        setError("");
        let parsed: unknown;
        if (decision === "revise")
            try {
                parsed = JSON.parse(draft);
            }
            catch {
                setError("草稿必须是完整 JSON 对象，尚未提交。");
                return;
            }
        const requestId = crypto.randomUUID();
        setId(requestId);
        setPending(true);
        location.hash = `memories?commandId=${requestId}`;
        try {
            setResult(await request<CommandView>("commands/memory-review", { method: "POST", csrf, body: { requestId, kind, id: item.id, revision: item.revision, recordHash: row.recordHash, decision, note, ...(decision === "revise" ? { draft: parsed } : {}) } }));
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "审核请求未完成"} 请按原命令 ID 查询，不会自动重发。`);
        }
        finally {
            setPending(false);
        }
    };
    return <section className="memory-review"><h3>精确审核此修订</h3><p className="hint">仅本机操作者。接受或驳回会追加人工修订；修改正文后追加待审核候选，不自动接受。</p>
    <p className="mono break">{kind === "knowledge" ? "K" : "X"}:{text(item.id)}:{text(item.revision)}<br />SHA256 {text(row.recordHash)}</p>
    {row.latest !== true ? <p className="notice">历史修订不能直接审核，请刷新并选择最新修订。</p> : <form onSubmit={event => void submit(event)}>
      <label>审核决定<select value={decision} disabled={pending || !!id} onChange={e => { setDecision(e.target.value); setConfirmed(false); }}><option value="accept">接受当前修订</option><option value="reject">驳回当前修订</option><option value="revise">修改完整正文（恢复待审核）</option></select></label>
      <PlainData value={item} label="核对所见完整修订、规则与原生锚点"/>
      {decision === "revise" && <><label>完整修订草稿 JSON<textarea rows={16} maxLength={100000} disabled={pending || !!id} value={draft} onChange={e => { setDraft(e.target.value); setConfirmed(false); }}/></label><details><summary>原文与拟修改草稿对照</summary><h4>所见原修订</h4><pre>{JSON.stringify(item, null, 2)}</pre><h4>拟修改草稿</h4><pre>{draft}</pre></details></>}
      <label>审核理由<textarea rows={3} required maxLength={4000} value={note} disabled={pending || !!id} onChange={e => setNote(e.target.value)}/></label>
      <label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={pending || !!id} onChange={e => setConfirmed(e.target.checked)}/>我已核对完整修订、来源、规则和理由，确认本次人工决定。</label>
      <button className="primary" disabled={pending || !!id || !confirmed || !note.trim()}>{pending ? "正在核验并记录…" : "提交本次审核"}</button>
    </form>}
    {error && <p className="notice error" role="alert">{error}</p>}{id && <><p className="mono break">命令 ID：{id}</p><button disabled={pending} onClick={() => void lookup()}>查询本次审核</button></>}{result && <CommandStatus value={result}/>}
    {result && <button onClick={onRefresh}>刷新记忆并核对新修订</button>}
  </section>;
}
