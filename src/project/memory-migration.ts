/**
 * K/X 账本的显式 v1 → v2 迁移用例。
 *
 * 预览只读取账本；正式应用先核对预览的原字节哈希，保存可恢复备份，再替换一个账本。
 * 不扫描源码、不调用模型、不创建项目身份，也不改变审核决定或将文字条件转换为规则。
 * Java 对照：这是组合 Repository 校验、协作锁和文件备份的应用服务，不能代替跨文件事务。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { projectIdentity } from "./identity";
import { atomicWrite, hash, safeJoin, validateOutput, withProjectLock } from "./paths";
import type { ProjectConfig } from "./types";

/** 每次只处理一种权威账本，不能通过一次命令假装跨 K/X 原子提交。 */
export type MemoryMigrationKind = "knowledge" | "experience";

/** 正式应用所需参数；expectedHash 绑定预览时原文件的精确字节。 */
export interface MemoryMigrationOptions {
  /** 缺省为 false，仅预览；不会因为其他记忆开关开启而自动迁移。 */
  apply?: boolean;
  /** 64 位小写 SHA-256；v1 正式应用必需，已是 v2 时可省略。 */
  expectedHash?: string;
}

/** CLI 可序列化的迁移回执；备份和清单仅在实际应用后存在。 */
export interface MemoryMigrationResult {
  /** 本次处理的单一账本。 */
  kind: MemoryMigrationKind;
  /** 预览、已提交或原本就是 v2；清单失败不能伪装为尚未提交。 */
  status: "preview" | "applied" | "already-v2";
  /** 当前原文件的字节哈希，而非 JSON 规范化摘要。 */
  sourceHash: string;
  /** 预览目标或已提交 v2 文件的字节哈希。 */
  targetHash: string;
  /** 保留的历史修订数量；迁移不追加审核修订。 */
  revisions: number;
  /** 原字节备份的绝对路径；不能用它覆盖迁移之后新增的修订。 */
  backupPath?: string;
  /** 记录版本、哈希、项目身份及提交状态的清单绝对路径。 */
  manifestPath?: string;
  /** 实际提交后清单是否成功落盘；incomplete 时原备份与账本仍保留。 */
  manifestStatus?: "complete" | "incomplete";
  /** 已提交但清单更新失败时给操作者的明确说明，不回显底层错误正文。 */
  warning?: string;
}

/**
 * 检查输出路径及全部已有祖先，避免输出根本身的 junction 绕过 safeJoin 的相对段检查。
 * @param target 待访问的绝对或相对路径。
 * @returns 无返回值；不创建目录，不跟随符号链接。
 * @throws 已有任一级是符号链接或无法安全检查时抛错。
 */
