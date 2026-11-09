/**
 * P3 消解主流程。
 *
 * 阶段划分：
 *   P3a（本文件当前实现）：第 2 层 union + 第 3 层纯新增联合 + 四道门禁
 *                          ★ 一律不落盘，只产出建议报告
 *   P3b：第 4 层 AI 介入（仍不落盘）
 *   P3c/P3d：开启落盘
 *
 * 设计依据：docs/09-P3方案-AI冲突消解.md
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type {
  FileResolution,
  RepoResolution,
  ResolveAttempt,
  ConflictSides,
  ConflictClassification,
} from "../types";
import type { Git } from "../git";
import type { Logger } from "../logger";
import {
  classifyConflict,
  unionMerge,
  unionPureAdd,
} from "./classify";
import { runAllGates } from "./gates";
import { inspectConflictLanguage } from "../languages/conflict-providers";
import { aiResolve, type AiResolveOptions } from "./ai";
import type { SwitchGuard } from "../switches";

export interface ResolveOptions {
  /** ★ P3a 恒为 false：绝不写工作区 */
  apply: boolean;
  /** 冲突原文留档根目录 */
  archiveRoot: string;
  /** 本次运行标识 */
  runId: string;
  /** 是否启用 rerere（默认 false，见 docs/12） */
  rerereEnabled: boolean;
  /** 仓库根目录（不再硬编码，便于测试场与多环境） */
  repoRoot: string;
  /**
   * 第 4 层 AI（P3b）。
   * 缺省或 enabled=false 时跳过该层。
   * ★ 即使启用，P3b 阶段仍不落盘。
   */
  ai?: AiResolveOptions;
  /** 供 AI 参考的上下文 */
  context?: {
    /** 远端近期提交首行（每个仓库） */
    remoteCommits?: string;
    /** 本地最近提交的 body */
    localBody?: string;
  };
  /** 分层开关（由 SwitchGuard 判定后传入） */
  layers?: { union: boolean; pureAdd: boolean };
  /** 开关判定器（落盘时逐文件判定） */
  guard?: SwitchGuard;
  /**
   * 隔离 worktree 得到的真实冲突三方内容（优先于 preview）。
   * 语义为标准三方：stage1=base、stage2=local、stage3=remote。
   */
  isolatedSides?: ConflictSides[];
  /**
   * 尚未执行 merge 时，对预判重叠文件构造 HEAD / remote / worktree 三方预览。
   * 该来源只允许分析和生成 .suggested，禁止直接覆盖原文件。
   */
  preview?: {
    files: string[];
    remoteRef: string;
  };
  /** 落盘备份根目录 */
  backupRoot?: string;
}

/** 第 2 层：union 合并（仅顺序无关文件） */
function tryLayer2(sides: ConflictSides, cls: ConflictClassification): ResolveAttempt {
  const layerName = "第2层·union合并";
  if (cls.cls !== "B-unordered") {
    return {
      layer: 2,
      layerName,
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: `分类为 ${cls.cls}，不适用 union`,
    };
  }
  const content = unionMerge(sides);
  return {
    layer: 2,
    layerName,
    produced: true,
    content,
    // union 是确定性操作，置信度直接给 high
    confidence: "high",
    decision: "auto-merge",
    rationale: "顺序无关文件，取双方行并集并去重",
  };
}

/** 第 3 层：纯新增联合（含 AI 复核位，P3a 先走确定性） */
function tryLayer3(sides: ConflictSides, cls: ConflictClassification): ResolveAttempt {
  const layerName = "第3层·纯新增联合";
  if (cls.cls !== "A-pure-add" && cls.cls !== "C-reorder") {
    return {
      layer: 3,
      layerName,
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: `分类为 ${cls.cls}，不适用纯新增联合`,
    };
  }
  if (cls.cls === "C-reorder") {
    // 行集合相同：取远端版本即可（内容等价）
    return {
      layer: 3,
      layerName,
      produced: true,
      content: sides.remote,
      confidence: "high",
      decision: "auto-merge",
      rationale: "双方行集合相同仅顺序不同，取远端版本",
    };
  }
  const content = unionPureAdd(sides);
  if (content === null) {
    return {
      layer: 3,
      layerName,
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: "无法确定插入位置，降级",
    };
  }
  // ★ 实测缺陷补丁：并集可能凭空多出同名声明。
  //   隔离合并的基线可能落后于某一侧（快照提交的父），
  //   此时“双方把同一行改成不同值”会表现成「双方纯新增」，
  //   并集会写出：private String state = "2"; private String state = "3";
  //   这在 Java 中是编译错误。此处直接降级，不靠门禁兼底。
  if (
    (inspectConflictLanguage(sides.file, sides, content).checks?.duplicated.length ?? 0) > 0
  ) {
    return {
      layer: 3,
      layerName,
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: "并集会产生重复声明（同名字段/方法），降级给 AI 或人工",
    };
  }
  return {
    layer: 3,
    layerName,
    produced: true,
    content,
    confidence: "high",
    decision: "auto-merge",
    rationale: `双方纯新增，按 base 锚点合并（远端 +${cls.remoteAdded.length} / 本地 +${cls.localAdded.length}）`,
  };
}

