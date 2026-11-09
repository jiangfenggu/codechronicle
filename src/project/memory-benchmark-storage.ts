/**
 * E4b 资料与计划的有界文件边界。Java 对照：只读 Repository 和独占写入器。
 * 所有路径来自显式本地参数；拒绝链接、别名、未知目录及读取变化，不执行资料中的代码。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { hash, safeJoin } from "./paths";
import type { BenchmarkFile } from "./memory-benchmark-types";

export const BENCHMARK_MAX_BYTES = 8000000;
export const BENCHMARK_MAX_FILES = 1024;

/**
 * 用固定二进制顺序排序路径，避免系统语言环境使同一资料产生不同摘要。
 * @param left 左值。
 * @param right 右值。
 * @returns 与 locale 无关的排序结果。
 */
export function benchmarkOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * 枚举有界目录树；目录也计数并进入快照，空目录不能规避预算或变化检查。
 * @param root 显式资料或计划根。
 * @param maxEntries 文件与目录共同容量；默认保持 R1 的 1024 项上限。
 * @param allowHardlink 仅内部运行检查用于核验 E3 中断双路径；默认拒绝一切硬链接。
 * @returns 排序后的文件和目录名，不读取正文。
 * @throws 链接、非普通文件、大小写别名、非法路径或枚举超限时拒绝。
 */
export function benchmarkInventory(root: string, maxEntries = BENCHMARK_MAX_FILES,
  allowHardlink?: (relative: string) => boolean): { files: string[]; directories: string[] } {
  return inventory(root, maxEntries, allowHardlink, false);
}

/**
 * 应用代码与评测资料采用独立预算。dist/parsers是带hash的历史工具构建缓存，
 * 固定助手源码由memoryBenchmarkProtocol另行绑定，不能因多次显式构建耗尽资料包容量。
 * 不向CLI/资料配置开放跳过规则；普通benchmarkInventory仍完整扫描且缺省1024项。
 */
export function benchmarkApplicationInventory(root: string, compiled: boolean) {
  return inventory(root, 4096, undefined, compiled);
}

function inventory(root: string, maxEntries: number, allowHardlink: ((relative: string) => boolean) | undefined,
  skipInstalledParsers: boolean): { files: string[]; directories: string[] } {
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || maxEntries > 100000) throw new Error("E4b 枚举预算无效");
  assertCacheRoot(root);
  if (!fs.lstatSync(root).isDirectory()) throw new Error("E4b 资料目录无效");
  const files: string[] = [], directories: string[] = [], pending = [""];
  const aliases = new Set<string>();
  let count = 0;
  while (pending.length) {
    const relative = pending.pop()!;
    const directory = relative ? safeJoin(root, relative) : root;
    // opendir 逐项读取；readdir 一次性加载巨大目录会在预算检查前耗尽内存。
    const handle = fs.opendirSync(directory);
    try {
      for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
        if (++count > maxEntries) throw new Error("E4b 目录扫描预算耗尽");
        const file = relative ? `${relative}/${entry.name}` : entry.name;
        if (aliases.has(file.toLowerCase())) throw new Error("E4b 路径存在大小写别名");
        aliases.add(file.toLowerCase());
        const stat = fs.lstatSync(safeJoin(root, file));
        if (stat.isSymbolicLink()) throw new Error("E4b 资料拒绝链接");
        // 先核目录本身的边界，不能通过parsers目录链接指向包外。仅应用编译产物入口可以跳过内部缓存。
        if (stat.isDirectory()) { if (skipInstalledParsers && file === "parsers") continue; directories.push(file); pending.push(file); }
        else if (stat.isFile()) {
          if (stat.nlink > 1 && !allowHardlink?.(file)) throw new Error("E4b 资料拒绝硬链接别名");
          files.push(file);
        }
        else throw new Error("E4b 资料拒绝非普通文件");
      }
    } finally { handle.closeSync(); }
  }
  return { files: files.sort(benchmarkOrder), directories: directories.sort(benchmarkOrder) };
}

