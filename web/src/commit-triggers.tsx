/** 保存触发的只读观察。用户刷新只查询记录；恢复、生成、导入均不由页面发起。 */
import { useState } from "react";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { rows, text } from "./api";
import { Badge, PlainData, QueryStatus, Pager, Empty } from "./components";

const triggerLabels: Record<string, string> = { complete: "本地分析完成", accepted: "已受理，未完成", failed: "分析失败", interrupted: "中断待核对", blocked: "已阻断", duplicate: "没有新提交", "baseline-initialized": "初次基线已保存", observed: "保存的历史观察", "not-built": "尚无保存记录" };
const statusLabel = (value: unknown) => triggerLabels[text(value)] ?? text(value, "只读记录");
export function CommitTriggersPage() {
    const [draft, setDraft] = useState(""), [id, setId] = useState(""), [section, setSection] = useState("triggers");
    return <><div className="page-heading"><div><span className="eyebrow">COMMITS / 提交观察</span><h1>提交触发记录</h1><p>核对目标分支、分析范围、失败与覆盖；本地分析完成不代表业务测试通过。</p></div></div>
        <p className="notice">首次启用仅建立基线。中断后保留现场，需要显式恢复。草稿用于重新核验已有记忆，尚未导入 K/X，也不改变人工审核。</p>
        <form className="toolbar" onSubmit={event => { event.preventDefault(); setId(draft.trim()); }}>
            <label>触发 ID（留空看列表）<input value={draft} onChange={event => setDraft(event.target.value)}/></label>
            <label>提交资料<select aria-label="提交资料" value={section} onChange={event => setSection(event.target.value)}>
                <option value="triggers">触发记录</option><option value="checks" disabled={!!id}>检查回执</option>
                <option value="drafts" disabled={!id}>待核验草稿</option><option value="changes" disabled={!id}>变更文件</option><option value="coverage" disabled={!id}>覆盖与净差异</option>
            </select></label><button>读取提交记录</button>
        </form><TriggerResult key={id + section} id={id} section={!id && !["triggers", "checks"].includes(section) || !!id && section === "checks" ? "triggers" : section}/></>;
}
function TriggerResult({ id, section }: { id: string; section: string }) {
    const pages = usePages(), query = useQuery("commit-triggers", { id, section, limit: "20", cursor: pages.cursor });
    const [selected, setSelected] = useState<Record<string, unknown> | null>(null);
    const refresh = () => { pages.reset(); setSelected(null); query.refresh(); };
    return <><QueryStatus {...query} onRetry={refresh}/><button onClick={refresh}>刷新提交观察</button>
        {query.data && <><div className="status-row"><span>{statusLabel(query.data.data.status)}</span>{!!query.data.data.freshness && <Badge value={text(query.data.data.freshness)}/>}</div>
            <PlainData label="分支、水位与覆盖" value={query.data.data}/></>}
        <div className={selected ? "master-detail" : ""}><section className="section"><div className="table-wrap"><table><thead><tr><th>记录与范围</th><th>保存状态</th><th>查看</th></tr></thead><tbody>
            {rows(query.data?.data.items).map((row, index) => <tr key={index}><td className="mono break">{text(row.triggerId ?? row.reference ?? row.path ?? row.kind, "本地观察")}</td><td>{row.status ? statusLabel(row.status) : text(row.state ?? row.action, "只读记录")}</td><td><button onClick={() => setSelected(row)}>查看提交依据</button></td></tr>)}
        </tbody></table></div>{query.data?.coverage.total === 0 && <Empty title="没有此类保存记录">页面不会自动分析、重跑或补造结果。</Empty>}
            <Pager data={query.data} previous={pages.previous} onNext={pages.next} onPrevious={pages.back} onReset={pages.reset}/></section>
            {selected && <aside className="detail-panel"><div className="section-heading"><h2>保存的提交依据</h2><button aria-label="关闭提交依据" onClick={() => setSelected(null)}>×</button></div><PlainData label="完整保存记录" value={selected}/></aside>}
        </div></>;
}
