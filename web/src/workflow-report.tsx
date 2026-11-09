/** 报告只读请求与客户端下载。Blob仅保存所见已核对文本，不把Markdown当HTML渲染。 */
import { useState } from "react";
import { record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { PlainData, QueryStatus } from "./components";
interface Selection { triggerIds: string; runIds: string; bundleIds: string; operationIds: string; commandIds: string; jobIds: string; includeBodies: string }
export function WorkflowReportPanel({ seed }: { seed: { runIds: string; bundleIds: string; operationIds: string } | null }) {
    const [draft, setDraft] = useState<Selection>({ triggerIds: "", runIds: seed?.runIds ?? "", bundleIds: seed?.bundleIds ?? "", operationIds: seed?.operationIds ?? "", commandIds: "", jobIds: "", includeBodies: "false" }), [selection, setSelection] = useState<Selection | null>(null);
    return <><form className="workflow-report-form" onSubmit={e => { e.preventDefault(); setSelection({ ...draft }); }}>
        {[["triggerIds", "提交触发 ID"], ["runIds", "模型运行 ID"], ["bundleIds", "候选材料 ID"], ["operationIds", "导入操作 ID"], ["commandIds", "候选 Web 命令 ID"], ["jobIds", "服务生成任务 ID"]].map(([key, label]) => <label key={key}>{label}<input value={draft[key as keyof Selection]} onChange={e => setDraft({ ...draft, [key!]: e.target.value.trim() })} placeholder="多个ID用英文逗号分隔"/></label>)}
        <label className="workflow-body-check"><input type="checkbox" checked={draft.includeBodies === "true"} onChange={e => { setDraft({ ...draft, includeBodies: String(e.target.checked) }); setSelection(null); }}/>报告包含完整候选、源码与模型文本</label>
        <button className="primary" disabled={!draft.triggerIds && !draft.runIds && !draft.bundleIds && !draft.operationIds && !draft.commandIds && !draft.jobIds}>核对并生成只读报告</button>
    </form>{selection && <ReportResult key={JSON.stringify(selection)} selection={selection}/>}</>;
}
function ReportResult({ selection }: { selection: Selection }) {
    const q = useQuery("memory-closure-report", { ...selection, format: "markdown" }), [download, setDownload] = useState("");
    const data = q.data?.data, report = record(data?.report);
    const save = (format: "json" | "markdown") => {
        if (!data || q.error || q.loading) return;
        const content = format === "json" ? JSON.stringify(report, null, 2) + "\n" : text(data.markdown, "");
        const blob = new Blob([content], { type: format === "json" ? "application/json;charset=utf-8" : "text/markdown;charset=utf-8" }), url = URL.createObjectURL(blob), link = document.createElement("a");
        link.href = url; link.download = `memory-closure-${text(data.reportHash).slice(0, 16)}.${format === "json" ? "json" : "md"}`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); setDownload("已下载所见报告；文件不会自动导入或执行。");
    };
    return <><QueryStatus {...q} onRetry={q.refresh}/>{data && <><div className="status-row"><strong>选定材料链已核对</strong><button disabled={q.loading || !!q.error} onClick={() => save("json")}>下载 JSON 报告</button><button disabled={q.loading || !!q.error} onClick={() => save("markdown")}>下载 Markdown 报告</button></div><p role="status">{download}</p>
        <p>信息保留、真实生成质量与费用：未测。耗时缺失时保持未知，原生人审不会从模型请求成功推导。</p>
        <div className="table-wrap"><table><thead><tr><th>独立阶段</th><th>记录数</th><th>本报告含义</th></tr></thead><tbody>{[["triggers", "提交来源", "含历史未完成与覆盖缺口"], ["generations", "模型请求", "失败与缺回执分别保留"], ["candidates", "独立候选", "检查通过仅批准导入"], ["imports", "原生导入", "K/X各自状态与后来人审"]].map(([key, label, note]) => <tr key={key}><td>{label}</td><td>{rows(report[key!]).length}</td><td>{note}</td></tr>)}</tbody></table></div>
        <PlainData value={report} label="查看报告完整记录"/><details className="raw-data"><summary>Markdown 与独立信息保留评审模板</summary><pre>{text(data.markdown)}</pre></details>
    </>}</>;
}
