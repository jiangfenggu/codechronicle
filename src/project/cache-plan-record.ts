/** E2/E3 纯计划解析；Java 对照：无文件系统依赖的严格值对象校验。 */
import { hash } from "./paths";
import { VECTOR_CACHE_PATH } from "./cache-manifest-store";
import type { CachePlanRecord } from "./cache-types";
export const digest = (value: unknown, size = 64): value is string => typeof value === "string" && new RegExp(`^[a-f0-9]{${size}}$`).test(value);
const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value));
const object = (value: unknown, keys: string[]): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw new Error("缓存计划对象无效或包含未知字段");
  return value as Record<string, unknown>;
};
export const fileOf = (id: string) => { if (!digest(id, 32)) throw new Error("缓存计划id需要32位小写十六进制"); return `maintenance/cache-plans/${id}.json`; };
export const approvalHash = (record: CachePlanRecord, review: Omit<CachePlanRecord["reviews"][number], "approvalHash">): string =>
  hash(JSON.stringify([record.planHash, record.reviews, review]));

/**
 * 严格复核计划路径、摘要和全部审核链，不能从客户端自报 approved 获得授权。
 * @param raw 有界存储读取后的 JSON 值。
 * @returns 完整计划记录；摘要不能被自动重绑。
 * @throws 版本、重复路径、目标范围、计划或审核摘要不符时拒绝。
 */
export function parseCachePlanRecord(raw: unknown): CachePlanRecord {
  const value = object(raw, ["version", "plan", "planHash", "reviews"]);
  const plan = object(value.plan, ["version", "id", "projectId", "operationKind", "createdAt", "snapshotHash", "closureHash", "items"]);
  if (value.version !== 1 || plan.version !== 1 || !digest(plan.id, 32) || typeof plan.projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(plan.projectId) || plan.operationKind !== "cache-quarantine" || !date(plan.createdAt) ||
    !digest(plan.snapshotHash) || !digest(plan.closureHash) || !Array.isArray(plan.items) || !plan.items.length || plan.items.length > 1000 ||
    value.planHash !== hash(JSON.stringify(plan)) || !Array.isArray(value.reviews) || value.reviews.length > 100) throw new Error("缓存计划版本、身份或摘要无效");
  const paths = new Set<string>();
  for (const rawItem of plan.items) {
    const item = object(rawItem, ["sourceRelative", "targetRelative", "sourceHash", "bytes", "manifestPath", "manifestHash", "reason"]);
    if (typeof item.sourceRelative !== "string" || !VECTOR_CACHE_PATH.test(item.sourceRelative) || paths.has(item.sourceRelative) ||
      item.targetRelative !== `maintenance/quarantine/${plan.id}/files/${item.sourceRelative}` || !digest(item.sourceHash) ||
      !Number.isSafeInteger(item.bytes) || (item.bytes as number) < 1 || (item.bytes as number) > 1000000 ||
      typeof item.manifestPath !== "string" || !/^rag\/cache-manifests\/[a-f0-9]{64}\.json$/.test(item.manifestPath) ||
      !digest(item.manifestHash) || item.reason !== "managed-unreferenced-rebuildable") throw new Error("缓存计划文件清单无效");
    paths.add(item.sourceRelative);
  }
  const record = { version: 1, plan, planHash: value.planHash, reviews: [] } as unknown as CachePlanRecord;
  for (const rawReview of value.reviews) {
    const review = object(rawReview, ["decision", "note", "reviewedAt", "approvalHash"]);
    if ((review.decision !== "approved" && review.decision !== "rejected") || typeof review.note !== "string" || !review.note.trim() ||
      review.note.length > 2000 || !date(review.reviewedAt)) throw new Error("缓存审核记录无效");
    const { approvalHash: saved, ...body } = review;
    if (saved !== approvalHash(record, body as Omit<CachePlanRecord["reviews"][number], "approvalHash">)) throw new Error("缓存审核摘要或历史链不符");
    record.reviews.push(review as unknown as CachePlanRecord["reviews"][number]);
  }
  return value as unknown as CachePlanRecord;
}
