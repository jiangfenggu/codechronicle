/** 查询状态机：过滤条件改变清除旧数据；同范围刷新失败保留旧快照，取消/乱序结果不能覆盖新请求。 */
import { useEffect, useRef, useState } from "react";
import { ApiError, query } from "./api";
import type { Envelope } from "./types";
/**
 * 读取一份绑定过滤条件的快照；用序号和 AbortController 同时防止旧响应覆盖新视图。
 * @param route 应用固定资源名。
 * @param params 字符串查询条件，JSON key 完整表达此次查询的身份。
 * @returns 数据、加载/失败状态和显式刷新函数。不会自动重试失败请求。
 */
export function useQuery(route: string, params: Record<string, string> = {},pollMs=0) {
    const key = JSON.stringify([route, params]), serial = useRef(0), [tick, setTick] = useState(0);
    const [state, setState] = useState<{
        key: string;
        data: Envelope | null;
        loading: boolean;
        error: ApiError | null;
    }>({ key, data: null, loading: true, error: null });
    useEffect(() => {
        const current = ++serial.current, controller = new AbortController();
        setState(old => ({ key, data: old.key === key ? old.data : null, loading: true, error: null }));
        void query(route, params, controller.signal).then(data => {
            if (serial.current === current && !controller.signal.aborted)
                setState({ key, data, loading: false, error: null });
        }).catch(error => { if (!controller.signal.aborted && serial.current === current)
            setState(old => ({ ...old, loading: false, error: error instanceof ApiError ? error : new ApiError(0, "network") })); });
        return () => { controller.abort(); };
        // key 已完整绑定 route/params；不能直接依赖每次渲染新建的 params 对象，否则会无限重新请求。
    }, [key, tick]);
    // 只对任务只读 GET 轮询；请求完成后才计时，防止慢查询被新轮询不断取消。
    // 非当前标签页和失败时退避到 30 秒，不对 POST 进行自动重试。
    useEffect(()=>{
        if(!pollMs||state.loading||state.key!==key)return;
        const delay=document.hidden||state.error?30000:pollMs;
        const timer=window.setTimeout(()=>setTick(value=>value+1),delay);return()=>window.clearTimeout(timer);
    },[pollMs,state,key]);
    return { ...(state.key === key ? state : { key, data: null, loading: true, error: null }), refresh: () => setTick(value => value + 1) };
}
