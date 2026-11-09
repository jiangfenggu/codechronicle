/**
 * 全局类型定义。
 *
 * 设计约束（来自方案评审）：
 *  1. P1 只读：dry-run 模式下不得对任何仓库工作区产生写入。
 *  2. 只接受预期退出码：未见过的退出码一律按致命处理，不得当作成功继续。
 *  3. 绝不丢代码：三层防线（仓库外快照 / merge --autostash / 失败即还原），本文件只描述数据形状。
 */

import type { SwitchConfig } from "./switches";
import type { VerifyConfig } from "./resolve/verify";
import type { AiConfig } from "./ai/client";

export type Mode = "dry-run" | "apply";

// ---------------------------------------------------------------- 配置

export interface ModelConfig {
  provider: string;
  id: string;
  thinking?: string;
}

export interface PathsConfig {
  reports: string;
  logs: string;
  audit: string;
  alerts: string;
  backups: string;
  conflicts: string;
  locks: string;
}

export interface NotifyConfig {
  fileChannel: { enabled: boolean };
  webhook: { enabled: boolean; url: string; onlyOnProblem: boolean };
}

export interface ReportConfig {
  mergeCommitPrefixes: string[];
  requirementPrefixStrip: string[];
}

export interface SafetyConfig {
  allowMerge: boolean;
  allowAiMerge: boolean;
  allowPush: boolean;
  requireBackupBeforeMerge: boolean;
}

/** P3 冲突消解配置 */
export interface ResolveConfig {
  /** 是否启用 git rerere（默认 false，见 docs/12） */
  rerere: { enabled: boolean };
  /**
   * P3a 恒为 false（不落盘）。
   * P3c/P3d 才允许开启，且开启时必须同时满足 allowMerge。
   */
  applyResolved: boolean;
  /** 是否启用第 4 层 AI（P3b 后可用） */
  ai: { enabled: boolean };
}

export interface Config {
  repoRoot: string;
  gitExe: string;
  gitTimeoutMs: number;
  piExe: string;
  ai?: AiConfig;
  aiTimeoutMs: number;
  model: ModelConfig;
  repos: { include: string[]; exclude: string[] };
  paths: PathsConfig;
  notify: NotifyConfig;
  report: ReportConfig;
  /** @deprecated 由 switches 取代；保留以向后兼容 */
  safety: SafetyConfig;
  resolve: ResolveConfig;
  /** ★ 总控开关：所有风险操作的唯一判据（见 switches.ts） */
  switches: SwitchConfig;
  /** 门禁 6：编译/测试验证（默认关闭，需每仓库配置命令） */
  verify: VerifyConfig;
  /** 知识抽取取舍参数（表/接口知识只收高价值对象） */
  knowledge: {
    /** 最多扫描多少个文件（越大覆盖越全、耗时越长） */
    maxFilesScan: number;
    maxTables: number;
    maxApis: number;
    /** 进入抽取的最低需求重要度 */
    minImportance: number;
  };
}

// ---------------------------------------------------------------- 仓库

export interface RepoInfo {
  /** 目录名，例如 pm */
  name: string;
  /** 仓库绝对路径（正斜杠规范化） */
  path: string;
  /** 当前分支；detached HEAD 时为 null */
  branch: string | null;
  /** HEAD 的 commit SHA */
  headSha: string;
}

// ---------------------------------------------------------------- 进程执行

export interface ExecResult {
  cmd: string;
  args: string[];
  code: number;
  stdout: string;
  stderr: string;
  ms: number;
  timedOut: boolean;
}

// ---------------------------------------------------------------- 前置体检

export type PreflightIssueKind =
  | "merge-in-progress" // MERGE_HEAD 存在
  | "rebase-in-progress" // REBASE_HEAD / rebase-merge / rebase-apply
  | "cherry-pick-in-progress"
  | "index-lock" // .git/index.lock 存在（多为 IDE 正在操作）
  | "detached-head"
  | "git-dir-unresolvable" // 无法定位 git 目录
  | "no-remote-branch"; // 远端不存在同名分支

export interface PreflightIssue {
  kind: PreflightIssueKind;
  detail: string;
  /** true = 命中即跳过该仓库 */
  blocking: boolean;
}

export interface PreflightResult {
  repo: RepoInfo;
  ok: boolean;
  issues: PreflightIssue[];
  /** 残留 stash 条数（不阻断，仅提示） */
  stashCount: number;
}

// ---------------------------------------------------------------- 工作区状态

export type DirtyKind = "modified" | "staged" | "untracked";

export interface DirtyFile {
  kind: DirtyKind;
  /** 正斜杠相对路径；untracked 目录以 / 结尾 */
  path: string;
}