/** 冲突原文留档（可审计 —— AI 决策必须能复盘） */
function archiveConflict(
  opts: ResolveOptions,
  repoName: string,
  file: string,
  sides: ConflictSides,
  attempts: ResolveAttempt[],
  gatesPass: boolean | null,
): string {
  const safeFile = file.replace(/[\\/]/g, "__");
  const dir = path.posix.join(opts.archiveRoot, opts.runId, repoName);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.posix.join(dir, `${safeFile}.base`), sides.base, "utf8");
    fs.writeFileSync(path.posix.join(dir, `${safeFile}.remote`), sides.remote, "utf8");
    fs.writeFileSync(path.posix.join(dir, `${safeFile}.local`), sides.local, "utf8");
    const last = [...attempts].reverse().find((a) => a.produced);
    if (last?.content != null) {
      fs.writeFileSync(path.posix.join(dir, `${safeFile}.merged`), last.content, "utf8");
    }
    fs.writeFileSync(
      path.posix.join(dir, `${safeFile}.decision.json`),
      JSON.stringify(
        {
          file,
          source: sides.source,
          attempts: attempts.map((a) => ({
            layer: a.layer,
            layerName: a.layerName,
            produced: a.produced,
            confidence: a.confidence,
            decision: a.decision,
            rationale: a.rationale,
            skipped: a.skipped,
          })),
          gatesPass,
        },
        null,
        2,
      ),
      "utf8",
    );
    return dir;
  } catch {
    return "";
  }
}

/**
 * 消解一个仓库的所有冲突文件。
 *
 * ★ P3a 阶段：始终不落盘。apply=true 时会在报告中提示"P3a 不支持落盘"。
 */
