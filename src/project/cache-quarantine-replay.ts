/** E3 只读逻辑回放；Java 对照：从受检 Repository 构造视图，不接收客户端自报 Map。 */
import { hash } from "./paths";
import { cacheSettings } from "./cache-config";
import { readCacheFile } from "./cache-storage";
import { cachePhysicalState, loadQuarantineRecords } from "./cache-quarantine-store";
import type { ProjectConfig } from "./types";

/**
 * 将实际隔离字节绑定到缺失的原逻辑路径，同时保留真实目标位置。
 * @param cfg 项目和扫描预算。
 * @param resumeId 内部应用服务的精确操作 ID；只影响本操作的 managed 回放。
 * @returns 有界字节、保护位置、存储快照摘要与所有阻断；无写入。
 * @throws 存储格式错误交给调用方转为整份报告阻断。
 */
export function readQuarantineReplay(cfg: ProjectConfig, resumeId?: string) {
  const loaded = loadQuarantineRecords(cfg), settings = cacheSettings(cfg), blockers: string[] = [];
  const entries = new Map<string, { bytes: Buffer; hash: string; location: string; protected: boolean }>();
  const reservations = new Set<string>(), actualPaths = new Set(loaded.paths);
  let scannedBytes = loaded.scannedBytes;
  for (const operation of loaded.operations) {
    const { prepared } = operation;
    prepared.record.plan.items.forEach((item, index) => {
      // 恢复阶段已无本操作隔离目标时，原路径交回普通所有权扫描；新的隔离可以接续同一逻辑缓存。
      if (operation.journal?.phase === "restore" && !actualPaths.has(item.targetRelative)) return;
      const actual = cachePhysicalState(cfg, prepared, index, settings.maxScanBytes - scannedBytes);
      scannedBytes += actual.scannedBytes;
      if (actual.state === "conflict" || actual.state === "both-linked") { blockers.push(`隔离操作 ${prepared.operationId}: ${actual.reason}`); return; }
      if (actual.state === "source") {
        if (prepared.operationId !== resumeId) reservations.add(item.sourceRelative);
        return;
      }
      if (actual.state !== "target") return;
      const manifest = readCacheFile(cfg.output, item.manifestPath, Math.min(1000000, settings.maxScanBytes - scannedBytes));
      scannedBytes += manifest.bytes.length;
      if (scannedBytes > settings.maxScanBytes || entries.size >= settings.maxFiles) throw new Error("隔离逻辑回放预算耗尽");
      if (manifest.hash !== item.manifestHash || entries.has(item.sourceRelative)) throw new Error("隔离逻辑回放原清单变化或重复归属");
      entries.set(item.sourceRelative, { ...actual.target!, location: item.targetRelative, protected: prepared.operationId !== resumeId });
    });
  }
  return { entries, reservations, scannedBytes, blockers, enumeratedCount: loaded.enumeratedCount, storageHash: hash(JSON.stringify([loaded.operations, loaded.paths])) };
}
