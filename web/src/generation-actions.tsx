/**
 * 工作台维护生成：表单只构造明确意图，真正资格/预算/发送许可由原生服务决定。
 * useRef防止React重新渲染前的双击；requestId在POST前写入URL，断连后只GET查询。
 */
import { useEffect, useRef, useState } from "react";
import { request, record, rows, text, ApiError } from "./api";
import { useQuery } from "./use-query";
import { PlainData, QueryStatus } from "./components";
import { CancelTask } from "./task-controls";
type Value = Record<string, unknown>;
const list = (v: string) => v.split(/\r?\n|,/).map(s => s.trim()).filter(Boolean);
const errorText = (e: unknown) => e instanceof Error ? e.message : "请求结果未知，请查询原任务。";

/** 每次按钮动作拥有一个requestId；没有自动POST重试。切换/刷新都只恢复保存的受理查询。 */
function useGenerationTask(csrf: string) {
    const [id, setId] = useState(() => new URLSearchParams(location.hash.split("?")[1]).get("generationTask") ?? ""), [value, setValue] = useState<Value | null>(null), [error, setError] = useState(""), [pending, setPending] = useState(false);
    const busy = useRef(false), serial = useRef(0), focus = useRef<HTMLDivElement>(null);
    const [rejected, setRejected] = useState(false);
    // serial让较晚返回的旧GET无法覆盖刚开始的新任务，类似Java中检查请求版本号。
    const lookup = async (selected = id) => {
        const generation = ++serial.current;
        try { const result = await request<Value>(`submissions/${encodeURIComponent(selected)}`); if (serial.current === generation) { setValue(result); setError(""); } }
        catch (e) { if (serial.current === generation) setError(errorText(e)); }
    };
    useEffect(() => { if (id) void lookup(id); return () => { serial.current++; }; }, []);
    useEffect(() => { if (!id || error || !["queued", "running"].includes(text(value?.status))) return; const timer = setTimeout(() => void lookup(id), 1500); return () => clearTimeout(timer); }, [id, value, error]);
    const submit = async (input: unknown) => {
        if (busy.current || id) return;
        busy.current = true; setPending(true); setError(""); setValue(null); setRejected(false);
        const requestId = crypto.randomUUID(); setId(requestId); history.replaceState(null, "", `#workflow?generationTask=${requestId}`);
        try { setValue(await request<Value>("jobs", { method: "POST", csrf, body: { requestId, input } })); }
        catch (e) {
            // 只有路由在受理前明确返回的输入错误可以重新填写；网络错误/409/413都不能猜成未提交。
            setRejected(e instanceof ApiError && e.status === 400 && ["web-job-input-invalid", "web-submission-fields-invalid"].includes(e.code));
            setError(errorText(e));
        }
        finally { busy.current = false; setPending(false); focus.current?.focus(); }
    };
    const clear = () => { if (busy.current || ["queued", "running"].includes(text(value?.status))) return; serial.current++; setId(""); setValue(null); setError(""); setRejected(false); history.replaceState(null, "", "#workflow"); };
    return { id, value, error, pending, rejected, submit, lookup, clear, focus };
}

