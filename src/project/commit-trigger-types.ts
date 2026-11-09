/** MEMORY-5a：独立本地触发 DTO。Java 对照：record 只描述数据，JSON 仍须运行时验证。 */
import type { EvolutionInput } from "./evolution-types";

export interface CommitTriggerConfig {
    targets: { repository: string; targetRef: string }[];
    maxCommits: number;
    maxDiffChars: number;
    maxDraftBytes: number;
    maxComparisonBytes: number;
}
export interface TriggerBaseline {
    projectId: string;
    repository: string;
    targetRef: string;
    repositoryHash: string;
    commitSHA: string;
    indexHash: string;
    policyHash: string;
}
export interface TriggerAccepted extends TriggerBaseline {
    /** 新世代显式绑定；旧v1触发没有该字段，原字节保持。 */
    generationId?: string;
    triggerId: string;
    predecessorSHA: string;
    predecessorHash: string;
    input: EvolutionInput;
    budget: CommitTriggerConfig;
}
export interface TriggerAnalysis {
    commits: string[];
    changes: { status: string; path: string; previousPath?: string }[];
    diff: string;
    sources: { reference: string; hash: string }[];
    events: { reference: string; hash: string }[];
    /** 覆盖可部分成功，但不能以本地分析完成冒充无遗漏、测试成功或合并许可。 */
    coverage: { excluded: number; binary: string[]; submodules: string[]; notIndexed: string[]; diffTruncated: boolean; missingCommits: string[]; comparisons: number; comparisonsOmitted: number; draftsOmitted: number };
}
export interface TriggerDraft {
    reference: string;
    recordHash: string;
    action: "needs-revalidation";
    state: "independent-draft";
    evidence: string[];
    reason: string;
}
/** 每阶段绑定前一文件原字节；失败与新恢复尝试都保留，绝不覆盖。 */
export interface TriggerRecord<T = unknown> {
    version: 1;
    kind: "baseline" | "accepted" | "running" | "analysis" | "drafts" | "result" | "failure" | "check";
    previousHash: string | null;
    createdAt: string;
    data: T;
}
export interface TriggerHooks {
    afterAccepted?: () => void | Promise<void>;
    beforePublish?: () => void | Promise<void>;
}
