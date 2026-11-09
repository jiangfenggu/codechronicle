/**
 * 一致备份应用服务：只读计划 → 精确摘要授权 → 服务停机门和项目锁 → 复制/SQLite快照 → 复核 → 最后发布。
 * 原资料不迁移、不审核，凭证仅保留环境变量名。失败产物留在新目录，绝不伪装成已完成备份。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { loadProjectConfig } from "./config";
import { hash, withProjectLock, validateOutput } from "./paths";
import { runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { semanticEnvironment } from "./semantic-tools";
import { memoryBenchmarkProtocol } from "./memory-benchmark-plan";
import { acquireServiceTransition, assertServiceStopped } from "./service-lifecycle";
import { backupConfigHash, backupConfigSummary, backupPayloadDirectories, backupSourceSummary, inspectBackupClosure, snapshotProjectBackup, validateBackupAuthority } from "./project-backup-snapshot";
import { BACKUP_LIMITS, BACKUP_LOCKS, BackupBudget, backupJoin, createBackupDirectory, newBackupDirectory, inventoryBackup, readBackupJson, transferBackupFile, writeBackupJson } from "./project-backup-files";
import { parseBackupManifest, parseBackupPlan } from "./project-backup-validation";
import type { BackupHooks, BackupManifest, ProjectBackupKind } from "./project-backup-types";
import { RESTORE_IN_PROGRESS_FILE } from "./storage-compatibility";
import { acquireVectorDatabase } from "./vector-database";

const APPLICATION_ROOT = path.resolve(__dirname, "../..");

/** 计划与执行协议绑定当前应用，但历史 backup-inspect 不要求安装旧应用。 */
export function backupProtocolHash(): string { return hash(JSON.stringify(["project-backup-v1", memoryBenchmarkProtocol().hash])); }

/**
 * 只读核对原目录并写一份新计划。旧进程锁存在时拒绝，不由计划命令恢复或删除锁。
 * @returns 新计划目录和包外保存的 planHash。
 */
export function planProjectBackup(options: { config: string; profile?: string; kind: ProjectBackupKind; output: string }) {
  if (!["authority", "full-output"].includes(options.kind)) throw new Error("备份 kind 仅允许 authority/full-output");
  const cfg = loadProjectConfig(options.config, options.profile); validateOutput(cfg.root, cfg.output);
  if (fs.existsSync(backupJoin(cfg.output, RESTORE_IN_PROGRESS_FILE))) throw new Error("恢复尚未完整结束，不能据此生成新备份");
  const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, options.config, APPLICATION_ROOT]);
  assertServiceStopped(cfg.output);
  for (const relative of BACKUP_LOCKS) if (fs.existsSync(backupJoin(cfg.output, relative))) throw new Error("备份计划需要先结束活动任务并核对进程锁");
  const configHash = backupConfigHash(options.config), snapshot = snapshotProjectBackup(cfg, options.kind, new BackupBudget());
  const exclusions = [...BACKUP_LOCKS.map(relative => ({ path: relative, reason: "process-lock" as const })),
    ...snapshot.exclusions.filter(item => item.reason !== "process-lock"), ...snapshot.files.filter(file => !snapshot.selected.includes(file.path)).map(file => ({ path: file.path,
    reason: file.path === "rag/vectors.sqlite-wal" ? "sqlite-sidecar" as const : "derived-not-selected" as const }))];
  const plan = parseBackupPlan({ version: 1, kind: "project-backup-plan", backupKind: options.kind, operationId: randomUUID(), createdAt: new Date().toISOString(),
    projectId: snapshot.projectId, protocolHash: backupProtocolHash(), config: { path: path.resolve(options.config), sha256: configHash, profile: options.profile ?? null, parsedHash: hash(JSON.stringify(cfg)) },
    sourceRoot: cfg.root, outputRoot: cfg.output, files: snapshot.files, directories: snapshot.directories, selected: snapshot.selected,
    exclusions, snapshotHash: snapshot.snapshotHash, closureHash: snapshot.closureHash,
    configSummary: backupConfigSummary(cfg, snapshot.projectId), sourceSummary: backupSourceSummary(cfg) });
  if (backupConfigHash(options.config) !== configHash) throw new Error("备份配置在计划期间变化");
  if (inventoryBackup(cfg.output, new BackupBudget()).snapshotHash !== snapshot.snapshotHash) throw new Error("备份资料在计划期间变化");
  createBackupDirectory(directory);
  const planHash = writeBackupJson(directory, "plan.json", plan);
  return { directory, planHash, projectId: plan.projectId, backupKind: plan.backupKind, files: plan.selected.length,
    bytes: plan.files.filter(file => plan.selected.includes(file.path)).reduce((sum, file) => sum + file.bytes, 0), execution: "explicit-backup-run-required" };
}

