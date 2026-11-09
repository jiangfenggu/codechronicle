/** 缓存 Web 的原生管理记录：只含结构化标识/摘要/枚举，不允许自由正文或路径进入审批基线排除区。 */
export type CacheWebAction = "cache-plan" | "cache-review" | "cache-apply" | "cache-restore";
export interface CacheWebInput {
    requestId: string;
    id?: string;
    planHash?: string;
    approvalHash?: string;
    operationId?: string;
    bindingHash?: string;
    decision?: "accept" | "reject";
    note?: string;
}
export interface CacheWebAccepted {
    version: 1;
    kind: "cache-web-accepted";
    projectId: string;
    requestId: string;
    action: CacheWebAction;
    requestHash: string;
    createdAt: string;
    target: {
        id: string | null;
        planHash: string | null;
        approvalHash: string | null;
        bindingHash: string | null;
        decision: "accept" | "reject" | null;
    };
}
export interface CacheWebRunning {
    version: 1;
    kind: "cache-web-running";
    requestId: string;
    previousHash: string;
    startedAt: string;
}
export interface CacheWebResult {
    version: 1;
    kind: "cache-web-result";
    requestId: string;
    previousHash: string;
    finishedAt: string;
    status: "recorded" | "outcome-unknown";
    result: {
        id: string;
        planHash: string;
        approvalHash: string | null;
        bindingHash: string | null;
        phase: "quarantine" | "restore" | null;
        status: "complete" | "partial" | "conflict" | null;
    } | null;
}
export interface CacheWebChain {
    accepted: CacheWebAccepted | null;
    running: CacheWebRunning | null;
    result: CacheWebResult | null;
    acceptedHash: string | null;
    runningHash: string | null;
}
export interface CacheWebHooks {
    atStage?: (stage: "accepted" | "running" | "native-returned" | "result", id: string) => void;
    /** 仅测试复用原生 E3 中断点；HTTP/配置不接受回调或文件系统动作。 */
    nativePoint?: (point: "before-prepared" | "after-prepared" | "before-journal" | "after-first-journal" | "after-link" | "after-unlink" | "after-item", index?: number) => void;
}