export async function resolveRepo(
  repoName: string,
  git: Git,
  logger: Logger,
  options: ResolveOptions,
): Promise<RepoResolution> {
  const started = Date.now();
  const repoPath = `${options.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "")}/${repoName}`;
  const out: RepoResolution = {
    repo: repoName,
    conflicted: 0,
    files: [],
    autoMergeable: 0,
    needsHuman: 0,
    durationMs: 0,
  };

  let unmerged = await git.unmergedPaths(repoPath);
  const previewSides = new Map<string, ConflictSides>();

  // 优先级：真实 index stage > 隔离 worktree 真实合并 > 只读三方预览。
  // 前两者来自真实 Git 状态，后者只能当建议。
  if (unmerged.length === 0 && options.isolatedSides && options.isolatedSides.length > 0) {
    for (const s of options.isolatedSides) previewSides.set(s.file, s);
    unmerged = [...previewSides.keys()];
    logger.info(`[resolve] ${repoName}: 使用隔离 worktree 的真实冲突 ${unmerged.length} 个文件`);
  }

  // 正常每日流程会在真正 merge 前跳过重叠仓库，因此没有 index stage。
  // 此时从 HEAD（base）、远端引用（remote）、当前工作区（local）构造只读三方预览，
  // 让确定性层/AI 能真正参与，但绝不把预览结果直接落盘。
  if (unmerged.length === 0 && options.preview && options.preview.files.length > 0) {
    for (const file of options.preview.files) {
      try {
        const [base, remote] = await Promise.all([
          git.raw(repoPath, ["show", `HEAD:${file}`]),
          git.raw(repoPath, ["show", `${options.preview.remoteRef}:${file}`]),
        ]);
        const local = fs.readFileSync(path.posix.join(repoPath, file), "utf8");
        previewSides.set(file, {
          file,
          base,
          remote,
          local,
          source: "worktree-preview",
        });
      } catch (err) {
        logger.warn(`[resolve] ${repoName}/${file}: 无法构造只读三方预览：${(err as Error).message}`);
      }
    }
    unmerged = [...previewSides.keys()];
  }

  out.conflicted = unmerged.length;
  if (unmerged.length === 0) {
    out.durationMs = Date.now() - started;
    return out;
  }

  logger.info(`[resolve] ${repoName}: ${unmerged.length} 个冲突文件`);

  for (const file of unmerged) {
    const preview = previewSides.get(file);
    const sides = preview ?? await git.conflictSides(repoPath, file);
    if (sides === null) {
      logger.warn(`[resolve] ${repoName}/${file}: 无法获取三方内容，跳过`);
      continue;
    }
    const full: ConflictSides = { file, ...sides };
    const cls = classifyConflict(full);
    const attempts: ResolveAttempt[] = [];

    logger.info(
      `[resolve] ${repoName}/${file}: 分类=${cls.cls} 层=${cls.layer} (${cls.reason})`,
    );

    // ---- 第 1 层 rerere（默认关闭）
    attempts.push({
      layer: 1,
      layerName: "第1层·rerere",
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: options.rerereEnabled
        ? "已启用但 P3a 未实现，跳过"
        : "默认关闭（见 docs/12-rerere说明.md）",
    });

    // ---- 第 2 层 union（受开关控制）
    const a2 = options.layers?.union === false
      ? { ...tryLayer2(full, cls), produced: false, content: null,
          confidence: null, decision: null, rationale: "",
          skipped: "switches.resolve.union=false" }
      : tryLayer2(full, cls);
    attempts.push(a2);
    if (a2.produced) logger.debug(`  层2 命中`);

    // ---- 第 3 层 纯新增联合
    let a3: ResolveAttempt = {
      layer: 3,
      layerName: "第3层·纯新增联合",
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: "层2 已产出结果",
    };
    if (!a2.produced) {
      a3 = options.layers?.pureAdd === false
        ? { ...tryLayer3(full, cls), produced: false, content: null,
            confidence: null, decision: null, rationale: "",
            skipped: "switches.resolve.pureAdd=false" }
        : tryLayer3(full, cls);
      attempts.push(a3);
      if (a3.produced) logger.debug(`  层3 命中`);
    }

    // ---- 第 4 层 AI（P3b）
    //
    // ★ 只能用在前几层没结果时。
    //   即使 AI 产出，P3b 仍然不落盘，且必须过四道门禁。
    //
    // ★ 实测优化：分类已在第 5 层的（E-has-deletion / F-unparsable /
    //   pom|yml|sql|script 敏感文件）不再调 AI ——
    //   它们的分类已给出“不自动合并”的结论，调 AI 只会白花几十秒。
    const skipAiByPolicy = cls.layer === 5;
    let a4: ResolveAttempt = {
      layer: 4,
      layerName: "第4层·AI语义合并",
      produced: false,
      content: null,
      confidence: null,
      decision: null,
      rationale: "",
      skipped: options.ai?.enabled === true
        ? skipAiByPolicy
          ? `分类 ${cls.cls} 已定为不自动合并，无需 AI`
          : "前几层已产出结果"
        : "第4层 AI 未启用",
    };

    if (options.ai?.enabled === true && !a2.produced && !a3.produced && !skipAiByPolicy) {
      const ai = await aiResolve(full, cls, options.ai, logger, options.context ?? {});
      if (!ai.ok) {
        a4 = {
          ...a4,
          decision: "uncertain",
          skipped: `AI 未给出可用结果：${ai.error ?? "未知"}`,
          raw: ai.raw,
        };
      } else if (ai.decision !== "auto-merge" || ai.merged === null) {
        a4 = {
          ...a4,
          confidence: ai.confidence,
          decision: ai.decision,
          rationale: ai.rationale,
          skipped: `AI 判定为 ${ai.decision}，不自动合并`,
          raw: ai.raw,
        };
      } else {
        a4 = {
          ...a4,
          produced: true,
          content: ai.merged,
          confidence: ai.confidence,
          decision: "auto-merge",
          rationale: ai.rationale,
          aiClaimedRemote: ai.keptRemote,
          aiClaimedLocal: ai.keptLocal,
          raw: ai.raw,
        };
        logger.info(
          `  层4 AI 产出（置信度 ${ai.confidence ?? "?"}，${ai.durationMs}ms）：${ai.rationale}`,
        );
      }
    }
    attempts.push(a4);

    // ---- 第 5 层：仅建议
    attempts.push({
      layer: 5,
      layerName: "第5层·人工建议",
      produced: false,
      content: null,
      confidence: null,
      decision: "suggest-only",
      rationale:
        cls.layer === 5
          ? cls.reason
          : "前几层已给出结果，无需人工（P3a 不落盘）",
    });

    // ---- 四道门禁
    const produced = [...attempts].reverse().find((a) => a.produced);
    let gates = null;
    if (produced?.content != null) {
      gates = runAllGates(cls, full, produced.content, produced.confidence, {
        ...(produced.aiClaimedRemote ? { aiClaimedRemote: produced.aiClaimedRemote } : {}),
        ...(produced.aiClaimedLocal ? { aiClaimedLocal: produced.aiClaimedLocal } : {}),
      });
      logger.info(
        `  门禁: ${gates.pass ? "✅ 全过" : "❌ 未过"}` +
          ` | 1标记=${gates.g1NoMarkers.pass}` +
          ` 2内容=${gates.g2BothSidesPresent.pass}` +
          ` 3结构=${gates.g3Structure.pass}` +
          ` 4置信=${gates.g4Confidence.pass}` +
          (gates.g5Ast ? ` 5声明=${gates.g5Ast.pass}` : ""),
      );
      if (!gates.pass) {
        logger.warn(`  门禁未过详情: ${gates.g2BothSidesPresent.detail}`);
      }
    }

    const archiveDir = archiveConflict(
      options,
      repoName,
      file,
      full,
      attempts,
      gates ? gates.pass : null,
    );

    const fileRes: FileResolution = {
      repo: repoName,
      file,
      classification: cls,
      attempts,
      finalLayer: produced?.layer ?? null,
      finalContent: produced?.content ?? null,
      finalDecision: produced?.decision ?? "suggest-only",
      source: full.source,
      gates,
      // ★ P3a 永远不落盘
      applied: false,
      archiveDir: archiveDir || null,
    };
    out.files.push(fileRes);

    if (produced && gates?.pass) out.autoMergeable++;
    else out.needsHuman++;
  }

  out.durationMs = Date.now() - started;
  return out;
}
