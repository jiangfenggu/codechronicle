/**
 * P3a 冲突消解报告。
 *
 * ★ P3a 阶段的核心特征：**一律不落盘**，只出建议。
 *   报告必须把这一点写得非常清楚，避免误读为"已经改好了"。
 */

import * as path from "node:path";
import type { RepoResolution, FileResolution } from "./types";
import type { RepoApplyResult } from "./resolve/apply";

function gateLine(f: FileResolution): string {
  const g = f.gates;
  if (!g) return "—";
  const parts = [
    `${g.g1NoMarkers.pass ? "✅" : "❌"}标记`,
    `${g.g2BothSidesPresent.pass ? "✅" : "❌"}内容`,
    `${g.g3Structure.pass ? "✅" : "❌"}结构`,
    `${g.g4Confidence.pass ? "✅" : "❌"}置信`,
  ];
  if (g.g5Ast) parts.push(`${g.g5Ast.pass ? "✅" : "❌"}声明`);
  return `${g.pass ? "**全过**" : "**未过**"} ${parts.join(" ")}`;
}

function layerLabel(layer: number | null): string {
  switch (layer) {
    case 1:
      return "第1层 rerere";
    case 2:
      return "第2层 union";
    case 3:
      return "第3层 纯新增联合";
    case 4:
      return "第4层 AI";
    case 5:
      return "第5层 人工";
    default:
      return "—";
  }
}

export interface ResolveReportOptions {
  runId: string;
  archiveRoot: string;
  rerereEnabled: boolean;
  /** 落盘结果（若有） */
  applyResults?: RepoApplyResult[];
  /** 开关状态（用于报告里如实展示） */
  switches?: { name: string; value: string; effect: string }[];
  /** 落盘总开关判定 */
  canApplyAny?: { allowed: boolean; reason: string; chain: string[] };
}