/** 配置/计划来源查询只按需挂载，避免页面一打开同时发起多个昂贵资料查询。 */
export function GenerationWorkspace({ csrf, onCandidate }: { csrf: string; onCandidate: (id: string) => void }) {
    const options = useQuery("generation-options"), data = record(options.data?.data), actions = record(data.actions), provider = record(data.provider), task = useGenerationTask(csrf);
    const [mode, setMode] = useState<"generation" | "human">("generation"), [triggerId, setTriggerId] = useState(""), [kind, setKind] = useState("knowledge"), [source, setSource] = useState<Value | null>(null), [sourceError, setSourceError] = useState(""), [loading, setLoading] = useState(false);
    const [refs, setRefs] = useState(""), [events, setEvents] = useState(""), [query, setQuery] = useState(""), [drafts, setDrafts] = useState("[]"), [confirmed, setConfirmed] = useState(false), [runId, setRunId] = useState(""), [previewId, setPreviewId] = useState("");
    const [previewVersion, setPreviewVersion] = useState(0);
    // 仅明确打开时刷新预览。任务轮询/清空结果不能重挂载昂贵查询，否则取消旧fetch后服务仍在取证，容易超过两并发上限。
    const showPreview = (id: string) => { setPreviewId(id); setRunId(id); setPreviewVersion(v => v + 1); };
    const [budget, setBudget] = useState({ maxEntries: 2, maxEvidenceBytes: 1000000, maxDraftBytes: 1000000, maxInputBytes: 128000000, inputBytes: 1000000, bodyBytes: 2000000, responseBytes: 1000000, outputBytes: 100000, maxTokens: 500, timeoutMs: 30000 });
    const sourceBusy = useRef(false);
    const loadSource = async () => {
        if (sourceBusy.current) return; sourceBusy.current = true; setLoading(true); setSource(null); setSourceError(""); setConfirmed(false); setPreviewId("");
        try { const result = await request<{ data: Value }>(`generation-source?id=${encodeURIComponent(triggerId.trim())}&kind=${kind}`); setSource(result.data); }
        catch (e) { setSourceError(errorText(e)); } finally { sourceBusy.current = false; setLoading(false); }
    };
    const savePlan = async () => {
        if (!source || !confirmed || task.id) return;
        try {
            const selection = { version: 1, projectId: source.projectId, kind, repository: source.repository, sourceTriggerId: source.sourceTriggerId, sourceAcceptedHash: source.sourceAcceptedHash, sourceResultHash: source.sourceResultHash, evidenceReferences: list(refs), eventReferences: list(events), budget: { maxEntries: budget.maxEntries, maxEvidenceBytes: budget.maxEvidenceBytes, maxDraftBytes: budget.maxDraftBytes, maxInputBytes: budget.maxInputBytes } };
            const input = mode === "human" ? { action: "candidate-plan", request: { ...selection, drafts: JSON.parse(drafts) as unknown } } : { action: "generation-plan", request: { version: 1, selection, query, providerHash: provider.providerHash, budget: { maxRequests: 1, maxInputBytes: budget.inputBytes, maxBodyBytes: budget.bodyBytes, maxTotalBodyBytes: budget.bodyBytes, maxResponseBytes: budget.responseBytes, maxOutputTextBytes: budget.outputBytes, maxTokens: budget.maxTokens, timeoutMs: budget.timeoutMs, maxDrafts: budget.maxEntries } } };
            await task.submit(input);
        } catch (e) { setSourceError(errorText(e)); }
    };
    const binding = record(task.value?.binding), native = record(task.value?.native), isRun = typeof binding.runId === "string", savedBundle = binding.kind === "candidate-plan" ? binding.bundleId : binding.kind === "generation-materialize" ? binding.operationId : null;
    const busy = task.pending || ["queued", "running"].includes(text(task.value?.status));
    return <section className="section generation-workspace"><h2>生成与人工草稿任务</h2><p>先保存本地计划，核对内容后再发送一次请求。转换后的材料仍需独立检查与原生人审。</p>
        <QueryStatus {...options} onRetry={options.refresh}/>
        <p className="hint">维护模型：{provider.model ? `${text(provider.type)} / ${text(provider.model)}` : "本机尚未配置"}。网络执行：{actions.generationRun ? "已显式开放" : "未开放"}。</p>
        <form onSubmit={e => { e.preventDefault(); void savePlan(); }}>
            <fieldset disabled={busy || !!task.id || loading}><legend>新建明确计划</legend>
                <div className="toolbar"><label>计划方式<select aria-label="计划方式" value={mode} onChange={e => { setMode(e.target.value as "generation" | "human"); setConfirmed(false); }}><option value="generation">模型生成计划</option><option value="human">人工完整草稿</option></select></label><label>候选账本<select aria-label="候选账本" value={kind} onChange={e => { setKind(e.target.value); setSource(null); setConfirmed(false); }}><option value="knowledge">K · 领域知识</option><option value="experience">X · 工程经验</option></select></label></div>
                <label>已完成的提交触发 ID<input value={triggerId} onChange={e => { setTriggerId(e.target.value); setSource(null); }} placeholder="从提交触发记录复制64位ID"/></label><button type="button" disabled={loading || !triggerId.trim()} onClick={() => void loadSource()}>{loading ? "正在核对来源…" : "读取来源选择"}</button>
                {source && <><p>仓库：{text(source.repository)}；未列出的来源条数：{text(source.omitted)}。只使用下面明确填写的引用。</p><PlainData value={{ sourceReferences: source.sourceReferences, eventReferences: source.eventReferences }} label="可选来源引用与摘要"/>
                    <label>源码或提交引用（每行一项）<textarea aria-label="源码或提交引用（每行一项）" value={refs} rows={3} onChange={e => { setRefs(e.target.value); setConfirmed(false); }} placeholder="F:root/src/file.ts"/></label><label>工程事件引用（X 必填，每行一项）<textarea aria-label="工程事件引用（X 必填，每行一项）" rows={2} value={events} onChange={e => { setEvents(e.target.value); setConfirmed(false); }}/></label></>}
                {mode === "generation" ? <label>生成目的<textarea aria-label="生成目的" rows={3} value={query} onChange={e => { setQuery(e.target.value); setConfirmed(false); }} placeholder="说明要提取哪些事实、条件和反例"/></label> : <><label>完整人工草稿数组（JSON）<textarea aria-label="完整人工草稿数组（JSON）" rows={8} value={drafts} onChange={e => { setDrafts(e.target.value); setConfirmed(false); }} spellCheck={false}/></label><p className="hint">K填写kind/title/statement/evidence/uncertainties；X填写title/problem/conditions/solution/contraindications/repositories/sourceEvents/evidence。禁止自行指定ID、origin或审核决定。</p></>}
                <details><summary>本次硬预算</summary><div className="generation-budget">{Object.entries(budget).map(([key, value]) => <label key={key}>{{ maxEntries: "候选条数", maxEvidenceBytes: "来源字节", maxDraftBytes: "草稿字节", maxInputBytes: "原生读取字节", inputBytes: "发送正文输入字节", bodyBytes: "序列化请求字节", responseBytes: "响应字节", outputBytes: "输出文本字节", maxTokens: "输出 token 上限", timeoutMs: "请求超时（毫秒）" }[key]}<input type="number" min={1} value={value} onChange={e => { setBudget({ ...budget, [key]: Number(e.target.value) }); setConfirmed(false); }}/></label>)}</div></details>
                <label className="task-confirm"><input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>我已选择完整来源和预算，确认只保存计划。</label>
                <button className="primary" disabled={!source || !confirmed || !list(refs).length || (mode === "generation" ? !actions.generationPlan || !query.trim() : !actions.candidatePlan)}>保存计划，不发送请求</button>
            </fieldset>
        </form>{sourceError && <p role="alert">{sourceError}</p>}
        <div className="generation-task-result" ref={task.focus} tabIndex={-1} aria-live="polite">{task.id && <><p className="mono break">任务请求 ID：{task.id}</p><button disabled={task.pending} onClick={() => void task.lookup()}>查询本次生成任务</button>{task.value && <><p>任务：{text(task.value.status)}；原生：{text(native.nativeState, "尚未证明")}；证明：{text(task.value.authority)}。</p>{isRun && <button onClick={() => { showPreview(text(binding.runId)); }}>核对本次生成材料</button>}{savedBundle && native.complete === true && <button onClick={() => onCandidate(text(savedBundle))}>打开待检查候选</button>}{task.value.jobId && <CancelTask id={text(task.value.jobId)} status={text(task.value.status)} requested={task.value.cancelRequested === true} csrf={csrf} onChanged={() => void task.lookup()}/>}<PlainData value={task.value} label="受理绑定与原生结果"/></>}{task.error && <p role="alert">{task.error} {task.rejected ? "服务在受理前拒绝了输入，可以修正后明确保存新计划。" : "保留请求 ID，先查询；不会自动重发。"}</p>}<button disabled={busy || !task.value && !task.rejected} onClick={task.clear}>保留结果，准备下一步</button></>}</div>
        <form className="toolbar" onSubmit={e => { e.preventDefault(); showPreview(runId.trim()); }}><label className="grow">已有生成计划 ID<input value={runId} onChange={e => setRunId(e.target.value)}/></label><button disabled={!runId.trim() || busy}>核对发送材料</button></form>
        {previewId && <GenerationPreview key={previewId + previewVersion} id={previewId} csrf={csrf} actions={actions} blocked={!!task.id} submit={task.submit}/>}
    </section>;
}

