/**
 * 两类演进转换共享的目标核对机制，不决定任何转换资格或关系规则。
 * Java 对照：读取已存在聚合并校验初始版本；后续审批/修订保持，缺失不自动重建。
 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { loadMaintenanceProposal } from "./maintenance-store";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import type { MaintenanceProposal, ProjectConfig } from "./types";
export function readMaintenanceConversionTarget(cfg: ProjectConfig, initial: MaintenanceProposal, account: (bytes: number) => void): MaintenanceProposal | null {
    const file = safeJoin(cfg.output, `knowledge/maintenance/proposals/${initial.id}.json`);
    if (fs.existsSync(file) && fs.lstatSync(file).nlink !== 1)
        throw new Error("演进转换拒绝硬链接目标");
    account(1000000);
    const actual = loadMaintenanceProposal(cfg, initial.id);
    if (actual && (actual.id !== initial.id || actual.projectId !== initial.projectId || evolutionGovernanceHash(actual.revisions[0]) !== evolutionGovernanceHash(initial.revisions[0])))
        throw new Error("原生目标初始计划冲突，保留双方记录");
    return actual;
}
