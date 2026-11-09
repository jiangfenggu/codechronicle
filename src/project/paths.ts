import * as fs from "node:fs";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { acquireLock } from "./lock";
import { assertWritableStorage } from "./storage-compatibility";

export const hash = (text: string | Buffer): string => createHash("sha256").update(text).digest("hex");

export function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

/** Resolve existing parents too: an output symlink must not bypass the source boundary. */
export function realLocation(target: string): string {
  const abs = path.resolve(target);
  if (fs.existsSync(abs)) return fs.realpathSync.native(abs);
  const parent = path.dirname(abs);
  if (parent === abs) throw new Error(`无法解析路径 ${abs}`);
  return path.join(realLocation(parent), path.basename(abs));
}

export function validateOutput(root: string, output: string): void {
  const source = realLocation(root);
  const dest = realLocation(output);
  if (isWithin(source, dest) || isWithin(dest, source)) {
    throw new Error("输出目录必须与源目录分离，不能互相包含");
  }
}

/** Portable paths: also reject Windows ADS, devices, case aliases and metadata paths. */
export function relativePath(value: string): string {
  if (!value || /[\\:\x00-\x1f<>"|?*]/.test(value) || path.posix.isAbsolute(value)) {
    throw new Error(`不安全的相对路径: ${value}`);
  }
  const parts = value.split("/");
  if (parts.some((p) => !p || p === "." || p === ".." || /[. ]$/.test(p) ||
    /^\.git$/i.test(p) || /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(p))) {
    throw new Error(`不安全的路径段: ${value}`);
  }
  return value;
}

export function safeJoin(root: string, rel: string): string {
  relativePath(rel);
  const abs = path.resolve(root, ...rel.split("/"));
  if (!isWithin(path.resolve(root), abs)) throw new Error(`路径越界: ${rel}`);
  let current = path.resolve(root);
  for (const part of rel.split("/")) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error(`拒绝符号链接: ${rel}`);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  return abs;
}

export function atomicWrite(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try { fs.renameSync(tmp, file); }
  finally { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); }
}

/** Never steal a lock based on age; a large index/model call may still be alive. */
export async function withProjectLock<T>(output: string, action: () => Promise<T>): Promise<T> {
  // 先读兼容标记再创建目录或锁。锁只解决并发，不授予旧程序写入新格式的权限。
  assertWritableStorage(output);
  fs.mkdirSync(output, { recursive: true });
  const file = path.join(output, ".project.lock");
  let release: () => void;
  try { release = acquireLock(file); }
  catch { throw new Error(`项目正被其他任务使用；若进程已退出，请检查并删除 ${file}`); }
  try {
    assertWritableStorage(output);
    return await action();
  } finally {
    release();
  }
}
