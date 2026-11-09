/** 原生人工审核输入及内部执行控制。控制回调只由应用编排器提供，不能来自 CLI/HTTP JSON。 */
export interface MemoryReviewInput {
    id: string;
    revision: number;
    decision: "accept" | "reject" | "revise";
    note: string;
    draft?: unknown;
}
export interface ExactMemoryReviewControl {
    /** 用户所见完整修订的 JSON 摘要；在同一原生锁内核对。 */
    recordHash: string;
    /** 真正保存账本前的边界；用于再核验授权和记录“可能开始提交”。 */
    beforeCommit?: () => void | Promise<void>;
    /** 保存成功后的原生新修订；日志不能据此跳过读取权威结果核验。 */
    committed?: (revision: unknown) => void;
    /** 仅测试投影失败；正常执行不注入。 */
    beforeProjection?: () => void;
}