/** 独立小包只应包含计划文件，不允许附带未核对的额外脚本或资料。 */
export function loadProjectBackupPlan(directory: string, expectedHash: string) {
  if (!/^[a-f0-9]{64}$/.test(expectedHash)) throw new Error("backup-run 必须提供所见 planHash");
  if (fs.readdirSync(directory).sort().join(",") !== "plan.json") throw new Error("备份计划目录包含未知材料");
  const file = readBackupJson(directory, "plan.json", expectedHash), plan = parseBackupPlan(file.value);
  if (plan.protocolHash !== backupProtocolHash()) throw new Error("备份计划应用协议已变化，请重新计划");
  return { plan, bytes: file.bytes };
}

/** 新目录的可用空间检查属于预检；真正写入失败仍要保留现场，不把预检当空间预留。 */
export function assertBackupSpace(directory: string, required: number): void {
  let parent = path.dirname(directory); while (!fs.existsSync(parent)) parent = path.dirname(parent);
  const stat = fs.statfsSync(parent, { bigint: true });
  if (stat.bavail * stat.bsize < BigInt(required) + 32000000n) throw new Error("备份/恢复目标可用空间不足");
}

/**
 * 运行封存计划。只创建独立备份目录，SQLite由固定助手转换为一致主库，WAL/SHM不单独恢复。
 * @param hooks 故障注入和取消仅供内部调用，CLI 不接收可执行函数。
 */
