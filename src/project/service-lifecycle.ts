/**
 * 服务启动与离线维护共用的短生命周期门。
 * 服务先占门再建立长效 service lock；备份持门并检查 service lock，避免“检查完服务停了，服务恰好启动”的竞态。
 */
import * as fs from "node:fs";
import { acquireLock } from "./lock";
import { safeJoin } from "./paths";
import { assertCacheRoot } from "./cache-storage";

/** 调用者负责在 finally 释放；已有活动门不会按时间强抢。 */
export function acquireServiceTransition(output: string): () => void {
  assertCacheRoot(output); fs.mkdirSync(output, { recursive: true });
  return acquireLock(safeJoin(output, ".service-transition.lock"));
}

/** 只读检查服务必须停止；不能把存在但无法确认的旧锁当作服务已停止。 */
export function assertServiceStopped(output: string): void {
  for (const relative of ["service-jobs/.service.lock", "service-jobs/.service.lock.recovery"]) {
    try { fs.lstatSync(safeJoin(output, relative)); throw new Error("备份或存储维护需要先停止项目服务并核对旧锁"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
