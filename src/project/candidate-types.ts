/** MEMORY-5b-2：完整证据草稿、独立检查、原子候选导入。类型只描述协议，不替代运行时校验。 */
import type { GenerationProvenance } from "./generation-types";
import type { KnowledgeDraft, KnowledgeRevision } from "./domain-store";
import type { ExperienceDraft, ExperienceRevision } from "./experience-store";
import type { EvolutionInput } from "./evolution-types";
import type { EngineeringEvent } from "./events";
import type { HistoryEntry, MaintenanceKind, MemoryCandidateImport } from "./types";

export interface CandidateSelection {
    version: 1;
    projectId: string;
    kind: MaintenanceKind;
    repository: string;
    sourceTriggerId: string;
    sourceAcceptedHash: string;
    sourceResultHash: string;
    evidenceReferences: string[];
    eventReferences: string[];
    budget: { maxEntries: number; maxEvidenceBytes: number; maxDraftBytes: number; maxInputBytes: number };
}
export interface CandidateRequest extends CandidateSelection {
    drafts: (KnowledgeDraft | ExperienceDraft)[];
}
export interface CandidateEvidence {
    files: { reference: string; hash: string; mode: number | null; text: string; lines: number }[];
    commits: { reference: string; hash: string; record: HistoryEntry }[];
    events: { reference: string; hash: string; record: EngineeringEvent }[];
    artifacts: { path: string; hash: string; bytes: number }[];
    relations: { reference: string; hash: string; record: KnowledgeRevision }[];
}
export interface CandidateBundle {
    version: 1 | 2;
    kind: "candidate-bundle";
    bundleId: string;
    projectId: string;
    createdAt: string;
    origin: "human-draft" | "model-draft";
    /** 仅v2模型来源具备；由成功生成运行核验，不信任客户端自填。 */
    generation?: GenerationProvenance;
    request: CandidateRequest;
    protocolHash: string;
    source: EvolutionInput;
    triggerIntegrityHash: string;
    generationId: string | null;
    targetLedgerHash: string;
    evidence: CandidateEvidence;
    coverage: { evidenceBytes: number; draftBytes: number; truncatedCommits: string[]; triggerCoverage: unknown; limitations: string[] };
    bundleHash: string;
}
export interface CandidateReview {
    version: 1;
    kind: "candidate-review";
    bundleId: string;
    bundleHash: string;
    projectId: string;
    decision: "accept" | "reject";
    origin: "human";
    note: string;
    operationId: string;
    createdAt: string;
    reviewHash: string;
}
export interface CandidateImportCommand {
    version: 1;
    projectId: string;
    kind: MaintenanceKind;
    bundleId: string;
    planHash: string;
    reviewHash: string;
    operationId: string;
}
export interface CandidatePrepared {
    version: 1;
    kind: "candidate-import-prepared";
    command: CandidateImportCommand;
    commandHash: string;
    sourceHash: string;
    targetHash: string;
    createdAt: string;
    additions: (KnowledgeRevision | ExperienceRevision)[];
    receipt: MemoryCandidateImport;
}
export interface CandidateHooks {
    /** Web先保存受理绑定；本地human计划使用同一个固定ID，CLI省略时随机生成。 */
    planId?: string;
    /** 内部请求读取预算委托，CLI省略时保持原行为。 */
    accountRead?: (bytes: number) => void;
    /** 同步写前权限/会话复核，紧贴写入执行，不接受客户端函数。 */
    beforeWrite?: () => void;
    /** 内部测试故障点；不能从CLI传入可执行函数。 */
    point?: (phase: "before-plan" | "before-review" | "prepared" | "before-replace" | "after-replace" | "before-result" | "before-projection") => void | Promise<void>;
}
