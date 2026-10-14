/**
 * K4' 问答报告渲染。
 *
 * ★ 关键：**如实标注来源与置信度**。
 *   知识库回答的是"曾经改过什么"，代码回答的是"现在怎么做"。
 *   两者可信度不同，报告里必须区分。
 */

import type { AskResult } from "./kb/ask";

export function renderAskReport(r: AskResult): string {
  const L: string[] = [];
  L.push(`# 知识库问答`);
  L.push("");
  L.push(`> **问题**：${r.question}`);
  L.push(">");
  L.push(
    `> 状态：${r.ok ? "✅ 已回答" : "❌ 未回答"}　|　耗时 ${Math.round(r.durationMs / 1000)} 秒　|　` +
      `检索到 ${r.hits.length} 个相关需求，读取 ${r.filesRead.length} 个代码文件`,
  );
  L.push("");

  if (!r.ok) {
    L.push("## 未能回答");
    L.push("");
    L.push(`原因：${r.error ?? "未知"}`);
    L.push("");
    if (r.error?.includes("AI 未启用")) {
      L.push("> 提示：问答需要 AI，请在配置里开启 `switches.resolve.ai`。");
      L.push("> （默认关闭 —— 因为会产生 API 成本）");
      L.push("");
    }
  } else {
    L.push("## 回答");
    L.push("");
    L.push(r.answer ?? "(空)");
    L.push("");
  }

  // ---- 检索到的历史需求
  if (r.hits.length > 0) {
    const best = r.hits[0];
    const weak = (best?.coverage ?? 0) < 0.25;
    L.push("## 检索到的历史需求");
    L.push("");
    L.push("> 来自知识库。说明**曾经改过什么**，实现细节可能已过时。");
    L.push("");
    if (weak) {
      L.push(
        `> ⚠️ **未找到高相关需求**（最高相关性仅 ${Math.round((best?.coverage ?? 0) * 100)}%）。`,
      );
      L.push(">");
      L.push("> 这通常意味着你问的是**实现细节或概念性问题**，历史提交标题里没有对应措辞。");
      L.push("> 此时 **AI 的回答主要依据「读取的当前代码」**，请重点核对那一节。");
      L.push("");
    }
    L.push("| 相关性 | 项目 | 需求 | 仓库 | 时间 | 业务域 |");
    L.push("|---:|---|---|---|---|---|");
    for (const h of r.hits.slice(0, 8)) {
      const sup = h.superseded ? " ⚠️" : "";
      L.push(
        `| ${Math.round(h.coverage * 100)}% | ${h.project}${sup} | ${h.requirement.slice(0, 46)} ` +
          `| ${h.repos.length} | ${h.lastDate} | ${h.domains.slice(0, 3).join(", ") || "-"} |`,
      );
    }
    L.push("");
    L.push("> ⚠️ 标记的需求含「改造/重构/改为/废弃/revert」等词，**可能已作废**。");
    L.push("");
  }

  // ---- 读取的当前代码
  if (r.filesRead.length > 0) {
    L.push("## 读取的当前代码");
    L.push("");
    L.push("> 这些是**当前实际内容**，代表现在是怎么做的。AI 的回答优先依据它们。");
    L.push("");
    L.push("| 文件 | 大小 | 是否截断 |");
    L.push("|---|---:|---|");
    for (const f of r.filesRead) {
      L.push(`| \`${f.path}\` | ${f.chars} 字符 | ${f.truncated ? "⚠️ 是" : "否"} |`);
    }
    L.push("");
  }

  // ---- 来源汇总
  if (r.sources.length > 0) {
    L.push("## 来源汇总");
    L.push("");
    L.push("| 类别 | 来源 | 说明 |");
    L.push("|---|---|---|");
    for (const s of r.sources) {
      const kind = s.kind === "knowledge" ? "📚 知识库" : "💻 当前代码";
      L.push(`| ${kind} | ${s.label.slice(0, 60)} | ${s.detail} |`);
    }
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("### 说明");
  L.push("");
  L.push("| 项 | 说明 |");
  L.push("|---|---|");
  L.push("| 数据来源 | 知识库（历史提交）+ 当前代码（实时读取） |");
  L.push("| 可信度 | **当前代码 > 知识库**。实现问题以代码为准 |");
  L.push("| 本次是否修改文件 | **否**（问答全程只读） |");
  L.push("| AI 权限 | 无（`--no-tools`，无法读写文件） |");
  L.push("");
  L.push("> AI 的回答可能包含推测。涉及关键决策时请自行核对引用的代码。");
  L.push("");

  return L.join("\n");
}