// ---------------------------------------------------------------- 探测结果

/** 远端本次带来的文件变化 */
export interface RemoteChange {
  path: string;
  added: number;
  deleted: number;
  /** true = 远端新增的文件（A） */
  isAdd: boolean;
}

export interface IncomingCommit {
  sha: string;
  author: string;
  /** ISO 8601 */
  date: string;
  subject: string;
  body: string;
}

export interface CollisionInfo {
  /** 远端变更 ∩ 本地已跟踪改动（会让 merge 需要合并的文件） */
  tracked: string[];
  /** 远端新增 ∩ 本地未跟踪（会让 merge 报 "untracked would be overwritten"） */
  untracked: string[];
}

export type RepoOutcome =
  | "no-new-commits" // 已是最新
  | "would-update" // 有更新且预判可自动合并
  | "would-conflict" // 有更新且预判会冲突
  | "would-block-untracked" // 有更新但本地未跟踪文件会挡住
  | "skipped-preflight" // 前置体检命中，跳过
  | "fetch-failed"; // fetch 失败

export interface RepoAnalysis {
  repo: RepoInfo;
  outcome: RepoOutcome;
  /** 远端被 fetch 后的引用 SHA */
  remoteSha: string | null;
  ahead: number;
  behind: number;

  preflight: PreflightResult;

  dirty: DirtyFile[];
  dirtyTrackedCount: number;
  dirtyUntrackedCount: number;

  remoteChanges: RemoteChange[];
  incomingCommits: IncomingCommit[];
  collision: CollisionInfo;

  /** 人可读的原因/备注 */
  notes: string[];
  error?: string;
}

// ---------------------------------------------------------------- 需求聚合

export interface RequirementFileStat {
  repo: string;
  path: string;
  added: number;
  deleted: number;
}

export interface RequirementCommit {
  repo: string;
  sha: string;
  author: string;
  date: string;
  subject: string;
  body: string;
}

export interface Requirement {
  /** 归一化后的需求键 */
  key: string;
  /** 展示用标题 */
  title: string;
  repos: string[];
  commits: RequirementCommit[];
  files: RequirementFileStat[];
}

// ---------------------------------------------------------------- 运行汇总

export interface RepoAuditRecord {
  repo: string;
  branch: string | null;
  headSha: string;
  remoteSha: string | null;
  ahead: number;
  behind: number;
  outcome: RepoOutcome;
  dirtyTracked: number;
  dirtyUntracked: number;
  remoteChangedFiles: number;
  collisionTracked: number;
  collisionUntracked: number;
  preflightIssues: string[];
  durationMs: number;
  error?: string;
}

export interface RunSummary {
  mode: Mode;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  repoRoot: string;
  totals: {
    repos: number;
    wouldUpdate: number;
    wouldConflict: number;
    wouldBlockUntracked: number;
    noNewCommits: number;
    skippedPreflight: number;
    fetchFailed: number;
    /** 存在本地未提交改动的仓库数 */
    reposWithDirty: number;
  };
  analyses: RepoAnalysis[];
  requirements: Requirement[];
  /** 供退出码判定 */
  hasProblem: boolean;
}

// ---------------------------------------------------------------- 拉取结果（P2）

/**
 * 一个仓库的拉取尝试结果。
 * 与 merge.ts 的 MergeAttempt 取值保持一致，此处单独声明以避免循环依赖。
 */
export interface RepoMergeOutcome {
  repo: string;
  attempt:
    | "merged"
    | "skipped-overlap"
    | "skipped-untracked"
    | "skipped-not-behind"
    | "skipped-locked"
    | "skipped-idempotent"
    | "backup-failed"
    | "merge-failed"
    | "verify-failed-restored"
    | "verify-failed-unrestored";
  /** 合并到的新 HEAD（成功时） */
  newHeadSha: string | null;
  headBefore: string;
  /** 备份目录 */
  backupDir: string | null;
  backupPatchBytes: number;
  /** 事后校验细节 */
  verify: {
    unmergedPaths: string[];
    filesWithMarkers: string[];
    stashCount: number;
    exitCode: number;
  } | null;
  restored: boolean;
  notes: string[];
  error?: string;
  durationMs: number;
}

export interface ApplySummary {
  mode: "apply";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  repoRoot: string;
  analyses: RepoAnalysis[];
  merges: RepoMergeOutcome[];
  requirements: Requirement[];
  totals: {
    repos: number;
    merged: number;
    skippedOverlap: number;
    skippedUntracked: number;
    skippedNotBehind: number;
    skippedLocked: number;
    skippedIdempotent: number;
    backupFailed: number;
    mergeFailed: number;
    verifyFailedRestored: number;
    verifyFailedUnrestored: number;
  };
  hasProblem: boolean;
  hasFatal: boolean;
}