function assertUnlinkedPath(target: string): void {
  let current = path.resolve(target);
  for (;;) {
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error("迁移路径包含符号链接，已拒绝访问");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/**
 * 读取有界普通文件并复核字节，缺失账本不能解释为空账本。
 * @param file 已验证位于输出目录内的账本路径。
 * @returns 原文件 Buffer，保留空白和换行供精确备份。
 * @throws 非普通文件、链接、超限、非法 UTF-8 或读取期间变化时抛错。
 */
function readLedgerBytes(file: string): Buffer {
  assertUnlinkedPath(file);
  const before = fs.lstatSync(file);
  if (!before.isFile() || before.size > 8000000) throw new Error("迁移账本必须是存在且不超过 8 MB 的普通文件");
  const bytes = fs.readFileSync(file);
  const after = fs.lstatSync(file);
  if (!after.isFile() || bytes.length > 8000000 || before.dev !== after.dev || before.ino !== after.ino ||
      before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error("账本在读取期间变化，请重新预览");
  }
  if (!Buffer.from(bytes.toString("utf8"), "utf8").equals(bytes)) throw new Error("迁移账本不是有效 UTF-8");
  return bytes;
}

/**
 * 在项目锁内预览或迁移指定账本，所有格式与容量检查都先于备份和替换。
 * @param cfg 已解析的项目配置；输出必须与源码目录分离。
 * @param kind knowledge 或 experience，仅处理选定文件。
 * @param options 默认预览；应用 v1 时需给出匹配的 expectedHash。
 * @returns 原字节摘要、目标摘要和实际应用后的恢复材料路径。
 * @throws 参数非法、身份不符、账本损坏、预览过期、容量不足或 I/O 失败时抛错。
 * @remarks 只锁定输出目录，不建立索引。备份成功后若提交失败，原账本保持原状；清单保留失败状态。
 */
export async function migrateMemory(cfg: ProjectConfig, kind: MemoryMigrationKind,
  options: MemoryMigrationOptions = {}): Promise<MemoryMigrationResult> {
  if (!["knowledge", "experience"].includes(kind) || !options || typeof options !== "object" || Array.isArray(options) ||
      Object.keys(options).some((key) => !["apply", "expectedHash"].includes(key)) ||
      (options.apply !== undefined && typeof options.apply !== "boolean") ||
      (options.expectedHash !== undefined && (typeof options.expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(options.expectedHash)))) {
    throw new Error("迁移需要有效的账本种类、apply 开关及原字节 SHA-256");
  }
  assertUnlinkedPath(cfg.output);
  validateOutput(cfg.root, cfg.output);
  const relative = kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json";
  const file = safeJoin(cfg.output, relative);
  // 锁会创建输出目录，因此先确认账本存在，缺失时保持整个输出目录不变。
  readLedgerBytes(file);
  return withProjectLock(cfg.output, async () => {
    const source = readLedgerBytes(file);
    const sourceHash = hash(source);
    const project = projectIdentity(cfg);
    let parsed: unknown;
    try { parsed = JSON.parse(source.toString("utf8")); }
    catch { throw new Error("迁移账本不是有效 JSON；原文件未修改"); }
    const ledger = kind === "knowledge" ? parseKnowledgeLedger(parsed) : parseExperienceLedger(parsed, project);
    if (options.expectedHash !== undefined && options.expectedHash !== sourceHash) {
      throw new Error("账本与预览哈希不符，请重新预览后迁移");
    }
    if (ledger.version === 3) throw new Error("memory-migrate仅处理v1→v2，不能降级已是v3的账本");
    if (ledger.version === 2) return { kind, status: "already-v2", sourceHash, targetHash: sourceHash, revisions: ledger.revisions.length };
    if (options.apply && options.expectedHash === undefined) throw new Error("正式迁移需要 --expected-hash 指定预览的 sourceHash");

    // 展开是浅拷贝：历史正文、决定、ID、锚点全部原样保留，仅增加生命周期默认值。
    const migrated = { ...ledger, version: 2 as const,
      revisions: ledger.revisions.map((revision) => ({ ...revision, lifecycle: "active" as const })), appliedOperations: [] };
    const target = JSON.stringify(migrated, null, 2);
    if (Buffer.byteLength(target) > 8000000) throw new Error("迁移后账本超过 8 MB，已停止；原文件未修改");
    if (kind === "knowledge") parseKnowledgeLedger(JSON.parse(target));
    else parseExperienceLedger(JSON.parse(target), project);
    const result: MemoryMigrationResult = { kind, status: "preview", sourceHash, targetHash: hash(target), revisions: ledger.revisions.length };
    if (!options.apply) return result;

    const directory = `knowledge/migrations/${randomUUID()}`;
    const backupPath = safeJoin(cfg.output, `${directory}/${kind}-v1.json`);
    const manifestPath = safeJoin(cfg.output, `${directory}/manifest.json`);
    const manifest = { version: 1, kind, projectId: project, fromVersion: 1, toVersion: 2,
      sourceHash, targetHash: result.targetHash, revisions: result.revisions, backup: `${kind}-v1.json`,
      startedAt: new Date().toISOString(), status: "prepared", finishedAt: "" };
    assertUnlinkedPath(backupPath);
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    assertUnlinkedPath(backupPath);
    fs.writeFileSync(backupPath, source, { flag: "wx" });
    if (!fs.readFileSync(backupPath).equals(source)) throw new Error("迁移备份校验失败；原账本未修改");
    const preparedManifest = JSON.stringify(manifest, null, 2);
    assertUnlinkedPath(manifestPath);
    atomicWrite(manifestPath, preparedManifest);
    try {
      // 备份期间其他非协作写入也可能改变源文件，最后再验证一次，不覆盖更新后的账本。
      if (hash(readLedgerBytes(file)) !== sourceHash || projectIdentity(cfg) !== project) {
        throw new Error("账本或项目身份在备份期间变化，请重新预览");
      }
      if (!readLedgerBytes(backupPath).equals(source) || readLedgerBytes(manifestPath).toString("utf8") !== preparedManifest) {
        throw new Error("迁移恢复材料在提交前变化；原账本未修改");
      }
      assertUnlinkedPath(file);
      atomicWrite(file, target);
      manifest.status = "applied";
      manifest.finishedAt = new Date().toISOString();
      assertUnlinkedPath(manifestPath);
      atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
      return { ...result, status: "applied", backupPath, manifestPath, manifestStatus: "complete" };
    } catch (error) {
      // 清单是派生状态：提交后清单失败不能回滚用户账本，恢复依据是原字节/目标字节哈希。
      let currentHash: string | undefined;
      try { currentHash = hash(readLedgerBytes(file)); } catch { /* 无法核验时保持未知，不以另一异常掩盖原错。 */ }
      const committed = currentHash === result.targetHash;
      manifest.status = committed ? "applied" : currentHash === sourceHash ? "failed-before-commit" : "commit-state-unknown";
      manifest.finishedAt = new Date().toISOString();
      let manifestComplete = false;
      try {
        // 错误处理同样是写入路径：恢复目录被替换为链接时只能保留异常，不能跟随它更新清单。
        assertUnlinkedPath(manifestPath);
        atomicWrite(manifestPath, JSON.stringify(manifest, null, 2));
        manifestComplete = true;
      } catch { /* 保留已有备份及 prepared 清单，提交结果不依赖派生清单可写。 */ }
      if (committed) return { ...result, status: "applied", backupPath, manifestPath,
        manifestStatus: manifestComplete ? "complete" : "incomplete",
        ...(manifestComplete ? {} : { warning: "账本已迁移到 v2，但完成清单未能更新；原字节备份已保留，请核对 sourceHash 和 targetHash 后处理清单" }) };
      if (currentHash !== sourceHash) {
        throw new Error("迁移提交状态无法复核；备份与清单已保留，请核对账本及原字节哈希后再操作", { cause: error });
      }
      throw error;
    }
  });
}
