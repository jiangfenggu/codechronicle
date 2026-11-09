/**
 * 主控 —— P1 阶段：dry-run 全链路。
 *
 * P1 范围（严格）：
 *   含：配置加载 · 34 仓库发现 · 前置体检 · fetch + ahead/behind
 *       远端变更 ∩ 本地脏文件 · 未跟踪碰撞检测 · dry-run 报告 · 审计
 *   不含：merge · state.json 写入 · 备份写盘 · AI 合并 · 任何工作区写操作
 *
 * 因此本文件即使收到 --mode=apply 也会拒绝执行 —— P1 不允许写入。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ApplySummary,
  Config,
  Mode,
  RepoAnalysis,
  RepoMergeOutcome,
  RepoResolution,
  Requirement,
  RunSummary,
} from "./types";
import { EXIT_FATAL, EXIT_NEEDS_ATTENTION, EXIT_OK } from "./types";
import { loadConfigFromFile, ensurePaths, ConfigError, configPathOf } from "./config";
import { Logger, dateStamp } from "./logger";
import { Git } from "./git";
import { discoverRepos } from "./repo";
import { probeRepo } from "./probe";
import { buildRequirements } from "./analyze";
import { renderReport } from "./report";
import { renderApplyReport } from "./report-apply";
import { mergeRepo } from "./merge";
import { resolveRepo, type ResolveOptions } from "./resolve/index";
import { probeMergeTree, runIsolatedMerge } from "./resolve/isolation";
import { verifyBlocks, verifyRepo } from "./resolve/verify";
import { applyRepo, type RepoApplyResult } from "./resolve/apply";
import { renderResolveReport } from "./report-resolve";
import { RepoLock, StateStore, installLockCleanup } from "./state";
import { writeAudit, writeApplyAudit } from "./audit";
import { buildChannels, dispatch, type NotifyChannel } from "./notify";
import { SwitchGuard } from "./switches";
import { runKb } from "./kb/index";
import { KbSearch, loadKbCommits } from "./kb/search";
import { askKb } from "./kb/ask";
import { renderAskReport } from "./report-ask";
import { auditCommit } from "./kb/audit";
import { generateCode } from "./kb/gen";
import { renderAuditReport, renderGenReport } from "./report-gen";

const PROJECT_DIR = path.resolve(__dirname, "..");
const ALLOWED_MODES: Mode[] = ["dry-run", "apply"];

function parseArgs(argv: string[]): {
  mode: Mode;
  doFetch: boolean;
  help: boolean;
  configPath: string | null;
  ask: string | null;
  audit: string | null;
  gen: string | null;
} {
  let mode: Mode = "dry-run";
  let doFetch = true;
  let help = false;
  let configPath: string | null = null;
  let ask: string | null = null;
  let audit: string | null = null;
  let gen: string | null = null;

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (arg === "--no-fetch") {
      doFetch = false;
      continue;
    }
    const c = /^--config=(.+)$/.exec(arg);
    if (c) {
      configPath = c[1] ?? null;
      continue;
    }
    const a = /^--ask=(.+)$/.exec(arg);
    if (a) {
      ask = a[1] ?? null;
      continue;
    }
    const au = /^--audit=(.+)$/.exec(arg);
    if (au) {
      audit = au[1] ?? null;
      continue;
    }
    const g = /^--gen=(.+)$/.exec(arg);
    if (g) {
      gen = g[1] ?? null;
      continue;
    }
    const m = /^--mode=(.+)$/.exec(arg);
    if (m) {
      const v = m[1] as Mode;
      if (!ALLOWED_MODES.includes(v)) {
        throw new Error(`未知模式: ${v}（可选 ${ALLOWED_MODES.join(" / ")}）`);
      }
      mode = v;
    }
  }
  return { mode, doFetch, help, configPath, ask, audit, gen };
}

function usage(): string {
  return [
    "用法: node dist/main.js [选项]",
    "",
    "  --mode=dry-run   只探测与出报告，零工作区写入（默认）",
    "  --mode=apply     实际拉取（需 switches.master+pull.enabled 同时为 true，否则拒绝）",
    "  --no-fetch       不执行 git fetch，只用已有远端引用",
    "  --config=<path>  使用指定配置文件（默认 <工程目录>/config.json）",
    "  --ask=<问题>     知识库问答（如 --ask=\"合同列表怎么加筛选条件\"）",
    "  --audit=<范围>   提交审计（如 --audit=pm:10 表示 pm 最近 10 条）",
    "  --gen=<需求>     需求落地方案生成（如 --gen=\"合同列表增加按状态筛选\"）",
    "  --help           显示本帮助",
    "",
  ].join("\n");
}

function totalsOf(analyses: RepoAnalysis[]): RunSummary["totals"] {
  const count = (o: RepoAnalysis["outcome"]): number =>
    analyses.filter((a) => a.outcome === o).length;
  return {
    repos: analyses.length,
    wouldUpdate: count("would-update"),
    wouldConflict: count("would-conflict"),
    wouldBlockUntracked: count("would-block-untracked"),
    noNewCommits: count("no-new-commits"),
    skippedPreflight: count("skipped-preflight"),
    fetchFailed: count("fetch-failed"),
    reposWithDirty: analyses.filter((a) => a.dirty.length > 0).length,
  };
}

async function main(): Promise<number> {
  const { mode, doFetch, help, configPath, ask: askQuery, audit: auditArg, gen: genArg } = parseArgs(process.argv.slice(2));
  if (help) {
    process.stdout.write(usage());
    return EXIT_OK;
  }

  // 基本安全门：apply 需要配置显式允许（避免误操作）
  const startedAt = new Date();
  const runId = `${dateStamp(startedAt)}-${String(startedAt.getTime()).slice(-6)}`;

  let config;
  const effectiveConfigPath = configPath ?? configPathOf(PROJECT_DIR);
  try {
    config = loadConfigFromFile(effectiveConfigPath);
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`[配置错误] ${err.message}\n`);
      process.stderr.write(`配置文件: ${effectiveConfigPath}\n`);
      return EXIT_FATAL;
    }
    throw err;
  }

  ensurePaths(config);

  const guard = new SwitchGuard(config.switches);

  // ★ 安全门：apply 需要开关显式允许
  if (mode === "apply") {
    const canPull = guard.canPull();
    if (!canPull.allowed) {
      process.stderr.write(`[拒绝执行] ${canPull.reason}\n`);
      process.stderr.write("决策链：" + canPull.chain.join(" → ") + "\n");
      process.stderr.write(
        "\n提示：在 config.json 里把 switches.master 与 switches.pull.enabled 改为 true。\n",
      );
      return EXIT_FATAL;
    }
  }

  const logger = new Logger(config.paths.logs, runId);

  // ============================================================
  //  K4'：知识库问答（独立入口，不跑拉取流程）
  // ============================================================
  if (askQuery !== null) {
    const kbDir = path.join(PROJECT_DIR, "kb");
    logger.info(`[ask] 问题：${askQuery}`);
    const commits = loadKbCommits(kbDir);
    if (commits.length === 0) {
      process.stderr.write(
        "[知识库为空] 请先运行一次带 switches.kb=true 的任务以构建知识库。\n",
      );
      return EXIT_FATAL;
    }
    logger.info(`[ask] 知识库：${commits.length} 条提交`);
    const search = new KbSearch(commits);
    logger.info(`[ask] 索引：${search.size} 个需求`);

    const result = await askKb(askQuery, search, {
      guard,
      piExe: config.piExe,
      ai: config.ai,
      timeoutMs: config.aiTimeoutMs,
      model: config.model,
      repoRoot: config.repoRoot,
      kbDir,
      maxFiles: 6,
      maxCharsPerFile: 20000,
    }, logger);

    const report = renderAskReport(result);
    fs.mkdirSync(config.paths.reports, { recursive: true });
    const rf = path.join(config.paths.reports, `ask-${runId}.md`);
    fs.writeFileSync(rf, report, "utf8");
    fs.writeFileSync(path.join(config.paths.reports, "ask-latest.md"), report, "utf8");

    // 输出到控制台
    process.stdout.write("\n" + (result.answer ?? `（未得到回答：${result.error}）`) + "\n\n");
    logger.info(`[ask] 报告：${rf}`);
    logger.info(`[ask] 耗时 ${Math.round(result.durationMs / 1000)} 秒`);
    await logger.close();
    return result.ok ? EXIT_OK : EXIT_NEEDS_ATTENTION;
  }

  logger.info(`模式=${mode} fetch=${doFetch} 仓库根=${config.repoRoot}`);
  logger.info(`git=${config.gitExe}`);

  // 打印开关状态（每次运行都留痕）
  logger.info("[switches] 当前开关状态：");
  for (const row of guard.describe()) {
    logger.info(`  ${row.name} = ${row.value}   ${row.effect}`);
  }

  const git = new Git(config.gitExe, config.gitTimeoutMs);
  const channels = buildChannels(config);

  // ============================================================
  //  K6：需求落地方案生成
  // ============================================================
  if (genArg !== null) {
    const kbDir = path.join(PROJECT_DIR, "kb");
    logger.info(`[gen] 需求：${genArg}`);
    const commits = loadKbCommits(kbDir);
    if (commits.length === 0) {
      process.stderr.write("[知识库为空] 请先运行一次带 switches.kb=true 的任务。\n");
      return EXIT_FATAL;
    }
    const search = new KbSearch(commits);
    const result = await generateCode(genArg, search, {
      guard,
      piExe: config.piExe,
      ai: config.ai,
      timeoutMs: config.aiTimeoutMs,
      model: config.model,
      repoRoot: config.repoRoot,
      kbDir,
      maxFiles: 6,
      maxCharsPerFile: 20000,
      allCommits: commits,
      promptTemplate: path.join(PROJECT_DIR, "prompts", "gen.md"),
    }, logger);

    const report = renderGenReport(result);
    fs.mkdirSync(config.paths.reports, { recursive: true });
    const rf = path.join(config.paths.reports, `gen-${runId}.md`);
    fs.writeFileSync(rf, report, "utf8");
    fs.writeFileSync(path.join(config.paths.reports, "gen-latest.md"), report, "utf8");

    if (!result.ok) {
      process.stderr.write(`[生成失败] ${result.error ?? "未知"}\n`);
    } else {
      process.stdout.write(
        `\n需求类型：${result.reqType ?? "-"}\n` +
          `影响面：${result.changes.length} 处（新增 ${result.changes.filter((c) => c.action === "新增").length} / ` +
          `修改 ${result.changes.filter((c) => c.action === "修改").length} / ` +
          `可能需改 ${result.changes.filter((c) => c.action === "可能需改").length}）\n` +
          `代码片段：${result.snippets.length} 个　待确认问题：${result.questions.length} 个\n` +
          `完整方案：${rf}\n\n`,
      );
    }
    logger.info(`[gen] 完成，耗时 ${Math.round(result.durationMs / 1000)} 秒`);
    await logger.close();
    return result.ok ? EXIT_OK : EXIT_NEEDS_ATTENTION;
  }

  // ============================================================
  //  K5：提交审计
  //  范围格式：<仓库>[:<条数>]  例如 pm:10 / common:5
  // ============================================================
  if (auditArg !== null) {
    logger.info(`[audit] 范围：${auditArg}`);
    const [repoPart = "", numPart = "5"] = auditArg.split(":");
    const repoName = repoPart.trim();
    const limit = Math.max(1, Math.min(Number(numPart) || 5, 50));
    if (repoName === "") {
      process.stderr.write("用法：--audit=<仓库>[:<条数>]，例如 --audit=pm:10\n");
      return EXIT_FATAL;
    }

    const repoPath = `${config.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
    let shas: string[] = [];
    try {
      const raw = await git.raw(repoPath, [
        "log", "--no-merges", `-n${limit}`, "--pretty=format:%H",
      ]);
      shas = raw.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    } catch (err) {
      process.stderr.write(`[审计失败] 无法读取 ${repoName} 的提交：${(err as Error).message}\n`);
      return EXIT_FATAL;
    }
    if (shas.length === 0) {
      process.stderr.write(`[审计失败] ${repoName} 没有可审计的提交\n`);
      return EXIT_FATAL;
    }
    logger.info(`[audit] 将审计 ${shas.length} 条提交（每条一次 AI 调用）`);

    const audits = [];
    for (let i = 0; i < shas.length; i++) {
      const sha = shas[i];
      if (!sha) continue;
      logger.info(`[audit] [${i + 1}/${shas.length}] ${repoName}/${sha.slice(0, 8)} ...`);
      const a = await auditCommit(git, repoName, sha, {
        guard,
        piExe: config.piExe,
        ai: config.ai,
        timeoutMs: config.aiTimeoutMs,
        model: config.model,
        repoRoot: config.repoRoot,
        maxDiffChars: 40000,
        maxCommits: limit,
        promptTemplate: path.join(PROJECT_DIR, "prompts", "audit.md"),
      }, logger);
      audits.push(a);
      logger.info(
        `[audit]   ${a.ok ? `发现 ${a.findings.length} 条问题` : `失败：${a.error}`}`,
      );
    }

    const report = renderAuditReport(audits, {
      scope: `${repoName} 最近 ${shas.length} 条提交`,
      generatedAt: new Date().toISOString(),
    });
    fs.mkdirSync(config.paths.reports, { recursive: true });
    const rf = path.join(config.paths.reports, `audit-${runId}.md`);
    fs.writeFileSync(rf, report, "utf8");
    fs.writeFileSync(path.join(config.paths.reports, "audit-latest.md"), report, "utf8");

    const totalFindings = audits.reduce((s2, a) => s2 + a.findings.length, 0);
    const high = audits.reduce((s2, a) => s2 + a.findings.filter((f) => f.level === "high").length, 0);
    process.stdout.write(
      `\n审计 ${audits.length} 条提交：发现 🔴高 ${high} / 共 ${totalFindings} 条问题\n` +
        `完整报告：${rf}\n\n`,
    );
    await logger.close();
    return EXIT_OK;
  }


  try {
    // ---- M2 仓库发现
    const discovered = await discoverRepos(config, git);
    logger.info(`发现 ${discovered.repos.length} 个仓库，跳过 ${discovered.skipped.length} 个目录`);
    for (const s of discovered.skipped) logger.debug(`  跳过 ${s.name}: ${s.reason}`);

    if (discovered.repos.length === 0) {
      logger.error("未发现任何仓库，请检查 config.repoRoot");
      return EXIT_FATAL;
    }

    // ---- 逐仓库探测（串行：远端 example.invalid 需限速；仓库之间无关联）
    const analyses: RepoAnalysis[] = [];
    const total = discovered.repos.length;
    for (let i = 0; i < total; i++) {
      const repo = discovered.repos[i];
      if (!repo) continue;
      const t0 = Date.now();
      let analysis: RepoAnalysis;
      try {
        analysis = await probeRepo(repo, git, { doFetch });
      } catch (err) {
        analysis = {
          repo,
          outcome: "fetch-failed",
          remoteSha: null,
          ahead: 0,
          behind: 0,
          preflight: { repo, ok: true, issues: [], stashCount: 0 },
          dirty: [],
          dirtyTrackedCount: 0,
          dirtyUntrackedCount: 0,
          remoteChanges: [],
          incomingCommits: [],
          collision: { tracked: [], untracked: [] },
          notes: [],
          error: (err as Error).message,
        };
      }
      analyses.push(analysis);
      logger.info(
        `[${i + 1}/${total}] ${repo.name} (${repo.branch ?? "detached"}) -> ${analysis.outcome}` +
          ` | behind=${analysis.behind} dirty=${analysis.dirty.length}` +
          ` overlap=${analysis.collision.tracked.length}` +
          ` untrackedHit=${analysis.collision.untracked.length}` +
          ` | ${Date.now() - t0}ms`,
      );
    }

    // ---- M11 需求聚合
    const { requirements, truncatedFileLookup } = await buildRequirements(
      analyses,
      config,
      git,
      { maxCommitFileLookups: 400 },
    );
    if (truncatedFileLookup) {
      logger.warn("提交文件明细采集达到预算上限，部分需求的文件列表不完整");
    }

    const finishedAt = new Date();

    // ============================================================
    //  apply 模式：预检之后，对满足条件的仓库执行拉取
    // ============================================================
    if (mode === "apply") {
      return await runApply({
        config,
        git,
        logger,
        channels,
        analyses,
        requirements,
        startedAt,
        runId,
        guard,
      });
    }

    // ============================================================
    //  K1'/K2'/K3'：知识库累积（两种模式都执行，受 switches.kb 控制）
    //  ★ 复用已 fetch 的数据，不额外执行 git 命令
    // ============================================================
    const kbSw = guard.canWriteKb();
    if (kbSw.allowed) {
      logger.info("[kb] 开始知识库累积 ...");
      const kb = await runKb(git, logger, guard, {
        kbDir: path.join(PROJECT_DIR, "kb"),
        repoRoot: config.repoRoot,
        repos: [],
        incremental: true,
        maxCommitsPerRepo: 0,
        minDocScore: 1.5,
        maxDocs: 800,
        knowledge: config.knowledge,
      });
      if (kb.ok) {
        logger.info(
          `[kb] 完成：新增 ${kb.newCommits} 条，累计 ${kb.totalCommits} 条，` +
            `${kb.requirements} 个需求 / ${kb.modules} 个模块（${Math.round(kb.durationMs / 1000)}秒）`,
        );
        logger.info(`[kb] 总文档：${kb.indexFile}`);
      } else {
        logger.warn(`[kb] 未完成：${kb.error}`);
      }
    } else {
      logger.info(`[kb] 跳过：${kbSw.reason}`);
    }

    const totals = totalsOf(analyses);
    // dry-run 下 hasProblem 只反映"值得你关注"的情况，不代表失败
    const hasProblem = totals.wouldConflict > 0 || totals.wouldBlockUntracked > 0 || totals.fetchFailed > 0;

    const summary: RunSummary = {
      mode,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: finishedAt.getTime() - startedAt.getTime(),
      repoRoot: config.repoRoot,
      totals,
      analyses,
      requirements,
      hasProblem,
    };

    // ---- 报告落盘（reports 目录在仓库之外）
    const reportText = renderReport(summary);
    fs.mkdirSync(config.paths.reports, { recursive: true });
    const stamp = `${dateStamp(startedAt)}-${String(startedAt.getTime()).slice(-6)}`;
    const reportFile = path.join(config.paths.reports, `${stamp}.md`);
    fs.writeFileSync(reportFile, reportText, "utf8");
    fs.writeFileSync(path.join(config.paths.reports, "latest.md"), reportText, "utf8");
    logger.info(`报告已写入: ${reportFile}`);

    // ---- 审计
    const auditFile = writeAudit(config, summary);
    logger.info(`审计已写入: ${auditFile}`);

    // ---- 告警：成功静默，仅在有问题时产出
    if (hasProblem) {
      const problemRepos = analyses.filter(
        (a) =>
          a.outcome === "would-conflict" ||
          a.outcome === "would-block-untracked" ||
          a.outcome === "fetch-failed",
      );
      const failures = await dispatch(channels, {
        level: "warn",
        title: `拉取预检发现 ${problemRepos.length} 个仓库需关注`,
        source: "run",
        body:
          `模式: ${mode}\n\n` +
          problemRepos.map((a) => `- ${a.repo.name}: ${a.outcome}`).join("\n") +
          `\n\n完整报告: ${reportFile}\n`,
      });
      for (const f of failures) logger.warn(`告警通道 ${f.channel} 发送失败: ${f.error}`);
    } else {
      logger.info("全部仓库无异常，按策略静默（不产出告警）");
    }

    // ---- 摘要打印
    logger.info(
      `完成: 可更新=${totals.wouldUpdate} 预判重叠=${totals.wouldConflict} ` +
        `未跟踪挡住=${totals.wouldBlockUntracked} 无新提交=${totals.noNewCommits} ` +
        `跳过=${totals.skippedPreflight} 失败=${totals.fetchFailed}`,
    );
    logger.info(`需求条目: ${requirements.length}`);
    logger.info(`退出码: ${hasProblem ? EXIT_NEEDS_ATTENTION : EXIT_OK}`);

    return hasProblem ? EXIT_NEEDS_ATTENTION : EXIT_OK;
  } finally {
    await logger.close();
  }
}

// ---------------------------------------------------------------- apply 模式

interface ApplyDeps {
  config: Config;
  git: Git;
  logger: Logger;
  channels: NotifyChannel[];
  analyses: RepoAnalysis[];
  requirements: Requirement[];
  startedAt: Date;
  runId: string;
  guard: SwitchGuard;
}

/**
 * apply 模式主流程。
 *
 * 只对 outcome === "would-update" 的仓库执行 merge，其余一律跳过并记录原因。
 * 每个仓库包在锁里，且每仓库的异常都不会影响其他仓库。
 */