export const EXIT_OK = 0; // 全部正常
export const EXIT_NEEDS_ATTENTION = 1; // 有需人工介入的仓库
export const EXIT_FATAL = 2; // 致命，未完成任何仓库

// ================================================================
//  P3：冲突消解
// ================================================================

/**
 * 冲突分类（决定走哪一层）。
 *
 * ★ 命名约定：一律用 base / remote / local，
 *    禁用 ours/theirs —— 实测 autostash 下 :2: 是远端、:3: 是本地，与直觉相反。
 */
export type ConflictClass =
  | "A-pure-add" // 双方相对 base 都只新增，无删除 → 第3层
  | "B-unordered" // 顺序无关文件（.gitignore / i18n） → 第2层
  | "C-reorder" // 双方仅顺序不同，行集合相同 → 第3层
  | "D-semantic" // 真语义冲突 → 第4层（AI）
  | "E-has-deletion" // 任一方有删除行 → 第5层（绝不自动）
  | "F-unparsable"; // 二进制/超大/无扩展名 → 第5层

/** 三方内容（从索引 stage 取出或从冲突标记解析） */
export interface ConflictSides {
  file: string;
  base: string;
  remote: string;
  local: string;
  /** 数据来源：索引 stage、冲突标记，或未执行 merge 时的工作区预览 */
  source: "index-stage" | "conflict-markers" | "worktree-preview" | "isolated-worktree";
}

export type FileType =
  | "java" | "xml" | "properties" | "yml" | "sql"
  | "gitignore" | "i18n" | "pom" | "script" | "code" | "text" | "other";

/** 分类结果 */
export interface ConflictClassification {
  file: string;
  cls: ConflictClass;
  layer: 2 | 3 | 4 | 5;
  reason: string;
  fileType: FileType;
  /** 单文件身份由固定注册表识别，不授予对应语言的语义或自动合并权限。 */
  language?: import("./languages/registry").FileLanguage;
  /** 任一方是否含删除行 */
  hasDeletion: boolean;
  /** 相对 base 的新增行（用于门禁 2 的机械比对） */
  remoteAdded: string[];
  localAdded: string[];
}

/** 四道门禁的逐项结果 */
export interface GateResults {
  g1NoMarkers: { pass: boolean; detail: string };
  g2BothSidesPresent: {
    pass: boolean;
    missingRemote: string[];
    missingLocal: string[];
    /** base 原有内容中被吃掉的行（对抗性测试发现的漏洞点） */
    missingBase: string[];
    detail: string;
  };
  g3Structure: {
    pass: boolean;
    checks: { name: string; pass: boolean; detail: string }[];
  };
  g4Confidence: { pass: boolean; value: Confidence | null; detail: string };
  /** 门禁 5：Java 声明级结构校验（仅 .java 文件执行） */
  g5Ast?: { pass: boolean; detail: string; missing: string[] };
  /** 当前文件的实际提供器与输入摘要；unsupported 不能当成已完成声明检查。 */
  g5Language?: import("./languages/conflict-providers").ConflictLanguageResult;
  pass: boolean;
}

export type Confidence = "high" | "medium" | "low";
export type ResolveDecision = "auto-merge" | "suggest-only" | "uncertain";

/** 一层的消解尝试结果 */
export interface ResolveAttempt {
  layer: 1 | 2 | 3 | 4 | 5;
  layerName: string;
  produced: boolean;
  content: string | null;
  confidence: Confidence | null;
  decision: ResolveDecision | null;
  rationale: string;
  aiClaimedRemote?: string[];
  aiClaimedLocal?: string[];
  raw?: string;
  skipped?: string;
}

/** 单个文件的完整消解过程 */
export interface FileResolution {
  repo: string;
  file: string;
  classification: ConflictClassification;
  attempts: ResolveAttempt[];
  finalLayer: number | null;
  finalContent: string | null;
  finalDecision: ResolveDecision | null;
  /** 三方内容来源；worktree-preview 只能生成建议，禁止直接落盘 */
  source: ConflictSides["source"];
  gates: GateResults | null;
  /** P3a 阶段：一律不落盘，仅出建议 */
  applied: boolean;
  archiveDir: string | null;
}

/** 一个仓库的消解汇总 */
export interface RepoResolution {
  repo: string;
  conflicted: number;
  files: FileResolution[];
  autoMergeable: number;
  needsHuman: number;
  durationMs: number;
}
