/**
 * 整理命令只读已建立的索引，避免通用建库流程追加真实工程事件。
 * Java 对照：读取快照的应用层适配器；索引过期时要求操作者先执行 index。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { assertIndexedBaseline } from "./baseline";
import type { ProjectConfig, ProjectIndex } from "./types";

/**
 * 有界读取现存索引并复核当前源码，不创建身份、索引或事件。
 * @param cfg 已规范化项目配置。
 * @param options 列表可关闭实时复核，由应用服务显示 obsolete；计划及审核使用默认严格复核。
 * @returns 已验收的现存索引；默认要求当前源码一致。
 * @throws 索引缺失、超过64MB、非普通文件、任何祖先是链接或基线已变时抛错。
 */
export async function loadMaintenanceIndex(cfg: ProjectConfig, options: { verifyLive?: boolean } = {}): Promise<ProjectIndex> {
  const target = path.join(cfg.output, "index.json");
  let current = path.resolve(target);
  for (;;) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("记忆整理拒绝链接索引路径");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  let index: ProjectIndex;
  try {
    const fd = fs.openSync(target, "r");
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 64000000) throw new Error("invalid index size/type");
      const buffer = Buffer.alloc(stat.size + 1);
      let bytes = 0;
      while (bytes < buffer.length) {
        const count = fs.readSync(fd, buffer, bytes, buffer.length - bytes, null);
        if (!count) break;
        bytes += count;
      }
      if (bytes > stat.size) throw new Error("index changed while reading");
      index = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytes))) as ProjectIndex;
    } finally { fs.closeSync(fd); }
    if (!index || index.version !== 1 || !Array.isArray(index.files) || !Array.isArray(index.repositories) || !index.inventory) throw new Error("invalid index");
  } catch { throw new Error("记忆整理需要有效的已有索引，请先执行 index"); }
  if (options.verifyLive !== false) await assertIndexedBaseline(index, cfg);
  return index;
}
