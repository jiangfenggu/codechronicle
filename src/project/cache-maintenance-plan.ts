/** E2 精确计划与本地审核；Java 对照：一次取锁的应用服务，批准只保存清单，不移动缓存。 */
import { randomUUID } from "node:crypto";
import { hash, validateOutput, withProjectLock } from "./paths";
import { cacheSettings } from "./cache-config";
import { assertCacheRoot, cacheInventory, readCacheFile, writeCacheFile } from "./cache-storage";
import { inspectCacheMaintenance } from "./retained-reference-closure";
import type { CachePlan, CachePlanRecord, CacheReport } from "./cache-types";
import type { ProjectConfig } from "./types";
import { digest, fileOf, approvalHash, parseCachePlanRecord } from "./cache-plan-record";
export { parseCachePlanRecord } from "./cache-plan-record";

/**
 * 只在完整当前报告中生成全部未引用 managed 缓存的精确提案。
 * @param cfg 独立显式开启的治理配置，不开启模型或扫描源码。
 * @param control 内部 Web 保存前权限复核；旧 CLI 省略，不改变原生计划选择规则。
 * @returns 已保存但待审核的完整计划；没有任何物理移动。
 * @throws 关闭、引用不完整、容量不足或没有候选时拒绝写计划。
 */
export async function planCacheMaintenance(cfg: ProjectConfig, control?:{beforeWrite:()=>void}): Promise<CachePlanRecord> {
  const settings = cacheSettings(cfg); if (!settings.enabled) throw new Error("缓存维护默认关闭，请显式配置cacheMaintenance.enabled");
  assertCacheRoot(cfg.output);
  return withProjectLock(cfg.output, async () => {
    const report = inspectCacheMaintenance(cfg);
    if (!report.complete) throw new Error(`缓存保护报告不完整，不能生成计划: ${report.blockers.join("；")}`);
    const eligible = report.files.filter(file => file.status === "managed");
    if (!eligible.length || eligible.length > settings.maxPlanFiles) throw new Error("缓存计划没有可维护文件或超过完整清单预算");
    const id = randomUUID().replace(/-/g, "");
    const plan: CachePlan = { version: 1, id, projectId: report.projectId, operationKind: "cache-quarantine", createdAt: new Date().toISOString(),
      snapshotHash: report.snapshotHash, closureHash: report.closure.hash, items: eligible.map(file => ({ sourceRelative: file.path,
        targetRelative: `maintenance/quarantine/${id}/files/${file.path}`, sourceHash: file.hash!, bytes: file.bytes,
        manifestPath: file.manifestPath!, manifestHash: file.manifestHash!, reason: "managed-unreferenced-rebuildable" })) };
    const record = parseCachePlanRecord({ version: 1, plan, planHash: hash(JSON.stringify(plan)), reviews: [] });
    control?.beforeWrite();writeCacheFile(cfg.output, fileOf(id), JSON.stringify(record, null, 2)); return record;
  });
}

/**
 * 将已保存计划与当前保护报告比较；添加引用或修改内容均使旧计划过期。
 * @param record 已严格解析的计划与审核链。
 * @param report 本次安全扫描报告。
 * @returns 当前计划保持全部基线与逐文件清单一致时为 true。
 * @remarks Java 对照：批准前的乐观基线复核，不通过更新哈希修补旧授权。
 */
export function cachePlanCurrent(record: CachePlanRecord, report: CacheReport): boolean {
  const sources = new Map(report.files.map(file => [file.path, file]));
  return report.complete && record.plan.projectId === report.projectId && record.plan.snapshotHash === report.snapshotHash &&
    record.plan.closureHash === report.closure.hash && record.plan.items.every(item => {
      const live = sources.get(item.sourceRelative);
      return live?.status === "managed" && live.hash === item.sourceHash && live.bytes === item.bytes &&
        live.manifestPath === item.manifestPath && live.manifestHash === item.manifestHash;
    }) && record.plan.items.length === report.files.filter(file => file.status === "managed").length;
}

/**
 * 只读查看计划与当前性，关闭时仍可读取；不重建索引、缓存或事件。
 * @param cfg 项目位置与读取预算。
 * @param id 可选精确计划 ID；省略时列出全部有界记录。
 * @returns 计划、审核链和 pending-review/approved/rejected/obsolete 状态。
 * @throws 计划损坏、非法路径或读取预算不足时拒绝，不跳过损坏文件。
 */
export function listCacheMaintenance(cfg: ProjectConfig, id?: string) {
  assertCacheRoot(cfg.output);
  const report = inspectCacheMaintenance(cfg), settings = cacheSettings(cfg);
  const paths = id === undefined ? cacheInventory(`${cfg.output}/maintenance/cache-plans`, settings.maxFiles).map(file => {
    if (file.kind !== "file" || !/^[a-f0-9]{32}\.json$/.test(file.path)) throw new Error("缓存计划存储包含未知文件或链接");
    return `maintenance/cache-plans/${file.path}`;
  }) : [fileOf(id)];
  let bytes = 0;
  return paths.map(file => {
    const body = readCacheFile(cfg.output, file, Math.min(1000000, settings.maxScanBytes - bytes)); bytes += body.bytes.length;
    const record = parseCachePlanRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)));
    if (file !== fileOf(record.plan.id)) throw new Error("缓存计划文件名与id不符");
    const current = cachePlanCurrent(record, report);
    return { ...record, current, state: current ? record.reviews.at(-1)?.decision ?? "pending-review" : "obsolete" };
  });
}

/**
 * 审核精确所见计划并保留历史，批准不移动、不删除缓存。
 * @param cfg 显式开启的项目配置。
 * @param input 计划 ID、所见 planHash、accept/reject 及明确理由。
 * @param control 内部 Web 保存前权限复核；不接受配置或 HTTP 提供函数。
 * @returns 新审核记录；以后 E3 仍须复核当时完整计划及保护闭包。
 * @throws 摘要、格式、历史、当前性或容量不符时拒绝，旧计划不被重绑。
 */
export async function reviewCacheMaintenance(cfg: ProjectConfig, input: { id: string; expectedHash: string; decision: "accept" | "reject"; note: string },control?:{beforeWrite:()=>void}): Promise<CachePlanRecord> {
  if (!input || Object.keys(input).some(key => !["id", "expectedHash", "decision", "note"].includes(key)) ||
    !digest(input.expectedHash) || !["accept", "reject"].includes(input.decision) || typeof input.note !== "string" || !input.note.trim() || input.note.length > 2000) throw new Error("缓存审核输入格式无效");
  const relative = fileOf(input.id); if (!cacheSettings(cfg).enabled) throw new Error("缓存维护默认关闭");
  assertCacheRoot(cfg.output); validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    const record = parseCachePlanRecord(JSON.parse(readCacheFile(cfg.output, relative, 1000000).bytes.toString("utf8")));
    if (record.plan.id !== input.id || record.planHash !== input.expectedHash) throw new Error("缓存审核必须绑定所见精确planHash");
    if (input.decision === "accept" && !cachePlanCurrent(record, inspectCacheMaintenance(cfg))) throw new Error("缓存计划过期或保护闭包不完整，请重新生成");
    const review = { decision: input.decision === "accept" ? "approved" as const : "rejected" as const,
      note: input.note, reviewedAt: new Date().toISOString() };
    const updated = parseCachePlanRecord({ ...record, reviews: [...record.reviews, { ...review, approvalHash: approvalHash(record, review) }] });
    control?.beforeWrite();writeCacheFile(cfg.output, relative, JSON.stringify(updated, null, 2)); return updated;
  });
}
