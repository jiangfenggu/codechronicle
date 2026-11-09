/**
 * namespace管线内部的维护窗口，复用既有服务/项目/向量锁。
 * 多个步骤需要同一锁覆盖；AsyncLocalStorage传递不可外部构造的令牌，避免嵌套函数重新抢自己的锁。
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { inMaintenance } from "./storage-maintenance";
import { hash } from "./paths";
import type { ProjectConfig } from "./types";

interface Window { cfg: ProjectConfig; configHash: string; active: boolean }
const windows = new AsyncLocalStorage<Window>();
/**
 * 只允许同一个真实配置对象重入；内容漂移、异步任务在窗口结束后继续使用都拒绝。
 * 单有项目路径相同不是持锁证明，不能从HTTP/JSON传入一个alreadyLocked布尔值。
 */
export async function inNamespaceMaintenance<T>(cfg: ProjectConfig, action: () => Promise<T>): Promise<T> {
    const existing = windows.getStore();
    if (existing) {
        if (!existing.active || existing.cfg !== cfg || existing.configHash !== hash(JSON.stringify(cfg))) throw new Error("namespace-maintenance-window-invalid");
        return action();
    }
    return inMaintenance(cfg, async () => {
        const token: Window = { cfg, configHash: hash(JSON.stringify(cfg)), active: true };
        try { return await windows.run(token, action); }
        finally { token.active = false; }
    });
}