export async function runProjectBackup(options: { plan: string; expectedHash: string; output: string }, hooks: BackupHooks = {}) {
  const loaded = loadProjectBackupPlan(options.plan, options.expectedHash), plan = loaded.plan;
  const signal = hooks.signal ?? taskSignal(), budget = new BackupBudget(signal); budget.check();
  const cfg = loadProjectConfig(plan.config.path, plan.config.profile ?? undefined);
  if (backupConfigHash(plan.config.path) !== plan.config.sha256 || hash(JSON.stringify(cfg)) !== plan.config.parsedHash || cfg.root !== plan.sourceRoot || cfg.output !== plan.outputRoot) throw new Error("备份计划配置已变化");
  const directory = newBackupDirectory(options.output, [cfg.root, cfg.output, plan.config.path, options.plan, APPLICATION_ROOT]);
  assertBackupSpace(directory, plan.files.reduce((sum, file) => sum + file.bytes, 0));
  const release = acquireServiceTransition(cfg.output);
  try {
    assertServiceStopped(cfg.output);
    return await withProjectLock(cfg.output, async () => {
      // 直接调用 searchVectors 的内部客户端也参与维护门，不能在备份期间写回网络结果。
      const releaseVector = acquireVectorDatabase(cfg.output);
      try {
        await hooks.point?.("locked"); budget.check();
        const before = snapshotProjectBackup(cfg, plan.backupKind, budget);
        if (before.projectId !== plan.projectId || before.snapshotHash !== plan.snapshotHash || before.closureHash !== plan.closureHash ||
          JSON.stringify(before.selected) !== JSON.stringify(plan.selected)) throw new Error("备份原生资料已偏离封存计划");
        createBackupDirectory(directory);
        writeBackupJson(directory, "start.json", { version: 1, kind: "project-backup-start", operationId: plan.operationId, planHash: options.expectedHash });
        // 原计划保留原始字节；不会重新格式化一个手工提供的计划后偷偷更换 planHash。
        const planFd = fs.openSync(backupJoin(directory, "backup-plan.json"), "wx", 0o600);
        try { fs.writeFileSync(planFd, loaded.bytes); fs.fsyncSync(planFd); } finally { fs.closeSync(planFd); }
        const payload = path.join(directory, "output"); fs.mkdirSync(payload);
        const directories = backupPayloadDirectories(plan.selected, plan.directories, plan.backupKind === "full-output");
        for (const relative of directories) fs.mkdirSync(backupJoin(payload, relative), { recursive: true });
        const files: BackupManifest["files"] = [], databases: BackupManifest["databases"] = [];
        try {
          for (const relative of plan.selected) {
            budget.check(); await hooks.point?.("before-copy", relative); budget.check();
            const expected = plan.files.find(file => file.path === relative)!;
            if (relative === "rag/vectors.sqlite") {
              const temporary = path.join(directory, "sqlite-work"); fs.mkdirSync(temporary);
              const target = backupJoin(payload, relative);
              const result = await runExpect(process.execPath, [path.join(__dirname, "sqlite-backup-worker.js")], [0], {
                cwd: temporary, env: semanticEnvironment(temporary), envMode: "replace", signal,
                timeoutMs: 120000, maxBuffer: 16000, maxStderrBytes: 16000, strictUtf8: true,
                stdin: JSON.stringify({ source: backupJoin(cfg.output, relative), target, maxBytes: BACKUP_LIMITS.bytes }),
              });
              const status = JSON.parse(result.stdout) as { version: number; status: string; userVersion: number };
              if (status.version !== 1 || status.status !== "complete" || ![1,2].includes(status.userVersion)) throw new Error("SQLite助手回执无效");
              fs.chmodSync(target, expected.mode);
              const actual = transferBackupFile(payload, relative, budget); files.push(actual);
              databases.push({ path: relative, sourceSha256: expected.sha256, snapshotSha256: actual.sha256, userVersion: status.userVersion });
              fs.rmdirSync(temporary);
            } else {
              const actual = transferBackupFile(cfg.output, relative, budget, payload);
              if (JSON.stringify(actual) !== JSON.stringify(expected)) throw new Error("备份复制期间原文件变化");
              files.push(actual);
            }
            await hooks.point?.("after-copy", relative);
          }
          await hooks.point?.("before-publish"); budget.check();
          const after = snapshotProjectBackup(cfg, plan.backupKind, budget);
          if (after.snapshotHash !== plan.snapshotHash || after.closureHash !== plan.closureHash || backupConfigHash(plan.config.path) !== plan.config.sha256 ||
            readBackupJson(options.plan, "plan.json", options.expectedHash).sha256 !== options.expectedHash) throw new Error("备份发布前资料、配置或计划变化");
          budget.check();
          validateBackupAuthority(payload, plan.projectId);
          const actual = inventoryBackup(payload, budget);
          if (JSON.stringify(actual.files) !== JSON.stringify(files) || JSON.stringify(actual.directories) !== JSON.stringify(directories)) throw new Error("备份目标字节未完整复制");
          if (inspectBackupClosure(payload, plan.projectId, actual.files).protection.closure.hash !== plan.closureHash) throw new Error("备份引用闭包未完整保留");
          budget.check();
          const manifest = parseBackupManifest({ version: 1, kind: "project-backup", status: "complete", backupKind: plan.backupKind,
            operationId: plan.operationId, projectId: plan.projectId, createdAt: new Date().toISOString(), planHash: options.expectedHash,
            files, directories, databases, exclusions: plan.exclusions, configSummary: plan.configSummary, sourceSummary: plan.sourceSummary, closureHash: plan.closureHash });
          const manifestHash = writeBackupJson(directory, "manifest.json", manifest);
          return { directory, status: "complete", manifestHash, projectId: plan.projectId, files: files.length, databases: databases.length };
        } catch (error) {
          try { writeBackupJson(directory, "failure.json", { version: 1, status: signal?.aborted ? "interrupted" : "failed", operationId: plan.operationId,
            error: signal?.aborted ? "cancelled" : "backup-incomplete-source-or-storage-check-failed" }); } catch { /* 清单写入也可能失败，保留复制现场与原异常。 */ }
          throw error;
        }
      } finally { releaseVector(); }
    });
  } finally { release(); }
}

