/** 整理审核和应用独立确认。所见原计划/批准摘要不自动更新，恢复展示保留 operationId 并生成新命令 ID。 */
import { useState } from "react";
import type { FormEvent } from "react";
import { request, record, rows, text } from "./api";
import { PlainData, Badge } from "./components";
import { CommandStatus } from "./memory-review";
import type { CommandView } from "./types";
export function MaintenanceActions({ view, csrf, allowReview, allowApply, onRefresh }: {
    view: Record<string, unknown>;
    csrf: string;
    allowReview: boolean;
    allowApply: boolean;
    onRefresh: () => void;
}) {
    const proposal = record(view.proposal), latest = record(view.latest), plan = record(latest.plan), applied = record(view.appliedOperation);
    const approval = rows(proposal.reviews).find(row => row.revision === latest.revision && row.decision === "accept");
    const [decision, setDecision] = useState("accept"), [note, setNote] = useState(""), [draft, setDraft] = useState(JSON.stringify(plan.proposedDraft, null, 2)), [survivor, setSurvivor] = useState(text(plan.survivorId, ""));
    const [confirmed, setConfirmed] = useState(false), [pending, setPending] = useState(false), [id, setId] = useState(""), [result, setResult] = useState<CommandView | null>(null), [error, setError] = useState("");
    const lookup = async () => { try {
        setResult(await request<CommandView>(`commands/${id}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!allowReview || !confirmed || pending || id || !note.trim())
            return;
        let parsed: unknown;
        if (decision === "revise")
            try {
                parsed = JSON.parse(draft);
            }
            catch {
                setError("完整草稿不是有效 JSON，尚未提交。");
                return;
            }
        const requestId = crypto.randomUUID();
        setId(requestId);
        setPending(true);
        setError("");
        location.hash = `maintenance?commandId=${requestId}`;
        try {
            setResult(await request<CommandView>("commands/maintenance-review", { method: "POST", csrf, body: { requestId, id: proposal.id, revision: latest.revision, planHash: latest.planHash, decision, note, ...(decision === "revise" ? { draft: parsed, ...(survivor ? { survivorId: survivor } : {}) } : {}) } }));
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "请求未完成"} 保留命令 ID，先查询结果。`);
        }
        finally {
            setPending(false);
        }
    };
    return <><h3>精确计划预览</h3><p className="mono break">M:{text(proposal.id)}:{text(latest.revision)}<br />planHash {text(latest.planHash)}</p><Badge value={text(view.state)}/>
    <PlainData value={{ sources: plan.sources, proposedDraft: plan.proposedDraft, impact: plan.impact, validationErrors: plan.validationErrors, baseline: plan.baseline }} label="完整来源、拟修改正文、影响和依据"/>
    {allowReview && view.state !== "applied" && <form className="memory-review" onSubmit={e => void submit(e)}><h3>审核此计划</h3><p className="hint">批准只保存审核记录，不应用到 K/X；修改计划后旧批准不继承。</p>
      <label>整理审核决定<select disabled={pending || !!id} value={decision} onChange={e => { setDecision(e.target.value); setConfirmed(false); }}><option value="accept">批准当前计划</option><option value="reject">驳回当前计划</option><option value="revise">完整修订计划草稿</option></select></label>
      {decision === "revise" && <><label>整理完整草稿 JSON<textarea rows={16} value={draft} disabled={pending || !!id} onChange={e => { setDraft(e.target.value); setConfirmed(false); }}/></label><label>保留条目 ID（精确合并可选）<input value={survivor} disabled={pending || !!id} onChange={e => setSurvivor(e.target.value)}/></label><PlainData value={plan.sources} label="原始完整修订对照"/></>}
      <label>整理审核理由<textarea rows={3} maxLength={4000} required value={note} disabled={pending || !!id} onChange={e => setNote(e.target.value)}/></label>
      <label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={pending || !!id} onChange={e => setConfirmed(e.target.checked)}/>我已核对完整计划、来源与影响，确认本次审核。</label>
      <button className="primary" disabled={pending || !!id || !confirmed || !note.trim()}>{pending ? "核验中…" : "提交整理审核"}</button></form>}
    {error && <p role="alert" className="notice error">{error}</p>}{id && <><p className="mono break">命令 ID：{id}</p><button disabled={pending} onClick={() => void lookup()}>查询整理审核</button></>}{result && <><CommandStatus value={result}/><button onClick={onRefresh}>刷新提案核对批准</button></>}
    {allowApply && approval && (view.state === "approved" || view.state === "applied") && <MaintenanceApplyForm csrf={csrf} binding={{ kind: text(plan.kind), id: text(proposal.id), revision: Number(latest.revision), planHash: text(latest.planHash), approvalHash: text(approval.approvalHash), operationId: typeof applied.operationId === "string" ? applied.operationId : undefined }} recovery={view.state === "applied"} onRefresh={onRefresh}/>}
  </>;
}
interface ApplyBinding {
    kind: string;
    id: string;
    revision: number;
    planHash: string;
    approvalHash: string;
    operationId?: string;
}
export function MaintenanceApplyForm({ csrf, binding, recovery, onRefresh }: {
    csrf: string;
    binding: ApplyBinding;
    recovery: boolean;
    onRefresh?: () => void;
}) {
    const [operationId] = useState(() => binding.operationId ?? crypto.randomUUID().replaceAll("-", "")), [confirm, setConfirm] = useState(false), [id, setId] = useState(""), [pending, setPending] = useState(false), [error, setError] = useState(""), [result, setResult] = useState<CommandView | null>(null);
    const lookup = async () => { try {
        setResult(await request<CommandView>(`commands/${id}`));
        setError("");
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "查询失败");
    } };
    const submit = async () => {
        if (!confirm || pending || id)
            return;
        const requestId = crypto.randomUUID();
        setId(requestId);
        setPending(true);
        setError("");
        location.hash = `maintenance?commandId=${requestId}`;
        try {
            setResult(await request<CommandView>("commands/maintenance-apply", { method: "POST", csrf, body: { ...binding, operationId, requestId } }));
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "请求未完成"} 不要更换 operationId 自动重试，先查原命令。`);
        }
        finally {
            setPending(false);
        }
    };
    return <section className="memory-review"><h3>{recovery ? "显式恢复已提交操作的展示" : "独立应用已批准计划"}</h3><p className="hint">{recovery ? "使用相同原生 operationId，只恢复展示；不会再次追加权威修订。" : "此动作会修改单个 K/X 权威账本并保存原生回执。批准本身没有执行此动作。"}</p>
    <PlainData value={{ ...binding, operationId }} label="核对计划、批准与 operationId"/><p className="mono break">operationId：{operationId}</p><label className="task-confirm"><input type="checkbox" checked={confirm} disabled={pending || !!id} onChange={e => setConfirm(e.target.checked)}/>确认独立执行{recovery ? "展示恢复" : "原生应用"}，并保留操作标识。</label>
    <button className="primary" disabled={pending || !!id || !confirm} onClick={() => void submit()}>{pending ? "执行中…" : recovery ? "恢复此操作展示" : "应用此批准计划"}</button>{error && <p role="alert" className="notice error">{error}</p>}{id && <><p className="mono break">命令 ID：{id}</p><button disabled={pending} onClick={() => void lookup()}>查询应用结果</button></>}{result && <><CommandStatus value={result}/>{onRefresh && <button onClick={onRefresh}>刷新提案核对回执</button>}</>}
  </section>;
}
/** 从只读核对的 D 回执生成显式恢复表单；不在命令查询完成后自动 POST。 */
export function MaintenanceRecovery({ result, csrf }: {
    result: CommandView;
    csrf: string;
}) {
    const value = result.maintenance;
    if (result.authority !== "committed" || value?.type !== "maintenance-apply" || !value.operationId || !value.approvalHash)
        return null;
    return <MaintenanceApplyForm key={result.requestId} csrf={csrf} recovery binding={{ kind: value.kind, id: value.id, revision: value.revision, planHash: value.planHash, approvalHash: value.approvalHash, operationId: value.operationId }}/>;
}
