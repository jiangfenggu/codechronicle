/**
 * 显式 Web 任务：展示副作用 → 生成稳定 requestId → 只提交一次 → 按收据查询结果。
 * Java 对照：requestId 是业务幂等键，网络超时不等于事务失败，刷新不能换新 ID 自动重放。
 */
import { useEffect, useState } from "react";
import type { FormEvent } from "react";
import { request, ApiError } from "./api";
import { Badge } from "./components";
import { Records,JobDetail } from "./pages";
import type { Session, SourceSelection } from "./types";
interface Capabilities {
    version: 1;
    allowTasks: boolean;
    actions: string[];
    allowReview: boolean;
    allowApply: boolean;
    maxBodyBytes: number;
}
interface Submission {
    version: 1;
    requestId: string;
    requestHash: string;
    jobId: string;
    action: string;
    status: string;
    cancelRequested: boolean;
}
const forms: Record<string, {
    title: string;
    fields: string[];
    effects: string;
}> = {
    index: { title: "更新索引", fields: [], effects: "读取源码和 Git，写入索引、图与工程记录；已配置的语言解析助手可能运行。" },
    ask: { title: "项目问答", fields: ["question", "scenario"], effects: "先更新索引，再按已配置模型与检索服务读取和发送允许的材料，保存问答记录。" },
    explain: { title: "解释项目", fields: ["scenario"], effects: "更新索引，调用已配置模型，保存项目解释。" },
    audit: { title: "只读代码审查", fields: ["scope", "topic", "base", "scenario"], effects: "更新索引，读取指定范围并调用已配置模型，写审查报告，不修改源码。" },
    develop: { title: "生成独立提案", fields: ["requirement", "scenario"], effects: "更新索引，调用模型，创建独立验证副本，并可能执行预先配置的构建/测试命令；不会自动合入源码。" },
    sync: { title: "同步白名单仓库", fields: [], effects: "按既有同步配置访问远端并快进允许的源码仓库，更新知识；会修改源码工作目录。" },
    "knowledge-extract": { title: "提取知识候选", fields: ["topic", "scenario"], effects: "更新索引、调用模型并追加知识候选；不自动人工接受。" },
    "experience-extract": { title: "提取经验候选", fields: ["scope", "topic", "scenario"], effects: "更新索引、读取工程事件并调用模型，追加待审核经验。" },
    "knowledge-list": { title: "生成知识列表任务", fields: ["id"], effects: "沿用原生任务入口先更新索引。仅查看已有记忆请使用“知识与经验”页面。" },
    "experience-list": { title: "生成经验列表任务", fields: ["id"], effects: "沿用原生任务入口先更新索引。仅查看已有经验请使用“知识与经验”页面。" },
    "maintenance-plan": { title: "分析整理提案", fields: ["kind", "scope"], effects: "读取已有当前索引及账本，写入整理提案；不批准、不应用。" },
    "maintenance-list": { title: "生成提案列表任务", fields: ["id"], effects: "原生列表会持项目锁并核对当前性；只查看可使用“整理提案”页面。" },
    "scenario-inspect": { title: "检查任务场景", fields: ["question", "taskKind", "scope", "scenario"], effects: "更新索引、核对 K/X 场景资格并写诊断报告；不调用生成模型。" },
};
const labels: Record<string, string> = { question: "问题", requirement: "需求", scope: "仓库 / 范围", topic: "主题", base: "比较基准", id: "指定记录 ID（可选）", kind: "目标账本", taskKind: "模拟任务种类", scenario: "场景声明 JSON（可选）" };
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const savedId = () => { const id = new URLSearchParams(location.hash.split("?")[1] ?? "").get("requestId") ?? ""; return uuid.test(id) ? id : ""; };
export function TaskPage({ session, onSource }: {
    session: Session;
    onSource: (source: SourceSelection) => void;
}) {
    const [cap, setCap] = useState<Capabilities | null>(null), [error, setError] = useState(""), [action, setAction] = useState(""), [values, setValues] = useState<Record<string, string>>({ kind: "knowledge", taskKind: "ask" });
    const [requestId, setRequestId] = useState(savedId), [lookupId, setLookupId] = useState(savedId), [submission, setSubmission] = useState<Submission | null>(null), [pending, setPending] = useState(false), [confirmed, setConfirmed] = useState(false), [revision, setRevision] = useState(0);
    const [showTask,setShowTask]=useState(false);
    useEffect(() => { const controller = new AbortController(); void request<Capabilities>("capabilities", { signal: controller.signal }).then(value => { setCap(value); setAction(value.actions.find(name => forms[name]) ?? ""); }).catch(e => { if (!controller.signal.aborted)
        setError(e.message); }); return () => controller.abort(); }, []);
    /** 手动查询和后台轮询都只读；未知结果保留原 ID，不触发任何 POST。 */
    const inspect = async (id: string) => { if (!uuid.test(id)) {
        setError("请输入完整受理请求 ID。");
        return;
    } setError(""); try {
        const result = await request<Submission>(`submissions/${id}`);
        setSubmission(result);
        setRequestId(id);
        setLookupId(id);
    }
    catch (e) {
        setError(e instanceof ApiError && e.status === 404 ? "尚未找到该受理记录。请保留此 ID 核对服务状态，不要直接重复提交。" : e instanceof Error ? e.message : "查询失败");
    } };
    useEffect(() => {
        if (!requestId || pending)
            return;
        const controller = new AbortController();
        let timer: number | undefined;
        const poll = async () => {
            try {
                const value = await request<Submission>(`submissions/${requestId}`, { signal: controller.signal });
                if (controller.signal.aborted)
                    return;
                setSubmission(value);
                if (["queued", "running"].includes(value.status))
                    timer = window.setTimeout(() => void poll(), document.hidden ? 30000 : 1000);
            }
            catch (e) {
                if (!controller.signal.aborted) {
                    setError(e instanceof Error ? e.message : "受理结果查询失败");
                    timer = window.setTimeout(() => void poll(), 30000);
                }
            }
        };
        void poll();
        return () => { controller.abort(); if (timer)
            window.clearTimeout(timer); };
    }, [requestId, pending]);
    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!cap?.allowTasks || pending || requestId || !confirmed)
            return;
        setError("");
        const input: Record<string, unknown> = { action };
        for (const field of forms[action]?.fields ?? [])
            if (values[field]?.trim())
                input[field] = values[field];
        if (typeof input.scenario === "string")
            try {
                input.scenario = JSON.parse(input.scenario);
            }
            catch {
                setError("场景声明不是有效 JSON，尚未发送请求。");
                return;
            }
        const id = crypto.randomUUID();
        setRequestId(id);
        setLookupId(id);
        setPending(true);
        location.hash = `jobs?requestId=${id}`;
        try {
            const value = await request<Submission>("jobs", { method: "POST", csrf: session.csrfToken, body: { requestId: id, input } });
            setSubmission(value);
            setRevision(n => n + 1);
        }
        catch (e) {
            setError(`${e instanceof Error ? e.message : "请求未完成"} 请按下方请求 ID 查询受理状态；不会自动重发。`);
        }
        finally {
            setPending(false);
        }
    };
    const fresh = () => { if (pending)
        return; setRequestId(""); setLookupId(""); setSubmission(null); setShowTask(false);setConfirmed(false); setError(""); location.hash = "jobs"; };
    return <><section className="section task-submit"><div className="section-heading"><h2>提交固定项目任务</h2><Badge value={cap?.allowTasks ? "任务已开放" : "只读模式"}/></div><div className="task-body">
    {!cap?.allowTasks ? <p className="hint">当前服务未开放页面写任务。由本机配置显式开启 allowTasks 后，才可使用服务器动作白名单中的任务。</p> : <form onSubmit={e => void submit(e)}><label>任务动作<select value={action} disabled={pending || !!requestId} onChange={e => { setAction(e.target.value); setConfirmed(false); setValues({ kind: "knowledge", taskKind: "ask" }); }}>{cap.actions.filter(name => forms[name]).map(name => <option key={name} value={name}>{forms[name]!.title}</option>)}</select></label>
      <p className="task-effects">{forms[action]?.effects}</p><div className="task-fields">{(forms[action]?.fields ?? []).map(field => <label key={field}>{labels[field]}{field === "kind" ? <select value={values[field] ?? "knowledge"} disabled={pending || !!requestId} onChange={e => setValues({ ...values, [field]: e.target.value })}><option value="knowledge">K · 知识</option><option value="experience">X · 经验</option></select> : field === "taskKind" ? <select value={values[field] ?? "ask"} disabled={pending || !!requestId} onChange={e => setValues({ ...values, [field]: e.target.value })}>{["ask", "explain", "audit", "develop", "knowledge-extract", "experience-extract"].map(value => <option key={value}>{value}</option>)}</select> : ["question", "requirement", "scenario"].includes(field) ? <textarea rows={field === "scenario" ? 3 : 4} maxLength={30000} disabled={pending || !!requestId} value={values[field] ?? ""} onChange={e => setValues({ ...values, [field]: e.target.value })}/> : <input maxLength={30000} disabled={pending || !!requestId} value={values[field] ?? ""} onChange={e => setValues({ ...values, [field]: e.target.value })}/>}</label>)}</div>
      <label className="task-confirm"><input type="checkbox" checked={confirmed} disabled={pending || !!requestId} onChange={e => setConfirmed(e.target.checked)}/>我已核对上方动作、范围和副作用，明确提交此任务。</label><div className="status-row"><button className="primary" disabled={pending || !!requestId || !confirmed || !action}>{pending ? "正在受理…" : "提交一次任务"}</button>{requestId && <button type="button" disabled={pending} onClick={fresh}>开始另一项任务</button>}</div></form>}
    {error && <p role="alert" className="notice error">{error}</p>}
    <div className="submission-lookup"><label>受理请求 ID<input className="mono" value={lookupId} onChange={e => setLookupId(e.target.value)} placeholder="可在刷新后按原 requestId 核对"/></label><button disabled={pending} onClick={() => void inspect(lookupId)}>查询受理结果</button></div>
    {submission && <div className="submission-result"><Badge value={submission.status}/><span>任务：<code>{submission.jobId}</code></span><span>请求：<code>{submission.requestId}</code></span>{submission.status === "outcome-unknown" && <p>受理记录存在，但任务执行结果无法确认。请核对原生材料；不会自动补造或重放任务。</p>}{submission.cancelRequested && <p>已记录取消意图，原有外部副作用不会被撤销。</p>}</div>}
    {submission&&submission.status!=="outcome-unknown"&&<button onClick={()=>setShowTask(value=>!value)}>{showTask?"收起受理任务":"查看受理任务"}</button>}
    {showTask&&submission&&<aside className="detail-panel"><h3>当前受理任务</h3><JobDetail key={submission.jobId} id={submission.jobId} onSource={onSource} taskControl={cap?.allowTasks?{csrf:session.csrfToken}:undefined}/></aside>}
    </div></section><Records key={revision} kind="jobs" onSource={onSource} taskControl={cap?.allowTasks ? { csrf: session.csrfToken } : undefined}/></>;
}
