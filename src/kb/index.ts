/**
 * K1'/K2'/K3' 知识库主流程 —— 挂到每日运行上。
 *
 * ★ 挂载位置：拉取之后（复用 fetch 已拿到的数据，不额外执行 git 命令）
 * ★ 开关控制：switches.kb（默认关闭）
 * ★ 增量：状态记在 kb/state.json，只处理新提交
 *
 * 实测背景：
 *   · 2022 年新增代码行现在仍存活 76%，2026 年 99.5% → 项目是渐进演化
 *   · 52% 的文件从未被再次修改 → 这部分知识无矛盾风险
 *   · 297 条提交（2.5%）含"推翻类"词 → 可自动标 superseded
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "../git";
import type { Logger } from "../logger";
import type { SwitchGuard } from "../switches";
import {
  extractCommits,
  loadAlias,
  resolveProject,
  type KbCommit,
} from "./extract";
import { computeValidity, writeKbDocs, groupByRequirement, groupByModule } from "./build";
import { loadProjectContext, saveProjectContext } from "./context";
import { extractKnowledge, writeKnowledge, writeImportanceIndex, type KnowledgeOptions } from "./knowledge";

export interface KbOptions {
  kbDir: string;
  repoRoot: string;
  /** 只处理这些仓库；空 = 全部 */
  repos: string[];
  /** 增量：跳过已处理的 sha */
  incremental: boolean;
  /** 首次全量回填时限制每仓库条数（0 = 不限） */
  maxCommitsPerRepo: number;
  /** 生成独立文档的最低重要度（默认 1.5） */
  minDocScore: number;
  /** 最多生成多少篇独立文档（默认 800） */
  maxDocs: number;
  /** 表/接口知识抽取的取舍参数（来自 config.knowledge） */
  knowledge?: Partial<Omit<KnowledgeOptions, "repoRoot">>;
}

export interface KbRunResult {
  ok: boolean;
  /** 本次新增处理的提交数 */
  newCommits: number;
  /** 累计提交数 */
  totalCommits: number;
  requirements: number;
  modules: number;
  indexFile: string;
  durationMs: number;
  error?: string;
}

interface KbState {
  version: number;
  /** 已处理过的 sha */
  processed: string[];
  lastRunAt: string;
  totalCommits: number;
}

function loadState(file: string): KbState {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8")) as KbState;
    if (d && Array.isArray(d.processed)) return d;
  } catch {
    /* 全新 */
  }
  return { version: 1, processed: [], lastRunAt: "", totalCommits: 0 };
}

function saveState(file: string, st: KbState): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(st, null, 2), "utf8");
}

/** 全部历史提交的缓存（用于生效性判定 —— 需要"之后被改过几次"） */
function loadAllEntriesCache(file: string): KbCommit[] {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf8")) as { commits: KbCommit[] };
    return d.commits ?? [];
  } catch {
    return [];
  }
}

function saveAllEntriesCache(file: string, commits: KbCommit[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, commits }), "utf8");
}

/**
 * 运行知识库。
 *
 * ★ 只读：只用 git log（读本地对象库），不 fetch、不写仓库。
 */
