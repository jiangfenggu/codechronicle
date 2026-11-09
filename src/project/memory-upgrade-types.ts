/** MEMORY-5b-1：v2→v3副本升级DTO。Java对照：sealed command +不可变计划。 */
import type { MaintenanceKind } from "./types";
export interface MemoryUpgradePlan {
    version: 1;
    kind: "memory-upgrade-plan";
    target: "memory-v3";
    operationId: string;
    projectId: string;
    createdAt: string;
    protocolHash: string;
    config: { path: string; sha256: string; parsedHash: string; profile: string | null };
    sourceRoot: string;
    outputRoot: string;
    snapshotHash: string;
    backup: { directory: string; manifestHash: string };
    previousCompatibilityHash: string | null;
    ledgers: { kind: MaintenanceKind; path: string; sourceHash: string; targetHash: string; revisions: number; appliedOperations: number }[];
}
export interface MemoryUpgradeHooks {
    signal?: AbortSignal;
    /** 仅供测试的故障/取消注入，公开CLI不能传入函数。 */
    point?: (phase: "before-copy" | "copied" | "source-preserved" | "candidate-verified" | "installed" | "before-publish" | "verified", kind?: MaintenanceKind) => void | Promise<void>;
}