async function runApply(deps: ApplyDeps): Promise<number> {
  const { config, git, logger, channels, analyses, requirements, startedAt, runId, guard } = deps;

  // state.json 放在工程根（与 config.json 同级），不在任何仓库内
  const state = new StateStore(path.posix.join(PROJECT_DIR.replace(/\\/g, "/"), "state.json"));
  const locks: RepoLock[] = [];
  installLockCleanup(locks);

  const merges: RepoMergeOutcome[] = [];

  const candidates = analyses.filter((a) => a.outcome === "would-update").length;
  logger.info(`[apply] 开始拉取：共 ${analyses.length} 个仓库，其中 ${candidates} 个为可拉取候选`);

  for (const a of analyses) {
    const repoName = a.repo.name;
    const lock = new RepoLock(config.paths.locks, repoName);
    locks.push(lock);

    // ---- 仓库锁
    const got = lock.acquire();
    if (!got.ok) {
      const h = got.holder;
      merges.push({
        repo: repoName,
        attempt: "skipped-locked",
        newHeadSha: null,
        headBefore: a.repo.headSha,
        backupDir: null,
        backupPatchBytes: 0,
        verify: null,
        restored: false,
        notes: [
          `仓库被锁占用：pid=${h?.pid ?? "?"} 于 ${h?.startedAt ?? "?"} 持有`,
          "若是上次进程被强杀留下的陈旧锁（超过 10 分钟），会被自动抢占；否则请稍后重试。",
        ],
        durationMs: 0,
      });
      logger.warn(`[apply] ${repoName}: 跳过（仓库被锁占用）`);
      continue;
    }

    try {
      // ---- 幂等：同一远端 SHA 已成功处理过则跳过
      if (a.outcome === "would-update" && state.canSkip(repoName, a.remoteSha, a.repo.headSha)) {
        merges.push({
          repo: repoName,
          attempt: "skipped-idempotent",
          newHeadSha: null,
          headBefore: a.repo.headSha,
          backupDir: null,
          backupPatchBytes: 0,
          verify: null,
          restored: false,
          notes: [`远端 SHA ${a.remoteSha?.slice(0, 8)} 已成功处理过，跳过`],
          durationMs: 0,
        });
        logger.info(`[apply] ${repoName}: 跳过（幂等）`);
        continue;
      }

      // ---- 执行拉取
      const r = await mergeRepo(git, logger, a, {
        backupRoot: config.paths.backups,
        runId,
        timeoutMs: config.gitTimeoutMs,
      });
      merges.push({
        repo: r.repo,
        attempt: r.attempt,
        newHeadSha: r.newHeadSha,
        headBefore: a.repo.headSha,
        backupDir: r.backup?.dir ?? null,
        backupPatchBytes: r.backup?.patchBytes ?? 0,
        verify: r.verify,
        restored: r.restored,
        notes: r.notes,
        durationMs: r.durationMs,
        ...(r.error ? { error: r.error } : {}),
      });

      if (r.attempt === "merged" && a.remoteSha !== null && r.newHeadSha !== null) {
        state.record(repoName, a.remoteSha, r.newHeadSha);
      }

      logger.info(
        `[apply] ${repoName}: ${r.attempt}` +
          (r.newHeadSha ? ` ${a.repo.headSha.slice(0, 8)}->${r.newHeadSha.slice(0, 8)}` : "") +
          ` | ${r.durationMs}ms`,
      );
    } catch (err) {
      // 单仓库异常不得影响其他仓库
      merges.push({
        repo: repoName,
        attempt: "merge-failed",
        newHeadSha: null,
        headBefore: a.repo.headSha,
        backupDir: null,
        backupPatchBytes: 0,
        verify: null,
        restored: false,
        notes: ["该仓库处理时抛出未预期异常，已隔离；其他仓库不受影响"],
        error: (err as Error).message,
        durationMs: 0,
      });
      logger.error(`[apply] ${repoName}: 异常 ${(err as Error).message}`);
    } finally {
      lock.release();
    }
  }

  state.save();

  // ============================================================
  //  P3a：对「跳过·有重叠」的仓库做消解尝试（不落盘，只出建议）
  // ============================================================
  const overlapRepos = merges
    .filter((m) => m.attempt === "skipped-overlap")
    .map((m) => m.repo);

  const resolutions: RepoResolution[] = [];
  const canResolve = guard.canResolve();
  if (overlapRepos.length > 0 && !canResolve.allowed) {
    logger.info(`[resolve] 跳过消解：${canResolve.reason}`);
  }
  if (overlapRepos.length > 0 && canResolve.allowed) {
    logger.info(`[resolve] 对 ${overlapRepos.length} 个有重叠的仓库做隔离消解（worktree 实验室）`);
    const resolveOpts: ResolveOptions = {
      // ★ 落盘由开关决定；这里传 guard，由 apply.ts 逐文件判定
      apply: guard.canApplyAny().allowed,
      archiveRoot: config.paths.conflicts,
      runId,
      rerereEnabled: guard.canUseRerere().allowed,
      repoRoot: config.repoRoot,
      layers: {
        union: guard.canUseUnion().allowed,
        pureAdd: guard.canUsePureAdd().allowed,
      },
      ai: {
        enabled: guard.canUseAi().allowed,
        piExe: config.piExe,
        ai: config.ai,
        timeoutMs: config.aiTimeoutMs,
        model: config.model,
        promptTemplate: path.join(PROJECT_DIR, "prompts", "merge-conflict.md"),
      },
      guard,
      backupRoot: config.paths.backups,
    };
    // ---- merge-tree 能力探测（只作增强，不支持就用 worktree 方案）
    const probeRepo = analyses[0]?.repo.path ?? config.repoRoot;
    const capability = await probeMergeTree(config.gitExe, probeRepo);
    logger.info(`[isolation] ${capability.version}：${capability.detail}`);

    for (const repoName of overlapRepos) {
      try {
        const analysis = analyses.find((a) => a.repo.name === repoName);
        const remoteRef = analysis ? `origin/${analysis.repo.branch as string}` : null;
        const repoPath = analysis?.repo.path ?? `${config.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;

        // ★ 隔离真实合并：在临时 worktree 里把本地未提交状态提交成快照后
        //   再做普通三方合并，得到标准 stage1/2/3 语义。
        //   业务仓库只被读取，冲突内容与临时目录全部在系统临时区。
        let isolated: Awaited<ReturnType<typeof runIsolatedMerge>> | null = null;
        if (remoteRef) {
          const isoStarted = Date.now();
          isolated = await runIsolatedMerge({
            gitExe: config.gitExe,
            repoPath,
            repoName,
            remoteRef,
            runId,
            artifactRoot: config.paths.backups,
          });
          for (const d of isolated.diagnostics) logger.info(`[isolation] ${repoName}: ${d}`);
          logger.info(`[isolation] ${repoName}: 隔离合并耗时 ${Date.now() - isoStarted}ms`);
          if (!isolated.ok) logger.warn(`[isolation] ${repoName}: 隔离合并失败 ${isolated.error}`);
          else if (isolated.clean) {
            logger.info(
              `[isolation] ${repoName}: 真实合并干净（预判重叠但实际无冲突）` +
                (isolated.mergedPatchFile ? `，待审补丁 ${isolated.mergedPatchFile}` : ""),
            );
          }
        }

        const rr = await resolveRepo(repoName, git, logger, {
          ...resolveOpts,
          ...(isolated && isolated.conflicts.length > 0 ? { isolatedSides: isolated.conflicts } : {}),
          ...(analysis
            ? {
                preview: {
                  files: analysis.collision.tracked,
                  remoteRef: `origin/${analysis.repo.branch as string}`,
                },
              }
            : {}),
        });
        resolutions.push(rr);
      } catch (err) {
        logger.error(`[resolve] ${repoName}: ${(err as Error).message}`);
      }
    }
  }

  // ============================================================
  //  P3c/P3d：落盘（受开关控制，逐文件判定）
  // ============================================================
  const applyResults: RepoApplyResult[] = [];
  const canApply = guard.canApplyAny();
  if (resolutions.length > 0) {
    if (!canApply.allowed) {
      logger.info(`[apply-resolved] 不落盘：${canApply.reason}`);
      if (guard.shouldWriteSuggested()) {
        logger.info("[apply-resolved] 将写 .suggested 文件供人工参考");
      }
    } else {
      logger.info(`[apply-resolved] 落盘已启用（${canApply.reason}）`);
    }

    for (const rr of resolutions) {
      try {
        const ar = await applyRepo(rr.repo, git, rr.files, {
          guard,
          repoRoot: config.repoRoot,
          runId,
          backupRoot: config.paths.backups,
          logger,
          ...(config.verify.enabled
            ? {
                verify: async () => {
                  const vr = await verifyRepo(config.repoRoot, rr.repo, config.verify);
                  logger.info(`[verify] ${rr.repo}: ${vr.outcome} — ${vr.detail.slice(0, 200)}`);
                  return {
                    block: verifyBlocks(vr, config.verify),
                    detail: vr.detail,
                    outcome: vr.outcome,
                  };
                },
              }
            : {}),
        });
        applyResults.push(ar);
      } catch (err) {
        logger.error(`[apply-resolved] ${rr.repo}: ${(err as Error).message}`);
      }
    }

    const w = applyResults.reduce((s2, a) => s2 + a.written, 0);
    const sg = applyResults.reduce((s2, a) => s2 + a.suggested, 0);
    const f = applyResults.reduce((s2, a) => s2 + a.failed, 0);
    logger.info(`[apply-resolved] 落盘 ${w} / 建议文件 ${sg} / 失败 ${f}`);
  }

  const finishedAt = new Date();
  const totals = {
    repos: merges.length,
    merged: merges.filter((m) => m.attempt === "merged").length,
    skippedOverlap: merges.filter((m) => m.attempt === "skipped-overlap").length,
    skippedUntracked: merges.filter((m) => m.attempt === "skipped-untracked").length,
    skippedNotBehind: merges.filter((m) => m.attempt === "skipped-not-behind").length,
    skippedLocked: merges.filter((m) => m.attempt === "skipped-locked").length,
    skippedIdempotent: merges.filter((m) => m.attempt === "skipped-idempotent").length,
    backupFailed: merges.filter((m) => m.attempt === "backup-failed").length,
    mergeFailed: merges.filter((m) => m.attempt === "merge-failed").length,
    verifyFailedRestored: merges.filter((m) => m.attempt === "verify-failed-restored").length,
    verifyFailedUnrestored: merges.filter((m) => m.attempt === "verify-failed-unrestored").length,
  };

  const hasFatal = totals.verifyFailedUnrestored > 0 || totals.backupFailed > 0;
  const hasProblem =
    hasFatal ||
    totals.skippedOverlap > 0 ||
    totals.skippedUntracked > 0 ||
    totals.mergeFailed > 0 ||
    totals.verifyFailedRestored > 0;

  const summary: ApplySummary = {
    mode: "apply",
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    repoRoot: config.repoRoot,
    analyses,
    merges,
    requirements,
    totals,
    hasProblem,
    hasFatal,
  };

  // ---- 报告
  const reportText = renderApplyReport(summary);
  fs.mkdirSync(config.paths.reports, { recursive: true });
  const stamp = `${dateStamp(startedAt)}-${String(startedAt.getTime()).slice(-6)}`;
  const reportFile = path.join(config.paths.reports, `${stamp}.md`);
  fs.writeFileSync(reportFile, reportText, "utf8");
  fs.writeFileSync(path.join(config.paths.reports, "latest.md"), reportText, "utf8");
  logger.info(`报告已写入: ${reportFile}`);

  const auditFile = writeApplyAudit(config, summary);
  logger.info(`审计已写入: ${auditFile}`);

  // ---- P3a 消解报告（若有冲突）
  const resolveReportText = renderResolveReport(resolutions, {
    runId,
    archiveRoot: config.paths.conflicts,
    rerereEnabled: guard.canUseRerere().allowed,
    applyResults,
    switches: guard.describe(),
    canApplyAny: canApply,
  });
  const resolveReportFile = path.join(config.paths.reports, `${path.basename(reportFile, ".md")}-resolve.md`);
  fs.writeFileSync(resolveReportFile, resolveReportText, "utf8");
  logger.info(`消解报告已写入: ${resolveReportFile}`);

  const totalAuto = resolutions.reduce((s, r) => s + r.autoMergeable, 0);
  const totalHuman = resolutions.reduce((s, r) => s + r.needsHuman, 0);
  if (resolutions.length > 0) {
    logger.info(
      `[resolve] 冲突文件 ${resolutions.reduce((s, r) => s + r.conflicted, 0)} 个：` +
        `门禁全过 ${totalAuto} 个（可自动）/ 需人工 ${totalHuman} 个`,
    );
    logger.info("[resolve] ⚠️ P3a 不落盘，结论仅供参考");
  }

  // ---- 告警：成功静默
  if (hasProblem) {
    const bad = merges.filter(
      (m) =>
        m.attempt === "verify-failed-unrestored" ||
        m.attempt === "backup-failed" ||
        m.attempt === "merge-failed" ||
        m.attempt === "verify-failed-restored",
    );
    const quiet = merges.filter(
      (m) => m.attempt === "skipped-overlap" || m.attempt === "skipped-untracked",
    );
    const failures = await dispatch(channels, {
      level: hasFatal ? "error" : "warn",
      title: hasFatal
        ? `拉取有致命问题：${bad.length} 个仓库需立即人工处理`
        : `拉取完成，${bad.length + quiet.length} 个仓库需关注`,
      source: "run",
      body:
        `模式: apply\n\n` +
        (bad.length
          ? `**需人工处理**\n${bad.map((m) => `- ${m.repo}: ${m.attempt}`).join("\n")}\n\n`
          : "") +
        (quiet.length
          ? `**已跳过（未动工作区）**\n${quiet.map((m) => `- ${m.repo}: ${m.attempt}`).join("\n")}\n\n`
          : "") +
        `完整报告: ${reportFile}\n`,
    });
    for (const f of failures) logger.warn(`告警通道 ${f.channel} 发送失败: ${f.error}`);
  } else {
    logger.info("全部仓库处理完毕，无异常，按策略静默（不产出告警）");
  }

  logger.info(
    `[apply] 完成: 已拉取=${totals.merged} 跳过重叠=${totals.skippedOverlap} ` +
      `跳过未跟踪=${totals.skippedUntracked} 无新提交=${totals.skippedNotBehind} ` +
      `幂等跳过=${totals.skippedIdempotent} 备份失败=${totals.backupFailed} ` +
      `拉取失败=${totals.mergeFailed} 已还原=${totals.verifyFailedRestored} ` +
      `还原不完整=${totals.verifyFailedUnrestored}`,
  );
  logger.info(`退出码: ${hasFatal ? EXIT_FATAL : hasProblem ? EXIT_NEEDS_ATTENTION : EXIT_OK}`);

  return hasFatal ? EXIT_FATAL : hasProblem ? EXIT_NEEDS_ATTENTION : EXIT_OK;
}

main()
  .then((code) => process.exit(code))
  .catch(async (err: unknown) => {
    process.stderr.write(`[致命错误] ${(err as Error).stack ?? String(err)}\n`);
    process.exit(EXIT_FATAL);
  });