function GenerationPreview({ id, actions, blocked, submit }: { id: string; csrf: string; actions: Value; blocked: boolean; submit: (input: unknown) => Promise<void> }) {
    const q = useQuery("generation-preview", { id }), v = record(q.data?.data), [send, setSend] = useState(false), [convert, setConvert] = useState(false), [operationId, setOperationId] = useState("");
    const ready = !!q.data && !q.error && !q.loading, current = v.freshness === "current";
    const materialize = async () => { const operation = operationId.trim() || crypto.randomUUID().replaceAll("-", ""); setOperationId(operation); await submit({ action: "generation-materialize", runId: id, inputHash: v.inputHash, operationId: operation }); };
    return <section className="generation-preview"><h3>核对发送与转换材料</h3><QueryStatus {...q} onRetry={() => { setSend(false); setConvert(false); q.refresh(); }}/>{q.data && <><p className="mono break">{id} · {text(v.inputHash)}</p><p>原生状态：{text(v.status)}；当前性：{text(v.freshness)}；已记录请求：{text(v.requestCount)}。</p><p>输入 {text(v.inputBytes)} 字节；序列化请求 {text(v.bodyBytes)} 字节。费用：未测。</p><PlainData value={{ model: v.model, selection: v.selection, budget: v.budget, receipt: v.receipt }} label="完整范围、模型、预算和用量"/>
        <h4>将发送的完整提示词</h4><pre className="workflow-text">{text(v.prompt)}</pre>
        {v.status === "planned" && <><label className="task-confirm"><input type="checkbox" checked={send} disabled={!ready || !current || blocked || !actions.generationRun} onChange={e => setSend(e.target.checked)}/>我已核对全部发送内容和预算，明确授权一次模型请求。</label><button className="primary" disabled={!ready || !current || blocked || !send || !actions.generationRun} onClick={() => void submit({ action: "generation-run", runId: id, expectedHash: v.inputHash })}>确认发送一次请求</button></>}
        {typeof v.output === "string" && <><h4>已保存模型文本</h4><pre className="workflow-text">{v.output}</pre></>}
        {v.status === "complete" && <><PlainData value={rows(v.materializations)} label="已有本地转换记录"/><label>恢复已有转换操作 ID（新转换可留空）<input value={operationId} onChange={e => { setOperationId(e.target.value); setConvert(false); }}/></label><label className="task-confirm"><input type="checkbox" checked={convert} disabled={!ready || blocked || !actions.materialize || !current && !operationId.trim()} onChange={e => setConvert(e.target.checked)}/>我已核对完整输出，明确本地转换为待检查材料，不接受知识。</label><button disabled={!ready || blocked || !convert || !actions.materialize} onClick={() => void materialize()}>转换为待检查材料</button></>}
        {!current && <p className="notice">来源已变化。保留历史材料；新请求须先重新取证。已保存候选的精确恢复仍由原生记录判断。</p>}{blocked && <p className="hint">请先查询当前任务，再选择“保留结果，准备下一步”。</p>}</>}</section>;
}