export async function runKb(
  git: Git,
  logger: Logger,
  guard: SwitchGuard,
  opts: KbOptions,
): Promise<KbRunResult> {
  const started = Date.now();
  const fail = (error: string): KbRunResult => ({
    ok: false,
    newCommits: 0,
    totalCommits: 0,
    requirements: 0,
    modules: 0,
    indexFile: "",
    durationMs: Date.now() - started,
    error,
  });

  // ---- 开关判定（唯一入口）
  const sw = guard.canWriteKb();
  if (!sw.allowed) {
    logger.info(`[kb] 跳过：${sw.reason}`);
    return fail(sw.reason);
  }

  try {
    fs.mkdirSync(opts.kbDir, { recursive: true });
    const stateFile = path.posix.join(opts.kbDir, "state.json");
    const cacheFile = path.posix.join(opts.kbDir, "cache.json");
    const st = loadState(stateFile);
    // Derive the cursor from durable data, not a separate state file that may be ahead
    // after a failed cache write. Keys must include repository identity.
    const cached = loadAllEntriesCache(cacheFile);
    const processed = new Set(opts.incremental ? cached.map((c) => `${c.repo}:${c.sha}`) : []);

    const alias = loadAlias(opts.kbDir);
    if (alias.map.size === 0) {
      logger.warn("[kb] 未找到项目别名表 kb/projects.json，全部提交将归入「通用」");
    } else {
      logger.info(`[kb] 项目别名表：${alias.map.size} 个别名`);
    }

    // ---- 提取
    const repos = opts.repos.length > 0 ? opts.repos : listRepos(opts.repoRoot, logger);
    logger.info(`[kb] 扫描 ${repos.length} 个仓库（增量=${opts.incremental}）`);

    const fresh: KbCommit[] = [];
    for (const repo of repos) {
      const cs = await extractCommits(
        git,
        repo,
        {
          repoRoot: opts.repoRoot,
          processed,
          maxCommitsPerRepo: opts.maxCommitsPerRepo,
        },
        logger,
      );
      for (const c of cs) {
        const r = resolveProject(c.subject, alias);
        c.project = r.project;
        c.requirement = r.requirement;
        fresh.push(c);
      }
    }
    logger.info(`[kb] 新提取 ${fresh.length} 条提交`);

    // ---- 合并历史缓存（生效性判定需要全量）
    const allMap = new Map<string, KbCommit>();
    for (const c of cached) allMap.set(`${c.repo}\u0000${c.sha}`, c);
    for (const c of fresh) allMap.set(`${c.repo}\u0000${c.sha}`, c);
    const all = [...allMap.values()];
    logger.info(`[kb] 累计 ${all.length} 条提交`);

    // ---- 生效性判定（K2'）
    const entries = computeValidity(all);
    const groups = groupByRequirement(entries);
    const modules = groupByModule(entries);
    logger.info(
      `[kb] 聚合：${groups.length} 个需求 / ${modules.size} 个模块`,
    );
    const act = groups.filter((g) => g.validity === "active").length;
    const evo = groups.filter((g) => g.validity === "evolved").length;
    const sup = groups.filter((g) => g.validity === "superseded").length;
    logger.info(`[kb] 生效性：有效 ${act} / 已演进 ${evo} / 已推翻 ${sup}`);

    // ---- 生成文档（K1'/K3'）
    const outDir = path.posix.join(opts.kbDir, "docs-auto");
    // ★ 阈值控制文档量：实测全量会产生 8000+ 篇，绝大部分是碎片
    const wr = writeKbDocs(outDir, entries, {
      generatedAt: new Date().toISOString(),
      minScore: opts.minDocScore,
      maxDocs: opts.maxDocs,
    });
    logger.info(`[kb] 已写：${wr.indexFile}（${wr.reqCount} 篇需求文档，${wr.moduleCount} 个模块）`);

    // 当前项目上下文：仓库地图 + 构建入口 + 人工维护文档。
    // 它与历史提交分开保存，避免 AI 把“曾经如此”误当成“当前如此”。
    const projectContext = loadProjectContext(opts.repoRoot, opts.kbDir);
    const contextFile = saveProjectContext(projectContext, opts.kbDir);
    logger.info(`[kb] 当前项目上下文：${contextFile}`);

    // A2/A3：需求重要度分级 + 有取舍的表/接口知识抽取
    const impWrite = writeImportanceIndex(opts.kbDir, entries, new Date().toISOString());
    logger.info(
      `[kb] 重要度分级：高 ${impWrite.high} / 中 ${impWrite.medium} / 低 ${impWrite.low} / 微 ${impWrite.trivial}`,
    );
    const knowledge = extractKnowledge(entries, { repoRoot: opts.repoRoot, ...(opts.knowledge ?? {}) });
    const kw = writeKnowledge(opts.kbDir, knowledge, {
      generatedAt: new Date().toISOString(),
      totalRequirements: groups.length,
    });
    logger.info(
      `[kb] 知识抽取（有取舍）：表 ${kw.tables} / 接口 ${kw.apis}，` +
        `扫描 ${knowledge.scannedFiles} 个文件，略过 ${knowledge.skippedRequirements} 个低重要度需求`,
    );

    // ---- 保存状态与缓存
    st.processed = all.map((c) => `${c.repo}:${c.sha}`);
    st.lastRunAt = new Date().toISOString();
    st.totalCommits = all.length;
    saveAllEntriesCache(cacheFile, all);
    saveState(stateFile, st);

    return {
      ok: true,
      newCommits: fresh.length,
      totalCommits: all.length,
      requirements: groups.length,
      modules: modules.size,
      indexFile: wr.indexFile,
      durationMs: Date.now() - started,
    };
  } catch (err) {
    logger.error(`[kb] 失败：${(err as Error).message}`);
    return fail((err as Error).message);
  }
}

function listRepos(repoRoot: string, logger?: Logger): string[] {
  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  // 同时尝试 Windows 与 WSL 两种路径形式（本工具可能跑在任一侧）
  const candidates: string[] = [root];
  if (/^[A-Za-z]:\//.test(root)) {
    const drive = root[0]?.toLowerCase() ?? "e";
    candidates.push(`/mnt/${drive}/${root.slice(3)}`);
  } else if (root.startsWith("/mnt/")) {
    const drive = (root[5] ?? "e").toUpperCase();
    candidates.push(`${drive}:/${root.slice(7)}`);
  }

  for (const c of candidates) {
    try {
      const es = fs
        .readdirSync(c, { withFileTypes: true })
        .filter((e) => e.isDirectory() && fs.existsSync(`${c}/${e.name}/.git`));
      if (es.length > 0) {
        logger?.debug(`[kb] 仓库根解析为 ${c}，找到 ${es.length} 个仓库`);
        return es.map((e) => e.name).sort();
      }
      logger?.debug(`[kb] ${c} 下未找到 git 仓库`);
    } catch (err) {
      logger?.debug(`[kb] ${c} 不可读：${(err as Error).message}`);
    }
  }
  logger?.warn(`[kb] 无法在 ${repoRoot} 下找到任何 git 仓库`);
  return [];
}
