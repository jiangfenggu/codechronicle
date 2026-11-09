/** 显式新基线世代：不修改旧水位、旧pending或人工知识。Java对照：不可变审批命令和值对象。 */
import type { TriggerBaseline } from "./commit-trigger-types";
export interface TriggerGenerationPreview {
    version: 1;
    kind: "trigger-generation-preview";
    projectId: string;
    repository: string;
    targetRef: string;
    previousGenerationHash: string | null;
    previousStateHash: string;
    previousCommit: string;
    pending: { triggerId: string; status: string } | null;
    baseline: TriggerBaseline;
    gap: { state: "none" | "unanalysed" | "unproven"; commits: string[]; truncated: boolean };
    expectedHash: string;
}
export interface TriggerGeneration {
    version: 1;
    kind: "trigger-generation";
    generationId: string;
    operationId: string;
    preview: TriggerGenerationPreview;
    reason: string;
    createdAt: string;
}
