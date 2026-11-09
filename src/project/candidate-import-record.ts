/**
 * v3候选导入回执的纯校验器，不读文件、不导入、不生成审核决定。
 * 类似Java值对象：先从unknown逐字段校验，再返回类型；as本身不能建立信任。
 */
import { createHash } from "node:crypto";
import type { MemoryCandidateImport } from "./types";
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const hex = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/** 固定字段顺序构造签名负载；对象属性排列不同不会改变回执含义。不是数字签名。 */
export function candidateImportHash(value: Omit<MemoryCandidateImport, "recordHash">): string {
  return digest(["candidate-import-v1", value.version, value.operationId, value.projectId, value.kind, value.sourceTriggerId,
    value.sourceAcceptedHash, value.sourceResultHash, value.draftBundleHash, value.reviewHash, value.planHash,
    value.expectedLedgerHash, value.outputRevisions, value.outputRecordHashes]);
}
export function parseCandidateImport(raw: unknown, kind: "K" | "X", projectId?: string): MemoryCandidateImport {
  const keys = ["version", "operationId", "projectId", "kind", "sourceTriggerId", "sourceAcceptedHash", "sourceResultHash", "draftBundleHash", "reviewHash", "planHash", "expectedLedgerHash", "outputRevisions", "outputRecordHashes", "recordHash"];
  if (!record(raw) || Object.keys(raw).sort().join(",") !== keys.sort().join(",") || raw.version !== 1 ||
    typeof raw.operationId !== "string" || !/^[a-f0-9]{32}$/.test(raw.operationId) || typeof raw.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw.projectId) ||
    projectId !== undefined && raw.projectId !== projectId || raw.kind !== (kind === "K" ? "knowledge" : "experience") ||
    ![raw.sourceTriggerId, raw.sourceAcceptedHash, raw.sourceResultHash, raw.draftBundleHash, raw.reviewHash, raw.planHash, raw.expectedLedgerHash, raw.recordHash].every(hex) ||
    !Array.isArray(raw.outputRevisions) || !raw.outputRevisions.length || raw.outputRevisions.length > 20 || new Set(raw.outputRevisions).size !== raw.outputRevisions.length ||
    raw.outputRevisions.some(ref => typeof ref !== "string" || !new RegExp(`^${kind}:[a-f0-9]{24}:1$`).test(ref)) ||
    !Array.isArray(raw.outputRecordHashes) || raw.outputRecordHashes.length !== raw.outputRevisions.length || !raw.outputRecordHashes.every(hex)) throw new Error("候选导入回执字段、项目或输出引用无效");
  const result = raw as unknown as MemoryCandidateImport;
  if (result.recordHash !== candidateImportHash(result)) throw new Error("候选导入回执摘要不符");
  return result;
}

/** 回执只指向原始candidate。后续revision=2的人审可继续追加，不改变revision=1。 */
export function validateCandidateImports(raw: unknown, revisions: unknown[], kind: "K" | "X", operations: Set<string>, projectId?: string): void {
  if (!Array.isArray(raw) || raw.length > 10000) throw new Error("v3必须包含有界candidateImports数组");
  const outputs = new Set<string>(), projects = new Set<string>();
  const byReference = new Map<string, unknown[]>();
  for (const row of revisions) if (record(row)) {
    const key = `${kind}:${row.id}:${row.revision}`, previous = byReference.get(key) ?? [];
    previous.push(row); byReference.set(key, previous);
  }
  for (const item of raw) {
    const receipt = parseCandidateImport(item, kind, projectId);
    if (operations.has(receipt.operationId)) throw new Error("候选导入与维护操作ID不得重复");
    operations.add(receipt.operationId); projects.add(receipt.projectId);
    for (const [index, ref] of receipt.outputRevisions.entries()) {
      const matches = byReference.get(ref) ?? [];
      const row = matches[0];
      if (outputs.has(ref) || matches.length !== 1 || !record(row) || row.decision !== "candidate" || row.revision !== 1 || row.operationId !== undefined || row.derivedFrom !== undefined || row.lifecycle !== "active" ||
        record(row.scenarioRule) && row.scenarioRule.mode === "scope-only" || digest(row) !== receipt.outputRecordHashes[index] || kind === "X" && row.project !== receipt.projectId) throw new Error("候选导入输出必须绑定原始完整candidate，不能自授审核或覆盖正文");
      outputs.add(ref);
    }
  }
  if (projects.size > 1) throw new Error("候选导入回执混入其他项目");
}

/** 原生普通写入口守住已有v3回执，不允许降级、删回执或改写已经导入的原修订。 */
export function assertCandidateImportsPreserved(previous: { version: number; candidateImports?: MemoryCandidateImport[]; revisions: unknown[] }, next: { version: number; candidateImports?: MemoryCandidateImport[]; revisions: unknown[] }): void {
  if (previous.version !== next.version && (previous.version === 3 || next.version === 3)) throw new Error("v3格式转换必须使用显式副本迁移，普通写入不能升级或降级");
  if (previous.version !== 3) return;
  if (next.version !== 3 || JSON.stringify(previous.candidateImports) !== JSON.stringify(next.candidateImports)) throw new Error("普通写入必须完整保留v3候选导入回执，不能降级或代替专用导入");
  const rows = (values: unknown[]) => new Map(values.filter(record).map(row => [`${row.id}:${row.revision}`, JSON.stringify(row)]));
  const before = rows(previous.revisions), after = rows(next.revisions);
  for (const receipt of previous.candidateImports ?? []) for (const ref of receipt.outputRevisions) {
    const key = ref.slice(2);
    if (before.get(key) !== after.get(key)) throw new Error("普通写入不能覆盖已导入的原始修订");
  }
}
