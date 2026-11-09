/**
 * 同一服务内的项目活动表。普通任务与人工治理共享它，避免各自认为项目空闲。
 * Java 对照：它像带“变为空闲”通知的调度监视器；不是替代跨进程文件锁的数据库锁。
 * 保持 Map 接口，让既有 K/X、C/D、缓存、术语和候选命令继续使用相同 size/set/delete 协议。
 */
export class ProjectActivity extends Map<string, Promise<void>> {
    private readonly listeners = new Set<() => void>();
    private scheduled = false;

    constructor() { super(); }

    /**
     * 订阅一次空闲通知，返回退订函数；通知是“重新检查”提示，不保证调用时仍空闲。
     * 不循环轮询：忙时直接返回，只有真实 delete/clear 或首次空闲订阅会安排一个微任务。
     */
    onIdle(listener: () => void): () => void {
        this.listeners.add(listener);
        this.notifyIfIdle();
        return () => { this.listeners.delete(listener); };
    }

    override delete(key: string): boolean {
        const deleted = super.delete(key);
        if (deleted) this.notifyIfIdle();
        return deleted;
    }

    override clear(): void {
        const occupied = this.size > 0;
        super.clear();
        if (occupied) this.notifyIfIdle();
    }

    private notifyIfIdle(): void {
        if (this.size || this.scheduled || !this.listeners.size) return;
        this.scheduled = true;
        queueMicrotask(() => {
            this.scheduled = false;
            // delete与微任务之间可能已有另一命令占槽；因此要在通知之前再次检查。
            if (this.size) return;
            for (const listener of [...this.listeners]) {
                if (this.size) break;
                if (this.listeners.has(listener)) listener();
            }
        });
    }
}
