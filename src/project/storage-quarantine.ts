/**
 * 容量盘点中的 E3 只读适配：复用原准备／日志解析器，将旧逻辑路径映射到当前实际隔离字节。
 * 不复制 E3 移动或恢复算法；遇到两份冲突、缺失日志或断链只保护和报告，不自动恢复。
 */
import { parseCacheJournal, parseCachePrepared } from "./cache-quarantine-store";
import { readStorageBody, type StorageReadBudget } from "./storage-inventory";
import type { StorageFile } from "./storage-types";

/** 每个实际文件都由原准备材料证明，返回的映射不能由 CLI 或资料文件直接注入。 */
export function inspectStorageQuarantine(root: string, projectId: string, files: StorageFile[], budget: StorageReadBudget) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const aliases = new Map<string, string>(), handled = new Set<string>(), protectedPaths = new Set<string>();
  const blockers: string[] = [], references: { from: string; to: string; reason: string }[] = [];
  const read = (file: StorageFile, max: number) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readStorageBody(root, file, budget, max))) as unknown;
  const link = (from: string, to: string): void => {
    if (references.length >= budget.config.maxReferences) throw new Error("quarantine-reference-budget");
    references.push({ from, to, reason: "e3-operation-retained" }); protectedPaths.add(to);
  };
  for (const file of files.filter(file => /^maintenance\/quarantine\/[a-f0-9]{32}\/prepared.json$/.test(file.path))) {
    try {
      const prepared = parseCachePrepared(read(file, 16000000));
      const prefix = `maintenance/quarantine/${prepared.operationId}`;
      if (prepared.projectId !== projectId || file.path !== `${prefix}/prepared.json`) throw new Error("quarantine-identity");
      handled.add(file.path); protectedPaths.add(file.path);
      const journalFile = byPath.get(`${prefix}/journal.json`);
      if (!journalFile) blockers.push(`e3-journal-missing:${file.path}`);
      else {
        const journal = parseCacheJournal(read(journalFile, 1000000), prepared);
        handled.add(journalFile.path); link(file.path, journalFile.path);
        if (journal.status !== "complete") blockers.push(`e3-operation-incomplete:${file.path}`);
      }
      for (const item of prepared.record.plan.items) {
        budget.check();
        const source = byPath.get(item.sourceRelative), target = byPath.get(item.targetRelative), manifest = byPath.get(item.manifestPath);
        if (!manifest || manifest.sha256 !== item.manifestHash) throw new Error("quarantine-manifest-drift");
        link(file.path, manifest.path);
        if (source && target) {
          blockers.push(`e3-source-target-conflict:${file.path}`); link(file.path, source.path); link(file.path, target.path);
          continue;
        }
        const actual = source ?? target;
        if (!actual || actual.kind !== "file" || actual.bytes !== item.bytes || actual.sha256 !== item.sourceHash || actual.links !== 1) throw new Error("quarantine-bytes-unverified");
        link(file.path, actual.path);
        if (target) {
          if (aliases.has(item.sourceRelative)) throw new Error("quarantine-duplicate-source");
          aliases.set(item.sourceRelative, target.path); handled.add(target.path);
        }
      }
    } catch { blockers.push(`e3-binding-unverified:${file.path}`); }
  }
  for (const file of files) {
    if (file.kind === "file" && file.path.startsWith("maintenance/quarantine/") && !handled.has(file.path)) {
      blockers.push(`e3-unknown-or-conflicting-file:${file.path}`);
    }
    if (protectedPaths.has(file.path)) { file.protected = true; file.reasons.push("e3-operation-retained"); }
  }
  return { aliases, handled, protectedPaths, references, blockers };
}