export function renderResolveReport(
  resolutions: RepoResolution[],
  opts: ResolveReportOptions,
): string {
  const L: string[] = [];
  const totalConflicted = resolutions.reduce((s, r) => s + r.conflicted, 0);
  const totalAuto = resolutions.reduce((s, r) => s + r.autoMergeable, 0);
  const totalHuman = resolutions.reduce((s, r) => s + r.needsHuman, 0);

  const applyAllowed = opts.canApplyAny?.allowed === true;
  const totalWritten = (opts.applyResults ?? []).reduce((s2, a) => s2 + a.written, 0);
  const totalSuggested = (opts.applyResults ?? []).reduce((s2, a) => s2 + a.suggested, 0);

  L.push("# 冲突消解报告");
  L.push("");
  if (applyAllowed && totalWritten > 0) {
    L.push("> ## ✅ 已落盘");
    L.push(">");
    L.push(`> **本次实际写入了 ${totalWritten} 个文件。**`);
    L.push("> 每个文件落盘前已通过四道门禁，并备份了原文件。");
    L.push("> 回滚方式见「落盘详情」一节。");
  } else if (totalSuggested > 0) {
    L.push("> ## 📄 未落盘，已生成建议文件");
    L.push(">");
    L.push(`> **生成了 ${totalSuggested} 个 \`.suggested\` 文件，原文件未被修改。**`);
    L.push("> 你可以查看建议内容，满意时自行复制覆盖。");
  } else {
    L.push("> ## ⚠️ 未落盘");
    L.push(">");
    L.push("> **本次没有修改任何文件。**");
    if (opts.canApplyAny) {
      L.push(`> 原因：${opts.canApplyAny.reason}`);
      L.push(`> 决策链：\`${opts.canApplyAny.chain.join(" → ")}\``);
    }
  }
  L.push("");
  L.push(`- 运行：\`${opts.runId}\``);
  L.push(`- 冲突文件总数：**${totalConflicted}**`);
  L.push(`- 经四道门禁全部通过（可自动合并）：**${totalAuto}**`);
  L.push(`- 需人工处理：**${totalHuman}**`);
  L.push(`- rerere：${opts.rerereEnabled ? "已启用" : "**未启用**（见 docs/12）"}`);
  L.push("");

  if (totalConflicted === 0) {
    L.push("## 结论\n");
    L.push("本次没有冲突文件，无需消解。");
    L.push("");
    return L.join("\n");
  }

  // ---------- 总览
  L.push("## 总览\n");
  L.push("| 仓库 | 冲突文件 | 门禁全过 | 需人工 | 耗时 |");
  L.push("|---|---:|---:|---:|---:|");
  for (const r of resolutions) {
    if (r.conflicted === 0) continue;
    L.push(
      `| ${r.repo} | ${r.conflicted} | ${r.autoMergeable} | ${r.needsHuman} | ${r.durationMs}ms |`,
    );
  }
  L.push("");

  // ---------- 逐仓库
  for (const r of resolutions) {
    if (r.conflicted === 0) continue;
    L.push(`## ${r.repo}\n`);
    L.push("| 文件 | 三方来源 | 分类 | 走哪层 | 门禁 | 结果 |");
    L.push("|---|---|---|---|---|---|");
    for (const f of r.files) {
      const c = f.classification;
      const result = f.gates?.pass && f.finalLayer ? "✅ 可自动" : "⚠️ 需人工";
      const srcLabel =
        f.source === "isolated-worktree" ? "隔离真实合并"
          : f.source === "index-stage" ? "索引 stage"
            : f.source === "conflict-markers" ? "冲突标记"
              : "只读预览（仅供建议）";
      L.push(
        `| \`${f.file}\` | ${srcLabel} | ${c.cls} | ${layerLabel(f.finalLayer)} | ${gateLine(f)} | ${result} |`,
      );
    }
    L.push("");

    // 详细展开：门禁未过的文件
    const failed = r.files.filter((f) => !f.gates?.pass);
    if (failed.length > 0) {
      L.push("### 门禁未过详情\n");
      for (const f of failed) {
        L.push(`#### \`${f.file}\`\n`);
        L.push(`- 分类：**${f.classification.cls}** — ${f.classification.reason}`);
        L.push(
          `- 文件类型：${f.classification.fileType}　` +
            `删除行：${f.classification.hasDeletion ? "**有**" : "无"}`,
        );
        L.push(
          `- 双方新增：远端 ${f.classification.remoteAdded.length} 行 / 本地 ${f.classification.localAdded.length} 行`,
        );
        if (f.gates) {
          L.push("");
          L.push("| 门禁 | 结果 | 说明 |");
          L.push("|---|---|---|");
          L.push(
            `| 1 无冲突标记 | ${f.gates.g1NoMarkers.pass ? "✅" : "❌"} | ${f.gates.g1NoMarkers.detail} |`,
          );
          L.push(
            `| 2 双方内容都在 | ${f.gates.g2BothSidesPresent.pass ? "✅" : "❌"} | ${f.gates.g2BothSidesPresent.detail} |`,
          );
          L.push(
            `| 3 结构检查 | ${f.gates.g3Structure.pass ? "✅" : "❌"} | ${f.gates.g3Structure.checks.map((c) => `${c.name}${c.pass ? "✓" : "✗"}`).join(" ")} |`,
          );
          L.push(
            `| 4 置信度 | ${f.gates.g4Confidence.pass ? "✅" : "❌"} | ${f.gates.g4Confidence.detail} |`,
          );
          if (f.gates.g5Ast) {
            L.push(
              `| 5 Java 声明完整 | ${f.gates.g5Ast.pass ? "✅" : "❌"} | ${f.gates.g5Ast.detail} |`,
            );
          }
          if (f.gates.g5Language) {
            const language = f.gates.g5Language;
            L.push(`| 语言能力 | ${language.language.name} | ${language.providerId ?? "未提供声明解析"} / ${language.status} |`);
          }
        }
        L.push("");
      }
    }

    // 详细展开：可自动合并的（展示建议内容）
    const passed = r.files.filter((f) => f.gates?.pass && f.finalContent != null);
    if (passed.length > 0) {
      L.push("### 建议的合并结果（供你核对）\n");
      for (const f of passed) {
        const att = f.attempts.find((a) => a.layer === f.finalLayer);
        L.push(`#### \`${f.file}\`\n`);
        L.push(`- 走 ${layerLabel(f.finalLayer)}：${att?.rationale ?? ""}`);
        L.push(`- 门禁：${gateLine(f)}`);
        L.push("");
        L.push("```");
        const content = f.finalContent ?? "";
        const lines = content.split(/\r?\n/);
        L.push(lines.slice(0, 60).join("\n"));
        if (lines.length > 60) L.push(`…（共 ${lines.length} 行，此处显示前 60 行）`);
        L.push("```");
        L.push("");
      }
    }
  }

  // ---------- 留档
  L.push("## 冲突原文留档\n");
  L.push("每个冲突文件的三方内容、AI 输出、门禁结果都已留档，便于事后复盘：");
  L.push("");
  L.push("```");
  L.push(`${opts.archiveRoot}/${opts.runId}/<仓库>/<文件>.base     共同祖先`);
  L.push(`${opts.archiveRoot}/${opts.runId}/<仓库>/<文件>.remote   远端版本`);
  L.push(`${opts.archiveRoot}/${opts.runId}/<仓库>/<文件>.local    本地版本`);
  L.push(`${opts.archiveRoot}/${opts.runId}/<仓库>/<文件>.merged   建议结果`);
  L.push(`${opts.archiveRoot}/${opts.runId}/<仓库>/<文件>.decision.json  决策与门禁`);
  L.push("```");
  L.push("");

  L.push("---");
  L.push("");
  L.push("### 本阶段的分层策略");
  L.push("");
  L.push("| 层 | 手段 | 状态 |");
  L.push("|---|---|---|");
  L.push(`| 1 | git rerere | ${opts.rerereEnabled ? "已启用" : "**默认关闭**（docs/12）"} |`);
  L.push("| 2 | union 合并（仅 .gitignore / i18n） | ✅ 已实现 |");
  L.push("| 3 | 纯新增联合 | ✅ 已实现 |");
  L.push("| 4 | AI 语义合并 | ✅ 已实现（隔离真实合并提供三方内容） |");
  L.push("| 5 | 人工建议 | ✅ 只出建议 |");
  L.push("");
  L.push("**五道门禁**：① 无冲突标记　② 双方新增行 + base 原有内容按出现次数逐行都在（机械比对，不采信自述）");
  L.push("　　　　　　　③ 结构检查（括号配对/长度/XML/properties）　④ 置信度 high　⑤ Java 声明级完整（防整体丢方法）");
  L.push("");
  L.push("**门禁 6（可选）**：编译/测试验证，在 `config.json` 的 `verify.commands` 中按仓库配置；验证不过会回滚本次落盘。");
  L.push("");
  L.push("> 注意：**文本门禁查不出逻辑错误**。语法过 ≠ 逻辑对；声明齐全 ≠ 业务对。开了编译/测试门禁才能多一层保障。");;
  L.push("");

  // ---------- 落盘详情
  const ars = opts.applyResults ?? [];
  if (ars.length > 0) {
    L.push("## 落盘详情");
    L.push("");
    for (const ar of ars) {
      if (ar.outcomes.length === 0) continue;
      L.push(`### ${ar.repo}`);
      L.push("");
      L.push(`落盘 ${ar.written} / 建议 ${ar.suggested} / 跳过 ${ar.skipped} / 失败 ${ar.failed}`);
      if (ar.cleanAfterApply !== null) {
        L.push(
          `落盘后状态复检：${ar.cleanAfterApply ? "✅ 已无未合并文件" : "⚠️ 仍有未合并文件"}`,
        );
      }
      L.push("");
      L.push("| 文件 | 动作 | 说明 |");
      L.push("|---|---|---|");
      for (const o of ar.outcomes) {
        const icon =
          o.action === "written" ? "✅ 已落盘"
          : o.action === "suggested" ? "📄 建议文件"
          : o.action === "failed" ? "❌ 失败"
          : "⏭️ 跳过";
        const mk = o.backupPath ? ` 备份：\`${path.posix.basename(o.backupPath)}\`` : "";
        L.push(`| \`${o.file}\` | ${icon} | ${o.reason}${mk} |`);
      }
      L.push("");
    }
  }

  // ---------- 开关状态（如实展示，便于排查"为什么没落盘"）
  if (opts.switches && opts.switches.length > 0) {
    L.push("## 开关状态");
    L.push("");
    L.push("> 所有风险操作都由这些开关控制。默认全部关闭（装好即安全）。");
    L.push("");
    L.push("| 开关 | 状态 | 作用 |");
    L.push("|---|---|---|");
    for (const s2 of opts.switches) {
      L.push(`| \`${s2.name}\` | **${s2.value}** | ${s2.effect} |`);
    }
    L.push("");
  }

  return L.join("\n");
}
