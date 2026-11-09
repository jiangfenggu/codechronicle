import { assertCandidateImportsPreserved } from "./candidate-import-record";
/**
 * 记忆整理的单账本提交 Repository 与派生恢复。
 * Java 对照：调用方持有一次项目锁；此模块同步准备备份、校验并原子替换一个文件。
 * prepared/result 是恢复材料，只有账本中的 AppliedOperation 可以证明已经提交。
 */
import * as fs from "node:fs";
import { assertWritableStorage } from "./storage-compatibility";
import * as path from "node:path";
import { parseKnowledgeLedger, loadKnowledgeLedger, domainFingerprint, type KnowledgeLedger } from "./domain-store";
import { parseExperienceLedger, loadExperiences, type ExperienceLedger } from "./experience-store";
import { loadEvents } from "./events";
import { projectIdentity } from "./identity";
import { memoryRecord } from "./memory-ledger";
import { atomicWrite, hash, safeJoin, validateOutput } from "./paths";
import { assertIndexedBaseline, curatedFingerprint, fingerprint } from "./baseline";
import { publishKnowledge } from "./knowledge";
import type { MaintenanceKind, MemoryAppliedOperation, ProjectConfig, ProjectIndex } from "./types";

/** 故障注入只供本地测试，不能由配置、CLI 或 HTTP 输入指定。 */
export type MaintenanceOperationFault = (point: "before-replace" | "after-replace" | "projection") => void;
/** 两种账本的判别由 kind 决定，运行时仍执行各自严格解析器。 */
export type MaintenanceLedger = KnowledgeLedger | ExperienceLedger;
/** 准备清单不可重绑；targetHash 固定首次编译结果，createdAt 用于替换前故障的确定性重试。 */
export interface MaintenancePrepared {
  version: 1;
  kind: MaintenanceKind;
  projectId: string;
  operation: MemoryAppliedOperation;
  sourceHash: string;
  targetHash: string;
  createdAt: string;
}

const MAX_LEDGER = 8000000;
const MAX_PREPARED = 1000000;
const MAX_OPERATIONS = 1000;
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const operationId = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{32}$/.test(v);
const timestamp = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) &&
  !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v;
