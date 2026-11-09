/**
 * 存储维护只读工作台：列表看保存状态，详情看审核/日志来源，当前执行资格留给停服CLI。
 * useState类似保存界面模型，useQuery统一处理取消与乱序响应；本页面没有POST或自动执行。
 */
import { useEffect, useRef, useState } from "react";
import { record, rows, text } from "./api";
import { useQuery } from "./use-query";
import { usePages } from "./pages";
import { Badge, Empty, Pager, PlainData, QueryStatus } from "./components";
import "./storage-page.css";

const kinds: Record<string, string> = { "sqlite-maintain": "WAL 检查点", "sqlite-compact": "数据库紧凑化", namespace: "向量命名空间" };
const actions: Record<string, string> = { checkpoint: "归并 WAL", compact: "紧凑化", retire: "退役", restore: "恢复" };
const states: Record<string, string> = { "not-started": "尚未执行", committed: "已完成", complete: "已完成", "complete-recorded": "已完成",
    failed: "执行失败", interrupted: "已中断", "transaction-intent": "结果未确认", "outcome-unknown": "结果未确认", "checkpoint-outcome-unknown": "结果未确认",
    prepared: "已准备", "prepared-without-journal": "准备记录待核", "isolation-verified": "已核隔离包", installing: "安装未完成", ready: "候选已就绪", "candidate-verified": "候选已核验",
    "pending-review": "待人工审核", approved: "已批准", rejected: "已驳回", verified: "已复核", "new-installed": "新库已安装", "old-preserved": "原库已保留", "preserve-intent": "已记录保留意图", "install-intent": "已记录安装意图" };
const label = (value: unknown) => states[text(value)] ?? text(value);
const date = (value: unknown) => typeof value === "string" ? new Date(value).toLocaleString() : "未记录时间";
const number = (value: unknown) => typeof value === "number" ? value.toLocaleString() : "—";
interface Selection { kind: string; id: string }

export function StoragePage() {
    const [kind, setKind] = useState(""), [action, setAction] = useState(""), [selection, setSelection] = useState<Selection | null>(null);
    const lastButton = useRef<HTMLButtonElement | null>(null), pages = usePages();
    const overview = useQuery("storage"), q = useQuery("storage-plans", { ...(kind ? { kind } : {}), ...(action ? { action } : {}), limit: "10", cursor: pages.cursor });
    const clear = () => { setSelection(null); pages.reset(); };
    const refresh = () => { clear(); overview.refresh(); q.refresh(); };
    const totals = record(overview.data?.data), reviews = record(totals.reviews);
    return <>
        <div className="page-heading"><div><span className="eyebrow">STORAGE / 保存的维护记录</span><h1>存储维护</h1><p>核对维护计划、人工批准和执行经过。</p></div><button onClick={refresh}>刷新存储记录</button></div>
        <section className="section"><div className="task-body"><p className="hint">这里展示历史记录。执行维护前需停止项目服务，并通过 CLI 重新核对当前资料、备份和批准。</p>
            <div className="storage-facts"><div><span>保存的计划</span><strong>{number(totals.savedPlans)}</strong></div><div><span>待审核</span><strong>{number(reviews.pending)}</strong></div><div><span>实际释放空间</span><strong className="storage-unmeasured">未测</strong></div></div>
            <QueryStatus {...overview} onRetry={overview.refresh}/>
        </div></section>
        <div className="toolbar storage-filters"><label>维护类型<select aria-label="维护类型" value={kind} onChange={e => { setKind(e.target.value); setAction(""); clear(); }}><option value="">全部类型</option>{Object.entries(kinds).map(([value, title]) => <option key={value} value={value}>{title}</option>)}</select></label>
            {kind === "namespace" && <label>命名空间动作<select aria-label="命名空间动作" value={action} onChange={e => { setAction(e.target.value); clear(); }}><option value="">全部动作</option><option value="retire">退役</option><option value="restore">恢复</option></select></label>}</div>
        <QueryStatus {...q} onRetry={refresh}/>
        <div className={selection ? "master-detail storage-layout" : "storage-layout"}>
            <section className="section"><div className="table-wrap"><table><thead><tr><th>维护计划</th><th>人工审核</th><th>历史执行</th><th>查看</th></tr></thead><tbody>{rows(q.data?.data.items).map(row => {
                const id = text(row.id), rowKind = text(row.kind);
                return <tr key={`${rowKind}:${id}`}><td><strong>{kinds[rowKind] ?? rowKind} · {actions[text(row.action)] ?? text(row.action)}</strong><small className="record-id mono">{id}</small><small className="record-id">{date(row.createdAt)}</small></td><td><Badge value={text(row.review) === "pending-review" ? "待人工审核" : text(row.review)}/></td><td><Badge value={label(row.operationStatus)}/></td><td><button className="link" aria-label={`查看存储计划 ${id}`} onClick={e => { lastButton.current = e.currentTarget; setSelection({ kind: rowKind, id }); }}>查看 →</button></td></tr>;
            })}</tbody></table></div>{q.data?.coverage.total === 0 && <Empty title="暂无保存的存储计划">先通过 CLI 准备维护计划，或调整筛选范围。</Empty>}
                <Pager data={q.data} previous={pages.previous} onNext={cursor => { setSelection(null); pages.next(cursor); }} onPrevious={() => { setSelection(null); pages.back(); }} onReset={clear}/></section>
            {selection && <StorageDetail key={`${selection.kind}:${selection.id}`} selection={selection} onSelect={setSelection} onClose={() => { setSelection(null); lastButton.current?.focus(); }}/>}</div>
    </>;
}

