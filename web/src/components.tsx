/** 共用状态、分页、原文和来源组件。所有业务正文由 React 自动转义，不解析 HTML 或执行 Markdown。 */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { record, text } from "./api";
import { useQuery } from "./use-query";
import type { Envelope, SourceSelection } from "./types";
const labels: Record<string, string> = { current: "来源当前", stale: "资料过期", "not-built": "尚未构建", complete: "完成", partial: "部分覆盖", disabled: "未启用", accepted: "已接受", rejected: "已驳回", revoked: "已撤销", candidate: "待审核", active: "使用中", archived: "已归档", pending_review: "待审核", approved: "已批准", applied: "已应用", obsolete: "已过期", queued: "排队中", running: "运行中", failed: "失败", interrupted: "已中断", declared: "规格声明", "static-linked": "静态关联", "static-binding": "静态绑定","outcome-unknown":"结果未知" };
export function Badge({ value }: {
    value: string;
}) { const tone = ["current", "complete", "accepted", "applied"].includes(value) ? "good" : ["stale", "failed", "obsolete", "rejected"].includes(value) ? "bad" : "neutral"; return <span className={`badge ${tone}`}>{labels[value] ?? value}</span>; }
export function Empty({ title = "此范围暂无记录", children }: {
    title?: string;
    children?: ReactNode;
}) { return <div className="empty"><span className="empty-mark" aria-hidden="true">∅</span><h3>{title}</h3><p>{children ?? "尝试调整筛选范围，或先通过 CLI 准备原生资料。"}</p></div>; }
export function QueryStatus({ data, loading, error, onRetry }: {
    data: Envelope | null;
    loading: boolean;
    error: Error | null;
    onRetry: () => void;
}) {
    return <><div className="query-status" aria-live="polite">{loading ? <span>正在读取与复核…</span> : data ? <><Badge value={data.freshness}/><span>索引于 {data.generatedAt ? new Date(data.generatedAt).toLocaleString() : "尚未生成"}</span><span className="mono" title={data.snapshotId}>快照 {data.snapshotId.slice(0, 10)}</span></> : null}</div>
    {error && <div className="notice error" role="alert"><div><strong>{error.message}</strong>{data && <p>下方保留的是上次读取结果，尚未重新核验。</p>}</div><button onClick={onRetry}>重新加载</button></div>}</>;
}
export function Pager({ data, previous, onNext, onPrevious, onReset }: {
    data: Envelope | null;
    previous: boolean;
    onNext: (cursor: string) => void;
    onPrevious: () => void;
    onReset: () => void;
}) {
    return <div className="pager"><span>{data ? `本页 ${data.coverage.returned} / 范围内 ${data.coverage.total} 项` : "等待结果"}</span><div><button disabled={!previous} onClick={onPrevious}>上一页</button><button disabled={!data?.nextCursor} onClick={() => data?.nextCursor && onNext(data.nextCursor)}>下一页</button><button className="quiet" onClick={onReset}>回到第一页</button></div></div>;
}
export function PlainData({ value, label = "完整记录" }: {
    value: unknown;
    label?: string;
}) { return <details className="raw-data"><summary>{label}</summary><pre>{JSON.stringify(value, null, 2)}</pre></details>; }
/** 原生 F 引用通过 sources 查精确 hash 后打开，不能拿旧条目的摘要静默读取新版源码。 */
export function Evidence({ value, onSource }: {
    value: unknown;
    onSource: (source: SourceSelection) => void;
}) {
    const refs = Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
    return <div className="evidence-list">{refs.map(ref => <span key={ref}>{ref.startsWith("F:") ? <button className="link mono" onClick={() => onSource({ fileId: ref.slice(2), contentHash: "", label: ref })}>{ref}</button> : <code>{ref}</code>}</span>)}</div>;
}
export function SourceDrawer({ source, onClose }: {
    source: SourceSelection;
    onClose: () => void;
}) {
    const dialog = useRef<HTMLDialogElement>(null);
    useEffect(() => { const old = document.activeElement as HTMLElement | null; dialog.current?.showModal(); return () => { old?.focus(); }; }, []);
    return <dialog ref={dialog} className="source-drawer" onCancel={onClose} aria-label="来源原文"><header><div><span className="eyebrow">SOURCE / 来源</span><h2>{source.fileId}</h2></div><button aria-label="关闭来源" onClick={onClose}>×</button></header>
    {source.contentHash ? <SourceBody source={source}/> : <SourceLookup source={source}/>}
  </dialog>;
}
/** 对仅带 F 的引用先解析当前索引摘要；每次原文仍绑定 hash，不能在分页时切换版本。 */
function SourceLookup({ source }: {
    source: SourceSelection;
}) {
    const q = useQuery("sources", { scope: source.fileId, limit: "1" }), found = record(Array.isArray(q.data?.data.items) ? q.data.data.items[0] : null);
    return <><p className="hint">当前索引版本；历史修订是否有效以记录的原生锚点为准。</p><QueryStatus {...q} onRetry={q.refresh}/>{found.fileId === source.fileId && typeof found.contentHash === "string" ? <SourceBody source={{ ...source, contentHash: found.contentHash }}/> : !q.loading && !q.error ? <Empty title="没有找到可定位来源"/> : null}</>;
}
function SourceBody({ source }: {
    source: SourceSelection;
}) {
    const [start, setStart] = useState(source.startLine ?? 1), q = useQuery("source", { fileId: source.fileId, contentHash: source.contentHash, startLine: String(start), lines: "120" });
    return <><QueryStatus {...q} onRetry={q.refresh}/>{q.data && <><Snippet data={q.data}/><div className="pager"><span>每次最多读取 120 行</span><div><button disabled={start <= 1 || q.loading} onClick={() => setStart(value => Math.max(1, value - 120))}>前一段</button><button disabled={q.loading || Number(q.data.data.endLine) >= Number(q.data.data.totalLines)} onClick={() => setStart(Number(q.data!.data.endLine) + 1)}>后一段</button></div></div></>}</>;
}
function Snippet({ data }: {
    data: Envelope;
}) { return <><div className="source-meta"><span>第 {text(data.data.startLine)}–{text(data.data.endLine)} 行 / 共 {text(data.data.totalLines)} 行</span><code title={text(data.data.contentHash)}>SHA256 {text(data.data.contentHash).slice(0, 16)}…</code></div><pre className="code-view">{text(data.data.text, "").split("\n").map((line, i) => <span className="code-line" key={i}><span className="line-number" aria-hidden="true">{Number(data.data.startLine) + i}</span><code>{line || " "}</code></span>)}</pre></>; }