const canonical = (value: unknown): string | undefined => JSON.stringify(value, (_key, item: unknown) =>
  memoryRecord(item) ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
const equal = (a: unknown, b: unknown): boolean => canonical(a) === canonical(b);

/** 只接收普通对象及完整白名单；接口的 TypeScript 类型不构成运行时授权。 */
function keys(value: unknown, allowed: readonly string[]): asserts value is Record<string, unknown> {
  if (!memoryRecord(value) || Object.keys(value).length !== allowed.length || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new Error("整理操作字段无效或不完整");
  }
}

/** 核对同一账本的完整输出引用，D 的新操作使用固定 M 引用和 32 位 ID。 */
export function validateMaintenanceOperation(value: unknown, kind: MaintenanceKind): asserts value is MemoryAppliedOperation {
  keys(value, ["operationId", "proposalRef", "planHash", "outputRevisions", "approvalHash"]);
  const prefix = kind === "knowledge" ? "K" : "X";
  if (!operationId(value.operationId) || typeof value.proposalRef !== "string" || !/^M:[a-f0-9]{32}:[1-9][0-9]{0,8}$/.test(value.proposalRef) ||
    !digest(value.planHash) || !digest(value.approvalHash) || !Array.isArray(value.outputRevisions) || !value.outputRevisions.length ||
    value.outputRevisions.length > 20 || value.outputRevisions.some((ref) => typeof ref !== "string" || !new RegExp(`^${prefix}:[a-f0-9]{24}:[1-9][0-9]{0,8}$`).test(ref)) ||
    new Set(value.outputRevisions).size !== value.outputRevisions.length) throw new Error("整理操作回执绑定无效");
}

/**
 * 检查目标与全部祖先；Windows junction 的 lstat 结果也是符号链接。
 * @throws 链接、非目录祖先或不能确认的文件系统状态时拒绝，不跟随链接创建文件。
 */
function assertPath(target: string): void {
  let current = path.resolve(target), first = true;
  for (;;) {
    try {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink() || (!first && !stat.isDirectory())) throw new Error("整理操作拒绝链接、目录联接或非目录祖先");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const parent = path.dirname(current);
    if (parent === current) return;
    current = parent; first = false;
  }
}

/** 有界读取并通过路径和文件描述符复核身份、大小及修改时间；只在确实缺失时返回 null。 */
function readBytes(file: string, maximum: number): Buffer | null {
  assertPath(file);
  let before: fs.Stats;
  try { before = fs.lstatSync(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  if (!before.isFile() || before.size > maximum) throw new Error("整理操作文件必须是有界普通文件");
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fs.fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size !== before.size || opened.mtimeMs !== before.mtimeMs) throw new Error("整理操作文件读取期间变化");
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const count = fs.readSync(descriptor, buffer, size, buffer.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(descriptor); assertPath(file);
    const current = fs.lstatSync(file);
    if (size !== before.size || !current.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeMs !== before.mtimeMs ||
      current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || current.mtimeMs !== before.mtimeMs) throw new Error("整理操作文件读取期间变化");
    const bytes = buffer.subarray(0, size);
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

/** 同时核验输出边界与已有稳定身份文件；只读访问不会初始化项目。 */
function identity(cfg: ProjectConfig): string {
  validateOutput(cfg.root, cfg.output); assertPath(cfg.output);
  readBytes(safeJoin(cfg.output, "knowledge/project-identity.json"), 4096);
  return projectIdentity(cfg);
}

/** 内存账本解析不进行写入；X 另外绑定稳定项目身份。 */
function parseLedger(cfg: ProjectConfig, kind: MaintenanceKind, value: unknown): MaintenanceLedger {
  const project = identity(cfg);
  return kind === "knowledge" ? parseKnowledgeLedger(value, project) : parseExperienceLedger(value, project);
}

/** 严格种类决定固定目标，不能让调用者传入任意账本路径。 */
function ledgerPath(cfg: ProjectConfig, kind: MaintenanceKind): string {
  if (kind !== "knowledge" && kind !== "experience") throw new Error("整理操作账本种类无效");
  identity(cfg);
  return safeJoin(cfg.output, kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json");
}

/**
 * 安全读取一个必须存在的权威账本，保留精确原字节。
 * @param cfg 项目配置；不会创建目录、身份或空账本。
 * @param kind 唯一目标账本。
 * @returns 原字节、SHA-256 和完整已校验的 v1/v2 账本。
 * @throws 缺失、损坏、非法编码、路径或容量时抛错；提交状态不明不能解释为尚未提交。
 */
export function readMaintenanceLedger(cfg: ProjectConfig, kind: MaintenanceKind): { bytes: Buffer; hash: string; ledger: MaintenanceLedger } {
  const bytes = readBytes(ledgerPath(cfg, kind), MAX_LEDGER);
  if (bytes === null) throw new Error("整理应用需要存在的权威账本；不会自动创建空账本");
  return { bytes, hash: hash(bytes), ledger: parseLedger(cfg, kind, JSON.parse(bytes.toString("utf8"))) };
}

/** 定位共享操作目录并有界检查每个名称，跨 K/X 重用 ID 仍指向同一目录。 */
function operationDirectory(cfg: ProjectConfig, id: string): string {
  if (!operationId(id)) throw new Error("整理 operationId 必须是 32 位小写十六进制");
  identity(cfg);
  const root = safeJoin(cfg.output, "knowledge/maintenance/operations"); assertPath(root);
  let handle: fs.Dir | undefined;
  try { handle = fs.opendirSync(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (handle) {
    let count = 0, present = false;
    try {
      for (;;) {
        const entry = handle.readSync(); if (!entry) break;
        if (++count > MAX_OPERATIONS || !operationId(entry.name)) throw new Error("整理操作目录名称或容量无效");
        const child = path.join(root, entry.name); assertPath(child);
        if (!fs.lstatSync(child).isDirectory()) throw new Error("整理操作目录包含非目录文件");
        if (entry.name === id) present = true;
      }
      if (!present && count >= MAX_OPERATIONS) throw new Error("整理操作目录已达到容量限制");
    } finally { handle.closeSync(); }
  }
  const directory = safeJoin(cfg.output, `knowledge/maintenance/operations/${id}`); assertPath(directory);
  let childHandle: fs.Dir;
  try { childHandle = fs.opendirSync(directory); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return directory; throw error; }
  try {
    let children = 0;
    for (;;) {
      const child = childHandle.readSync(); if (!child) break;
      if (++children > 3 || !["source-ledger.json", "prepared.json", "result.json"].includes(child.name)) throw new Error("整理操作恢复目录包含未知文件");
      const file = path.join(directory, child.name); assertPath(file);
      if (!fs.lstatSync(file).isFile()) throw new Error("整理操作恢复材料必须是普通文件");
    }
  } finally { childHandle.closeSync(); }
  return directory;
}

/** 严格解析准备清单，原始备份与 sourceHash 必须完全对应。 */
export function parseMaintenancePrepared(raw: unknown, projectId: string, kind: MaintenanceKind, id: string): MaintenancePrepared {
  keys(raw, ["version", "kind", "projectId", "operation", "sourceHash", "targetHash", "createdAt"]);
  if (raw.version !== 1 || raw.kind !== kind || raw.projectId !== projectId || !digest(raw.sourceHash) || !digest(raw.targetHash) || !timestamp(raw.createdAt)) throw new Error("整理 prepared 绑定损坏或与项目/账本不符");
  validateMaintenanceOperation(raw.operation, kind);
  if (raw.operation.operationId !== id) throw new Error("整理 prepared 操作标识不符");
  return raw as unknown as MaintenancePrepared;
}

/**
 * 读取已有 prepared，为替换前重试提供首次 createdAt。
 * @param cfg 项目输出及身份配置。
 * @param kind 原操作绑定的账本种类；跨种类重用 ID 会拒绝。
 * @param id 32 位小写十六进制 operationId。
 * @returns 完整已校验清单；没有 prepared 时返回 null，已有备份仍须安全可解析。
 * @throws 损坏、不匹配、非法路径或原字节摘要错误时拒绝，绝不覆盖旧恢复材料。
 */
export function readMaintenancePrepared(cfg: ProjectConfig, kind: MaintenanceKind, id: string): MaintenancePrepared | null {
  const directory = operationDirectory(cfg, id);
  const backup = readBytes(path.join(directory, "source-ledger.json"), MAX_LEDGER);
  const bytes = readBytes(path.join(directory, "prepared.json"), MAX_PREPARED);
  if (bytes === null) {
    if (backup !== null) parseLedger(cfg, kind, JSON.parse(backup.toString("utf8")));
    if (readBytes(path.join(directory, "result.json"), MAX_PREPARED) !== null) throw new Error("整理 result 缺少对应 prepared，提交状态需要核对");
    return null;
  }
  const prepared = parseMaintenancePrepared(JSON.parse(bytes.toString("utf8")), identity(cfg), kind, id);
  if (backup === null || hash(backup) !== prepared.sourceHash) throw new Error("整理 prepared 原字节备份缺失或摘要不符");
  parseLedger(cfg, kind, JSON.parse(backup.toString("utf8")));
  return prepared;
}

/**
 * 在调用方项目锁中准备恢复材料并提交一个账本；新修订与回执是同一原子替换。
 * @param cfg 输出与源码必须分离的项目配置。
 * @param kind 唯一目标账本，不能通过参数选择任意文件。
 * @param input 完整目标账本、精确源字节摘要和首次编译时间。
 * @param fault 测试专用故障点，替换后故障仍保留已提交账本供回执确认。
 * @throws 绑定、历史、容量或 I/O 失败时抛错；不跨文件提交，不回滚整份历史。
 */
export function commitMaintenanceLedger(cfg: ProjectConfig, kind: MaintenanceKind, input: {
  operation: MemoryAppliedOperation; sourceHash: string; ledger: MaintenanceLedger; createdAt: string;
}, fault?: MaintenanceOperationFault): void {
  assertWritableStorage(cfg.output, cfg.projectId);
  keys(input, ["operation", "sourceHash", "ledger", "createdAt"]);
  validateMaintenanceOperation(input.operation, kind);
  if (!digest(input.sourceHash) || !timestamp(input.createdAt)) throw new Error("整理提交源摘要或时间无效");
  const source = readMaintenanceLedger(cfg, kind), project = identity(cfg);
  if (fs.existsSync(safeJoin(cfg.output, `evolution/candidate-imports/${input.operation.operationId}`))) throw new Error("整理操作ID已被候选导入占用");
  if (source.hash !== input.sourceHash) throw new Error("整理目标账本已变化，旧计划不能重新绑定");
  const ledger = parseLedger(cfg, kind, input.ledger);
  if (source.ledger.version === 1 || ledger.version !== source.ledger.version) throw new Error("整理应用前必须显式迁移 v1 账本");
  assertCandidateImportsPreserved(source.ledger, ledger);
  const previousOperations = source.ledger.appliedOperations!;
  if (previousOperations.some((op) => op.operationId === input.operation.operationId)) throw new Error("整理操作已经提交，必须从权威回执重试");
  const operations = ledger.appliedOperations!;
  const appended = ledger.revisions.slice(source.ledger.revisions.length);
  if (operations.length !== previousOperations.length + 1 || !equal(operations[operations.length - 1], input.operation) ||
    previousOperations.some((op, i) => !equal(op, operations[i])) || !appended.length || appended.length > 20 ||
    source.ledger.revisions.some((revision, i) => !equal(revision, ledger.revisions[i])) ||
    !equal(appended.map((revision) => `${kind === "knowledge" ? "K" : "X"}:${revision.id}:${revision.revision}`), input.operation.outputRevisions) ||
    appended.some((revision) => revision.operationId !== input.operation.operationId || revision.createdAt !== input.createdAt)) throw new Error("整理提交不得覆盖历史、回执或不匹配的输出修订");
  const target = JSON.stringify(ledger);
  if (Buffer.byteLength(target) > MAX_LEDGER) throw new Error("整理后账本超过 8 MB 容量限制");
  const prepared: MaintenancePrepared = { version: 1, kind, projectId: project, operation: input.operation,
    sourceHash: source.hash, targetHash: hash(target), createdAt: input.createdAt };
  const serialized = JSON.stringify(prepared);
  if (Buffer.byteLength(serialized) > MAX_PREPARED) throw new Error("整理准备清单超过容量限制");
  const directory = operationDirectory(cfg, input.operation.operationId);
  const old = readMaintenancePrepared(cfg, kind, input.operation.operationId);
  if (old !== null && !equal(old, prepared)) throw new Error("整理重试与原 prepared 不匹配；不会覆盖准备材料");
  if (readBytes(path.join(directory, "result.json"), MAX_PREPARED) !== null) throw new Error("整理 result 已存在但权威回执不存在，需要人工核对");
  const backupPath = path.join(directory, "source-ledger.json"), manifestPath = path.join(directory, "prepared.json");
  const backup = readBytes(backupPath, MAX_LEDGER);
  if (backup !== null && !backup.equals(source.bytes)) throw new Error("整理重试原字节备份不匹配；不会覆盖");
  fs.mkdirSync(directory, { recursive: true }); assertPath(directory);
  if (backup === null) { assertPath(backupPath); fs.writeFileSync(backupPath, source.bytes, { flag: "wx", mode: 0o600 }); }
  if (old === null) { assertPath(manifestPath); fs.writeFileSync(manifestPath, serialized, { flag: "wx", mode: 0o600 }); }
  fault?.("before-replace");
  assertWritableStorage(cfg.output, cfg.projectId);
  if (readMaintenanceLedger(cfg, kind).hash !== source.hash || identity(cfg) !== project ||
    !readBytes(backupPath, MAX_LEDGER)?.equals(source.bytes) || !equal(readMaintenancePrepared(cfg, kind, input.operation.operationId), prepared)) throw new Error("整理提交前账本、身份或恢复材料变化");
  const file = ledgerPath(cfg, kind); assertPath(file); atomicWrite(file, target);
  fault?.("after-replace");
}

/** 检查一个预期内容寻址对象，已有损坏对象只能报告待恢复，不能借派生重建覆盖证据。 */
function projectionObject(cfg: ProjectConfig, value: string, extension: "txt" | "json"): string {
  const relative = `knowledge/objects/${hash(value)}.${extension}`;
  const bytes = readBytes(safeJoin(cfg.output, relative), 64000000);
  if (bytes !== null && !bytes.equals(Buffer.from(value, "utf8"))) throw new Error("知识对象损坏；派生恢复不会覆盖原始证据对象");
  return relative;
}

/**
 * 预检 publishKnowledge 实际涉及的输入及输出，不扫描无关历史对象。
 * @remarks 重复其确定性对象构造只用于路径和内容保护；真正发布仍使用现有目录发布器。
 */
function validateProjectionPaths(index: ProjectIndex, cfg: ProjectConfig): void {
  readBytes(safeJoin(cfg.output, "index.json"), 64000000);
  for (const [relative, maximum] of [["knowledge/domain.json", MAX_LEDGER], ["knowledge/experiences.json", MAX_LEDGER],
    ["knowledge/engineering-events.json", 32000000], ["curated.md", 64000000], ["latest-ask.json", 64000000], ["latest-explain.json", 64000000]] as const) {
    readBytes(safeJoin(cfg.output, relative), maximum);
  }
  for (const relative of ["knowledge/catalog.json", "knowledge-status.json"]) readBytes(safeJoin(cfg.output, relative), 64000000);
  const curatedBytes = readBytes(safeJoin(cfg.output, "curated.md"), 64000000);
  const curated = projectionObject(cfg, curatedBytes?.toString("utf8") ?? "", "txt");
  const domain = projectionObject(cfg, JSON.stringify(loadKnowledgeLedger(cfg)), "json");
  const experiences = projectionObject(cfg, JSON.stringify(loadExperiences(cfg)), "json");
  const events = projectionObject(cfg, JSON.stringify(loadEvents(cfg)), "json");
  const history = projectionObject(cfg, JSON.stringify(index.history), "json");
  const groups = new Map<string, { repo: string; directory: string; files: ProjectIndex["files"] }>();
  for (const file of index.files) {
    const directory = file.path.includes("/") ? file.path.split("/")[0]! : "", id = JSON.stringify([file.repo, directory]);
    if (!groups.has(id)) groups.set(id, { repo: file.repo, directory, files: [] });
    groups.get(id)!.files.push(file);
  }
  const modules: Record<string, unknown>[] = [];
  for (const [id, group] of groups) {
    const commits = (index.history[group.repo]?.entries ?? []).filter((commit) => commit.files.some((file) =>
      [file.path, file.previousPath].some((p) => p !== undefined && (group.directory ? p.startsWith(group.directory + "/") : !p.includes("/")))));
    const facts = { id, repo: group.repo, directory: group.directory,
      files: group.files.map((file) => ({ id: file.id, hash: file.hash, mode: file.mode, language: file.language, kind: file.kind,
        symbols: file.symbols, imports: file.imports, object: projectionObject(cfg, file.text, "txt") })),
      commits: commits.map((commit) => ({ sha: commit.sha, parents: commit.parents, date: commit.date, subject: commit.subject,
        diffHash: hash(commit.diff), truncated: commit.truncated })) };
    const data = JSON.stringify(facts, null, 2), record = projectionObject(cfg, data, "json");
    modules.push({ id, repo: group.repo, directory: group.directory, basis: hash(data), record,
      files: facts.files.map((file) => ({ id: file.id, hash: file.hash, object: file.object })),
      evidence: [...facts.files.map((file) => `F:${file.id}`), ...commits.map((commit) => `C:${group.repo}:${commit.sha}`)] });
  }
  const snapshot = readBytes(safeJoin(cfg.output, `knowledge/snapshots/${fingerprint(index)}-${curatedFingerprint(cfg)}-${domainFingerprint(cfg)}.json`), 64000000);
  const manifest = { projectId: index.projectId, baseline: fingerprint(index), curated, domain, experiences, events, modules, history, omissions: index.omissions };
  if (snapshot !== null && !equal(JSON.parse(snapshot.toString("utf8")), manifest)) throw new Error("已有知识快照不匹配；派生恢复不会覆盖保留快照");
}

/** 派生 result 只绑定原回执及当前账本摘要；禁止把损坏展示材料直接覆盖为“成功”。 */
function validateResult(bytes: Buffer | null, cfg: ProjectConfig, kind: MaintenanceKind, operation: MemoryAppliedOperation): void {
  if (bytes === null) return;
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  keys(raw, ["version", "kind", "projectId", "operation", "ledgerHash", "projection", "recoveredAt"]);
  if (raw.version !== 1 || raw.kind !== kind || raw.projectId !== identity(cfg) || !equal(raw.operation, operation) ||
    !digest(raw.ledgerHash) || raw.projection !== "complete" || !timestamp(raw.recoveredAt)) throw new Error("整理派生 result 损坏或绑定不符");
}

/**
 * 根据当前账本和原权威回执恢复目录、快照及操作展示；从不重写权威账本。
 * @param index 已有索引；异步复核源码/HEAD，过期时保持已提交并报告 pending。
 * @param cfg 已规范化的项目配置。
 * @param kind 已由回执证明提交的账本种类。
 * @param operation 原账本回执，后续普通修订不会改变其输出引用。
 * @param fault 仅测试使用的 projection 故障注入。
 * @returns complete 或 pending；派生失败不否认提交，不新增真实工程事件。
 * @throws 权威账本损坏、没有回执或回执绑定不匹配时抛错，不能猜测已提交。
 * @remarks Java 对照：提交后的可重试投影，不是整个事务的回滚阶段。
 */
export async function recoverMaintenanceProjection(index: ProjectIndex, cfg: ProjectConfig, kind: MaintenanceKind,
  operation: MemoryAppliedOperation, fault?: MaintenanceOperationFault): Promise<{ status: "complete" | "pending"; warning?: string }> {
  assertWritableStorage(cfg.output, cfg.projectId);
  // 权威确认先于可恢复异常处理；不能把无回执或损坏账本归类成“已提交、待恢复”。
  validateMaintenanceOperation(operation, kind);
  const current = readMaintenanceLedger(cfg, kind);
  const receipt = current.ledger.appliedOperations?.find((value) => value.operationId === operation.operationId);
  if (!receipt || !equal(receipt, operation)) throw new Error("当前权威账本未证明该操作已经提交");
  try {
    const prepared = readMaintenancePrepared(cfg, kind, operation.operationId);
    if (!prepared || !equal(prepared.operation, operation)) throw new Error("整理已提交，但恢复材料缺失或不匹配");
    const directory = operationDirectory(cfg, operation.operationId), resultPath = path.join(directory, "result.json");
    validateResult(readBytes(resultPath, MAX_PREPARED), cfg, kind, operation);
    await assertIndexedBaseline(index, cfg);
    validateProjectionPaths(index, cfg);
    fault?.("projection");
    publishKnowledge(index, cfg);
    const latest = readMaintenanceLedger(cfg, kind);
    if (latest.hash !== current.hash) throw new Error("投影期间权威账本变化，请重试当前投影");
    const result = { version: 1, kind, projectId: identity(cfg), operation, ledgerHash: current.hash,
      projection: "complete", recoveredAt: new Date().toISOString() };
    assertPath(resultPath); atomicWrite(resultPath, JSON.stringify(result));
    return { status: "complete" };
  } catch {
    return { status: "pending", warning: "权威账本已提交，知识目录、快照或操作展示待恢复；修复索引或恢复材料后使用相同 operationId 重试，不要回滚账本" };
  }
}