/** 内部严格核验，不读取原项目配置或源码，旧原项目移走后仍能检查备份。 */
export function loadCompleteBackup(directory: string, expectedHash?: string) {
  const root = path.resolve(directory), file = readBackupJson(root, "manifest.json", expectedHash), manifest = parseBackupManifest(file.value);
  const actualNames = fs.readdirSync(root).sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(["backup-plan.json", "manifest.json", "output", "start.json"])) throw new Error("完整备份包含额外或缺失材料");
  const plan = parseBackupPlan(readBackupJson(root, "backup-plan.json", manifest.planHash).value);
  const start = readBackupJson(root, "start.json").value as Record<string, unknown>;
  if (!start || Object.keys(start).sort().join(",") !== "kind,operationId,planHash,version" ||
    start.version !== 1 || start.kind !== "project-backup-start" || start.operationId !== manifest.operationId || start.planHash !== manifest.planHash ||
    plan.operationId !== manifest.operationId || plan.projectId !== manifest.projectId || plan.backupKind !== manifest.backupKind ||
    manifest.closureHash !== plan.closureHash || JSON.stringify(plan.configSummary) !== JSON.stringify(manifest.configSummary) ||
    JSON.stringify(plan.sourceSummary) !== JSON.stringify(manifest.sourceSummary) || JSON.stringify(plan.exclusions) !== JSON.stringify(manifest.exclusions) ||
    JSON.stringify(plan.selected) !== JSON.stringify(manifest.files.map(item => item.path))) throw new Error("备份清单与原计划不匹配");
  if (JSON.stringify(backupPayloadDirectories(plan.selected, plan.directories, plan.backupKind === "full-output")) !== JSON.stringify(manifest.directories)) throw new Error("备份目录与原计划不一致");
  for (const item of manifest.files) {
    const original = plan.files.find(file => file.path === item.path)!;
    if (item.path === "rag/vectors.sqlite") {
      if (manifest.databases[0]?.sourceSha256 !== original.sha256 || item.mode !== original.mode) throw new Error("备份数据库来源不符");
    } else if (JSON.stringify(item) !== JSON.stringify(original)) throw new Error("备份普通文件与原计划不一致");
  }
  const payload = path.join(root, "output"), snapshot = inventoryBackup(payload, new BackupBudget());
  if (snapshot.exclusions.length || JSON.stringify(snapshot.files) !== JSON.stringify(manifest.files) || JSON.stringify(snapshot.directories) !== JSON.stringify(manifest.directories)) throw new Error("备份文件字节或目录集合不完整");
  validateBackupAuthority(payload, manifest.projectId);
  if (inspectBackupClosure(payload, manifest.projectId, snapshot.files).protection.closure.hash !== manifest.closureHash) throw new Error("备份引用闭包与封存计划不符");
  return { directory: root, manifestHash: file.sha256, manifest, plan };
}

/** 只读完整性报告；没有最终清单时保留 incomplete，不猜测复制完成或自动续跑。 */
export function inspectProjectBackup(directory: string) {
  try {
    if (!fs.lstatSync(path.resolve(directory)).isDirectory()) throw new Error("root");
    if (!fs.existsSync(backupJoin(directory, "manifest.json"))) return { directory: path.resolve(directory), status: "incomplete" as const, integrity: "not-finalized", files: null };
    const loaded = loadCompleteBackup(directory);
    return { directory: loaded.directory, status: "complete" as const, integrity: "verified", manifestHash: loaded.manifestHash,
      projectId: loaded.manifest.projectId, backupKind: loaded.manifest.backupKind, files: loaded.manifest.files.length,
      databases: loaded.manifest.databases.length, sourceSummary: loaded.manifest.sourceSummary };
  } catch { return { directory: path.resolve(directory), status: "invalid" as const, integrity: "failed", files: null }; }
}
