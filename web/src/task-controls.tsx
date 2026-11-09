/** 单任务控制组件；独立模块避免列表页与提交页面互相依赖。 */
import { useState } from "react";
import { request } from "./api";
/** 在具体任务详情提供单任务取消；按钮发一次 POST，其余进度由只读轮询观察。 */
export function CancelTask({ id, status, csrf, requested, onChanged }: {
    id: string;
    status: string;
    csrf: string;
    requested: boolean;
    onChanged: () => void;
}) {
    const [pending, setPending] = useState(false), [error, setError] = useState("");
    const cancel = async () => { setPending(true); setError(""); try {
        await request(`jobs/${id}/cancel`, { method: "POST", csrf, body: {} });
        onChanged();
    }
    catch (e) {
        setError(e instanceof Error ? e.message : "取消请求失败，请核对当前任务。");
    }
    finally {
        setPending(false);
    } };
    return <div className="cancel-task"><button disabled={pending || requested || !["queued", "running"].includes(status)} onClick={() => void cancel()}>{requested ? "已请求取消" : pending ? "正在请求取消…" : "取消此任务"}</button><p className="hint">只停止当前任务；已经发生的外部请求或生成产物会保留。</p>{error && <p role="alert">{error}</p>}</div>;
}
