/** E 缓存存储边界；Java 对照：只读 Repository，所有读写都拒绝链接与输出边界绕过。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, hash, relativePath, safeJoin } from "./paths";
import { assertWritableStorage } from "./storage-compatibility";

/**
 * 核对输出目录及其所有已存在祖先，不能让输出根本身是 junction。
 * @param root 项目输出绝对路径。
 * @returns 验收后无返回值，不创建目录。
 * @throws 链接或非目录祖先时拒绝；缺失目录保留给显式写入入口创建。
 */
export function assertCacheRoot(root: string): void {
  let current = path.resolve(root);
  for (;;) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("缓存维护拒绝链接或非目录输出祖先");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current); if (parent === current) break; current = parent;
  }
}

/**
 * 有界读取普通文件并核对前后身份、容量和祖先。
 * @param root 输出根，不允许任何祖先链接。
 * @param relative 明确的可移植相对路径。
 * @param maxBytes 本次单文件剩余预算。
 * @returns 原字节及 SHA-256；不按字符串宽度估算字节。
 * @throws 链接、非普通文件、文件变动、超限或读取失败时拒绝。
 */
export function readCacheFile(root: string, relative: string, maxBytes: number): { bytes: Buffer; hash: string } {
  assertCacheRoot(root);
  const target = safeJoin(root, relative), before = fs.lstatSync(target);
  if (!before.isFile() || before.isSymbolicLink() || before.size > maxBytes) throw new Error(`缓存维护文件类型或容量无效: ${relative}`);
  const fd = fs.openSync(target, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size) throw new Error("缓存文件身份已变化");
    const bytes = Buffer.alloc(stat.size + 1); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, null); if (!count) break; offset += count; }
    const after = fs.fstatSync(fd), live = fs.lstatSync(safeJoin(root, relative));
    assertCacheRoot(root);
    if (offset !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs ||
      live.isSymbolicLink() || live.dev !== stat.dev || live.ino !== stat.ino || live.size !== stat.size || live.mtimeMs !== stat.mtimeMs) {
      throw new Error("缓存文件在读取期间变化");
    }
    const result = bytes.subarray(0, offset); return { bytes: result, hash: hash(result) };
  } finally { fs.closeSync(fd); }
}

/**
 * 在明确的派生材料路径原子写入，不覆盖链接、目录或超限文件。
 * @param root 已验收输出根。
 * @param relative 生产器固定构造的相对路径，不是用户通配符。
 * @param text 完整待写 JSON。
 * @returns 无返回值；失败保留已有文件。
 * @throws 路径、容量或写入错误时拒绝。
 */
export function writeCacheFile(root: string, relative: string, text: string): void {
  assertWritableStorage(root);
  assertCacheRoot(root); relativePath(relative);
  if (!/^(rag\/(vectors|cache-manifests)\/|maintenance\/cache-plans\/)/.test(relative) || Buffer.byteLength(text) > 1000000) {
    throw new Error("缓存写入位置或容量无效");
  }
  const target = safeJoin(root, relative);
  if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) throw new Error("缓存目标不是普通文件");
  atomicWrite(target, text);
}

/**
 * 有界枚举输出材料，记录链接且不跟随，排除本模块自己的计划与隔离存储。
 * @param root 只读输出根。
 * @param maxFiles 含目录的枚举上限，防止空目录树规避预算。
 * @returns 文件／链接清单；缺失输出返回空数组。
 * @throws 目录类型、越界或枚举预算不足时拒绝。
 */
export function cacheInventory(root: string, maxFiles: number): { path: string; kind: "file" | "invalid" | "protected" }[] {
  assertCacheRoot(root); if (!fs.existsSync(root)) return [];
  const result: { path: string; kind: "file" | "invalid" | "protected" }[] = []; let count = 0;
  const pending = [""];
  while (pending.length) {
    const rel = pending.pop()!, directory = rel ? safeJoin(root, rel) : root;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (++count > maxFiles) throw new Error("缓存目录枚举预算耗尽");
      const file = rel ? `${rel}/${entry.name}` : entry.name;
      if (file === ".project.lock" || file === ".vector-database.lock" || file === ".vector-database.lock.recovery" || file === "maintenance/cache-plans" || file === "maintenance/quarantine" || file === "maintenance/cache-web") continue;
      // 独立验证副本含 Git 私有存储；它整体受保护且不属于原生缓存引用格式，不进入其二进制内容。
      if (entry.name.toLowerCase() === ".git") { result.push({ path: file, kind: "protected" }); continue; }
      relativePath(file);
      if (entry.isSymbolicLink()) result.push({ path: file, kind: "invalid" });
      else if (entry.isDirectory()) pending.push(file);
      else result.push({ path: file, kind: entry.isFile() ? "file" : "invalid" });
    }
  }
  return result.sort((a, b) => a.path.localeCompare(b.path));
}