/**
 * 将完整清单与允许文件及其必要父目录比较，额外空目录也不能藏在包内。
 * @param inventory 已枚举快照。
 * @param files 必须存在的文件。
 * @param optionalDirectories 唯一允许独立存在的空目录，例如草稿的 sources。
 * @throws 多余、缺失或未知路径时拒绝。
 */
export function assertBenchmarkInventory(inventory: ReturnType<typeof benchmarkInventory>, files: string[], optionalDirectories: string[] = []): void {
  const required = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i++) required.add(parts.slice(0, i).join("/"));
  }
  if (JSON.stringify(inventory.files) !== JSON.stringify([...files].sort(benchmarkOrder)) ||
    [...required].some(directory => !inventory.directories.includes(directory)) ||
    inventory.directories.some(directory => !required.has(directory) && !optionalDirectories.includes(directory))) {
    throw new Error("E4b 资料包含未知或缺失文件／目录");
  }
}

/**
 * 解码严格 UTF-8，不替换非法字节；JSON 错误不回显输入内容，避免泄漏资料片段。
 * @param bytes 原始字节。
 * @returns 无损文本；BOM 保留为字符，由上层明确处理。
 * @throws 非法 UTF-8 时返回固定诊断。
 */
export function benchmarkUtf8(bytes: Buffer): string {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw new Error("E4b 资料不是合法 UTF-8"); }
}

/** 解析受限 JSON；仅允许开头一个 UTF-8 BOM，不把解析器的原文片段写进日志。 */
export function benchmarkJson(bytes: Buffer): unknown {
  try { return JSON.parse(benchmarkUtf8(bytes).replace(/^\uFEFF/, "")); }
  catch { throw new Error("E4b JSON 或 UTF-8 无效，请检查资料格式"); }
}

/**
 * 复核所有已读取字节及目录清单，供资料检查和封存后发布前使用。
 * @param root 受检目录。
 * @param files 原字节快照。
 * @param inventory 原目录清单。
 * @throws 任何来源或目录变化时拒绝；不重绑旧摘要。
 */
export function verifyBenchmarkSnapshot(root: string, files: BenchmarkFile[], inventory: ReturnType<typeof benchmarkInventory>): void {
  for (const file of files) {
    if (readCacheFile(root, file.path, file.bytes.length).hash !== file.sha256) {
      throw new Error("E4b 资料在核对期间变化");
    }
  }
  if (JSON.stringify(benchmarkInventory(root)) !== JSON.stringify(inventory)) throw new Error("E4b 目录在核对期间变化");
}

/**
 * 独占写入制品。先核对全部祖先，再创建目录，避免递归创建沿链接写到包外。
 * @param root 明确的新输出根。
 * @param relative 可移植相对路径。
 * @param value 完整原始字节或 UTF-8 文本。
 * @throws 已存在目标、链接、路径错误或容量超限时拒绝；不会覆盖已有文件。
 */
export function writeBenchmarkFile(root: string, relative: string, value: Buffer | string): void {
  assertCacheRoot(root);
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  if (bytes.length > BENCHMARK_MAX_BYTES) throw new Error("E4b 制品容量超限");
  let target = safeJoin(root, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  assertCacheRoot(root);
  target = safeJoin(root, relative);
  const fd = fs.openSync(target, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  if (readCacheFile(root, relative, bytes.length).hash !== hash(bytes)) throw new Error("E4b 写入制品复核失败");
}

/**
 * 独占创建新目录；可创建缺失的普通父目录，但不复用任何已有输出。
 * @param root 新输出路径。
 * @throws 已存在、链接或非目录祖先时拒绝。
 */
export function createBenchmarkDirectory(root: string): void {
  assertCacheRoot(root);
  fs.mkdirSync(path.dirname(path.resolve(root)), { recursive: true });
  assertCacheRoot(root);
  fs.mkdirSync(root);
}