function StorageDetail({ selection, onClose, onSelect }: { selection: Selection; onClose: () => void; onSelect: (value: Selection) => void }) {
    const q = useQuery("storage-operation", { kind: selection.kind, id: selection.id }), heading = useRef<HTMLHeadingElement | null>(null);
    useEffect(() => { heading.current?.focus(); }, []);
    const data = record(q.data?.data), plan = record(data.plan), previous = record(data.previous);
    // 刷新/409时隐藏原详情，避免用户把旧回执误认为这一次核验成功。
    const verified = q.data && !q.loading && !q.error;
    return <aside className="detail-panel storage-detail" aria-label="存储操作详情"><div className="section-heading"><h2 ref={heading} tabIndex={-1}>维护记录详情</h2><button aria-label="关闭存储详情" onClick={onClose}>×</button></div>
        <QueryStatus {...q} onRetry={q.refresh}/>{verified && <>
            <p><Badge value={label(data.status)}/></p><p className="mono break">{text(plan.id)}</p>
            <p className="hint">历史状态经过元数据校验；当前数据库、备份和隔离库内容尚未重新检查。</p>
            <dl className="storage-bindings"><dt>计划摘要</dt><dd>{text(plan.planHash)}</dd><dt>备份清单摘要</dt><dd>{text(plan.backupManifestHash)}</dd><dt>批准摘要</dt><dd>{text(plan.approvalHash, "尚无批准")}</dd></dl>
            <h3>人工审核历史</h3>{rows(data.reviews).length ? <ol className="storage-timeline">{rows(data.reviews).map(row => <li key={text(row.approvalHash)}><strong>{label(row.decision)}</strong><span>{date(row.at)}</span><code>{text(row.approvalHash)}</code></li>)}</ol> : <p>尚无人工审核。</p>}
            <h3>执行经过</h3>{rows(data.journals).length ? <ol className="storage-timeline">{rows(data.journals).map(row => <li key={text(row.hash)}><strong>{row.stage === "transaction-intent" ? "已记录事务意图" : label(row.stage)}</strong><span>{row.at ? date(row.at) : `第 ${text(row.revision)} 步`}</span><code>{text(row.hash)}</code></li>)}</ol> : <p>没有保存的执行日志。</p>}
            {data.result && !["complete", "committed", "complete-recorded"].includes(text(data.status)) && <p className="notice">已保存结果回执，但最终阶段尚未确认。查看记录不会补写成功，也不会重放执行。</p>}
            {typeof previous.operationId === "string" && <div className="notice"><p>这份恢复计划独立关联已完成的退役记录。</p><button onClick={() => onSelect({ kind: "namespace", id: text(previous.operationId) })}>查看前序退役</button></div>}
            {Array.isArray(data.targets) && <><h3>精确目标</h3><ul className="storage-targets">{rows(data.targets).map(row => <li key={text(row.namespace)}><code>{text(row.namespace)}</code><span>{number(row.rows)} 条向量 · {number(row.vectorBytes)} 逻辑字节</span></li>)}</ul></>}
            <h3>在终端继续核对</h3><p>停止项目服务后使用 <code>{selection.kind === "namespace" ? "storage-namespace-status / storage-namespace-observe" : "storage-status"}</code>，并提供配置和上方完整计划 ID。恢复须另建计划与批准。</p>
            <PlainData value={data} label="查看已脱敏的完整记录"/>
        </>}
    </aside>;
}
