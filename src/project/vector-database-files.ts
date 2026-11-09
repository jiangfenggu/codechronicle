/** SQLite 主库和 sidecar 的只读文件绑定；所有摘要分块计算，禁止链接和超预算读取。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { isWithin, safeJoin } from "./paths";
import { assertCacheRoot } from "./cache-storage";

/** 普通检索只检查连接目标边界，不每次全库计算摘要；完整摘要留给显式维护和备份。 */
export function assertVectorFileBoundaries(root: string): void {
  assertCacheRoot(root);
  for (const relative of ["rag/vectors.sqlite", "rag/vectors.sqlite-wal", "rag/vectors.sqlite-shm"]) {
    try {
      const stat = fs.lstatSync(safeJoin(root, relative));
      if (!stat.isFile() || stat.nlink !== 1) throw new Error("向量数据库拒绝链接或非普通文件");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

/** 同时核对打开的句柄和路径，防止读取期间路径被替换但旧句柄仍可读。 */
export function vectorFile(root: string, relative: string, maxBytes: number) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new Error("SQLite 文件读取预算无效");
  assertCacheRoot(root);
  const target = safeJoin(root, relative), before = fs.lstatSync(target, { bigint: true });
  const same = (stat: fs.BigIntStats) => stat.isFile() && stat.nlink === 1n && stat.dev === before.dev && stat.ino === before.ino &&
    stat.size === before.size && stat.mtimeNs === before.mtimeNs && stat.ctimeNs === before.ctimeNs;
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxBytes)) throw new Error("SQLite 文件类型或容量无效");
  const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!same(fs.fstatSync(fd, { bigint: true }))) throw new Error("SQLite 文件身份变化");
    const digest = createHash("sha256"), buffer = Buffer.alloc(65536); let offset = 0;
    while (offset < Number(before.size)) {
      const count = fs.readSync(fd, buffer, 0, Math.min(buffer.length, Number(before.size) - offset), null);
      if (!count) throw new Error("SQLite 文件读取提前结束");
      digest.update(buffer.subarray(0, count)); offset += count;
    }
    if (!same(fs.fstatSync(fd, { bigint: true })) || !same(fs.lstatSync(safeJoin(root, relative), { bigint: true }))) throw new Error("SQLite 读取期间变化");
    return { bytes: Number(before.size), sha256: digest.digest("hex"), device: String(before.dev), inode: String(before.ino), mtimeNs: String(before.mtimeNs), nlink: 1 };
  } finally { fs.closeSync(fd); }
}

/** SHM 是易变协调区，只检查其文件边界与大小，不把 reader mark 当作持久数据摘要。 */
export function vectorFiles(root: string, maxBytes: number) {
  const main = vectorFile(root, "rag/vectors.sqlite", maxBytes);
  const side = (suffix: "wal" | "shm") => {
    try {
      const file = vectorFile(root, `rag/vectors.sqlite-${suffix}`, maxBytes - main.bytes);
      return { exists: true, bytes: file.bytes, sha256: suffix === "shm" ? null : file.sha256 };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, bytes: 0, sha256: null };
      throw error;
    }
  };
  const wal = side("wal"), shm = side("shm");
  if (main.bytes + wal.bytes + shm.bytes > maxBytes) throw new Error("SQLite 主库与 sidecar 总容量超限");
  return { path: "rag/vectors.sqlite" as const, ...main, wal, shm };
}

/** 原生主库/WAL 一致性比较；SHM 可因只读连接改变，不作为资料版本。 */
export function sameVectorFiles(left: ReturnType<typeof vectorFiles>, right: ReturnType<typeof vectorFiles>): boolean {
  return ["bytes", "sha256", "device", "inode", "mtimeNs", "nlink"].every(key => left[key as keyof typeof left] === right[key as keyof typeof right]) &&
    JSON.stringify(left.wal) === JSON.stringify(right.wal);
}

/**
 * 为只读 SQLite 连接选择输入。没有已提交 WAL 时使用独占临时副本，避免 SQLite 在原位置
 * 创建 SHM/空 WAL；有 WAL 时必须读取真实事务快照，不能复制主文件后忽略 WAL。
 * @returns copied=true 时调用者可在副本上改 journal_mode，并在关闭后移除该单个临时文件。
 */
export function prepareVectorRead(root: string, scratch: string, maxBytes: number) {
  assertCacheRoot(scratch);
  if (isWithin(root, scratch) || isWithin(scratch, root)) throw new Error("SQLite 检查临时目录必须独立");
  const files = vectorFiles(root, maxBytes), original = safeJoin(root, "rag/vectors.sqlite");
  if (files.wal.bytes > 0) {
    if (!files.shm.exists) throw new Error("wal-recovery-required");
    return { files, file: original, copied: false };
  }
  const copy = path.join(scratch, "inspection.sqlite");
  fs.copyFileSync(original, copy, fs.constants.COPYFILE_EXCL);
  if (vectorFile(scratch, "inspection.sqlite", maxBytes).sha256 !== files.sha256 || !sameVectorFiles(files, vectorFiles(root, maxBytes))) throw new Error("SQLite 副本复制期间变化");
  return { files, file: copy, copied: true };
}
