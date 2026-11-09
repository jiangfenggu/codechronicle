/** 固定服务任务与 Web 受理记录。凭证和输入正文不写入受理收据；旧任务字段保持可读。 */
import type { JobAction } from "./server-config";
import type { JobInput } from "./service-actions";
import type { GenerationJobBinding } from "./generation-job-binding";
import type { GenerationJobNativeView } from "./generation-job-native";
export type JobStatus = "queued" | "running" | "complete" | "failed" | "interrupted";
export interface ServiceJob {
    id: string;
    action: JobAction;
    status: JobStatus;
    createdAt: string;
    finishedAt?: string;
    result?: unknown;
    error?: string;
    /** 新字段独立版本化，旧读取器继续识别原有 status；取消意图先保存，再传播 AbortSignal。 */
    control?: {
        version: 1;
        cancelRequestedAt: string;
        reason: "user-cancelled";
    };
    /** 新维护任务在受理前固定原生身份，Bearer也保存；不含可执行正文或凭证。 */
    native?: { version: 1; projectId: string; binding: GenerationJobBinding };
    /** 只有 Web 新任务带此绑定，防止把同名或外部替换的任务当作已受理请求。 */
    submission?: {
        version: 1 | 2;
        nativeHash?: string;
        projectId: string;
        requestId: string;
        requestHash: string;
    };
}
export interface WebSubmission {
    version: 1 | 2;
    /** v2必须有此字段；v1禁止它，严格关系在运行时解码。 */
    native?: GenerationJobBinding;
    kind: "web-job-submission";
    projectId: string;
    requestId: string;
    requestHash: string;
    jobId: string;
    action: JobAction;
    acceptedAt: string;
}
export interface SubmissionView {
    version: 1;
    requestId: string;
    requestHash: string;
    jobId: string;
    action: JobAction;
    acceptedAt: string;
    status: JobStatus | "outcome-unknown";
    cancelRequested: boolean;
    native?: GenerationJobNativeView | null;
    binding?: GenerationJobBinding;
    authority?: "verified" | "unverified";
}
export interface JobCoordinatorHooks {
    /** 仅测试持久化边界失败，不能从 HTTP 或配置传入可执行函数。 */
    atStage?: (stage: "submission-saved" | "job-saved" | "job-running" | "job-finished" | "cancel-saved", id: string) => void;
}
/** Web 只接触受控动作接口，不能获取内部队列、控制器或任意执行函数。 */
export interface WebJobPort {
    submit(requestId: string, input: JobInput, sessionCheck?: () => void): Promise<SubmissionView>;
    inspect(requestId: string): SubmissionView;
    cancel(jobId: string): {
        id: string;
        status: JobStatus;
        cancelRequested: boolean;
    };
}
