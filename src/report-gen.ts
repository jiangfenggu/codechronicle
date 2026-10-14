/**
 * K5 / K6 报告渲染。
 *
 * ★ 两者的共同要求：**如实标注「这是建议，不是判决」**。
 *   · K5 审计：结论必须带依据，无依据不报
 *   · K6 生成：产出是"改造方案"，不是可直接运行的代码
 */

import type { CommitAudit, AuditFinding } from "./kb/audit";
import type { GenResult } from "./kb/gen";

// ================================================================
//  K5 审计报告
// ================================================================

const LEVEL_ICON: Record<AuditFinding["level"], string> = {
  high: "🔴 高",
  medium: "🟠 中",
  low: "🟡 低",
  info: "ℹ️ 信息",
};

export function renderAuditReport(
  audits: CommitAudit[],
  opts: { scope: string; generatedAt: string },
): string {
  const L: string[] = [];
  const total = audits.length;
  const okCount = audits.filter((a) => a.ok).length;
  const allFindings = audits.flatMap((a) => a.findings);
  const high = allFindings.filter((f) => f.level === "high").length;
  const medium = allFindings.filter((f) => f.level === "medium").length;

  L.push("# 提交审计报告");
  L.push("");
  L.push(`> 审计范围：${opts.scope}`);
  L.push(">");
  L.push(
    `> 提交 **${total}** 条（成功 ${okCount}）　|　发现 🔴高 ${high} / 🟠中 ${medium} / 共 ${allFindings.length} 条`,
  );
  L.push(`> 生成时间：${opts.generatedAt}`);
  L.push("");
  L.push("## ⚠️ 请这样理解本报告");
  L.push("");
  L.push("| 项 | 说明 |");
  L.push("|---|---|");
  L.push("| 定位 | **审计是给人看的建议，不是判决** |");
  L.push("| 依据 | 每条结论都附了证据（文件/代码片段） |");
  L.push("| 局限 | AI 只看得到 diff，看不到调用方、表结构、需求背景 |");
  L.push("| 漏改判断 | **不能只凭「没改某层」就认定漏改** —— 实测 43% 的提交本来只改一层 |");
  L.push("");

  if (allFindings.length === 0) {
    L.push("## 结论");
    L.push("");
    L.push("本次审计**未发现明显问题**。");
    L.push("");
  }

  // 高风险优先
  const withFindings = audits.filter((a) => a.findings.length > 0);
  if (withFindings.length > 0) {
    L.push("## 有发现的问题（按风险排序）");
    L.push("");
    const order = { high: 0, medium: 1, low: 2, info: 3 };
    const sorted = [...allFindings].sort((a, b) => order[a.level] - order[b.level]);
    L.push("| 等级 | 类别 | 证据 | 描述 |");
    L.push("|---|---|---|---|");
    for (const f of sorted.slice(0, 60)) {
      L.push(
        `| ${LEVEL_ICON[f.level]} | ${f.kind} | \`${f.evidence.slice(0, 50)}\` | ${f.detail.slice(0, 90)} |`,
      );
    }
    if (sorted.length > 60) L.push(`| … | | | 另有 ${sorted.length - 60} 条 |`);
    L.push("");
  }

  // 逐条审计
  L.push("## 逐条明细");
  L.push("");
  for (const a of audits) {
    const icon = !a.ok ? "❌" : a.findings.some((f) => f.level === "high") ? "🔴" : a.findings.length > 0 ? "🟠" : "✅";
    L.push(`### ${icon} ${a.repo} · \`${a.sha.slice(0, 8)}\``);
    L.push("");
    L.push(`- 首行：${a.subject}`);
    L.push(`- 作者：${a.author}　日期：${a.date}　文件 ${a.files} 个　+${a.add}/-${a.del}`);
    if (!a.ok) {
      L.push(`- ⚠️ 审计失败：${a.error}`);
      L.push("");
      continue;
    }
    L.push(`- **改了什么**：${a.summary ?? "(未提供)"}`);
    if (a.findings.length > 0) {
      L.push("");
      L.push("| 等级 | 类别 | 证据 | 描述 |");
      L.push("|---|---|---|---|");
      for (const f of a.findings) {
        L.push(`| ${LEVEL_ICON[f.level]} | ${f.kind} | \`${f.evidence.slice(0, 40)}\` | ${f.detail.slice(0, 80)} |`);
      }
    } else {
      L.push("- ✅ 未发现明显问题");
    }
    if (a.completeness) L.push(`- **完整性**：${a.completeness}`);
    if (a.confidence) L.push(`- 置信度：${a.confidence}`);
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("> 数据来源：`git show`（只读）　|　AI 无文件权限　|　**未修改任何文件**");
  L.push("");
  return L.join("\n");
}

// ================================================================
//  K6 生成报告
// ================================================================

export function renderGenReport(r: GenResult): string {
  const L: string[] = [];
  L.push("# 需求落地方案");
  L.push("");
  L.push(`> **原始需求**：${r.requirement}`);
  L.push(">");
  L.push(
    `> 状态：${r.ok ? "✅ 已生成" : "❌ 未生成"}　|　耗时 ${Math.round(r.durationMs / 1000)} 秒　|　` +
      `参考 ${r.hits.length} 个相似需求，读取 ${r.filesRead.length} 个文件`,
  );
  L.push("");

  if (!r.ok) {
    L.push("## 未能生成");
    L.push("");
    L.push(`原因：${r.error ?? "未知"}`);
    L.push("");
    if (r.error?.includes("AI 未启用")) {
      L.push("> 提示：需要开启 `switches.resolve.ai`（会产生 API 成本）。");
      L.push("");
    }
    return L.join("\n");
  }

  // 定位声明（重要）
  L.push("## ⚠️ 请这样使用本方案");
  L.push("");
  L.push("| 项 | 说明 |");
  L.push("|---|---|");
  L.push("| **产出是什么** | **改造方案**（影响面清单 + 关键代码片段），**不是可运行的完整代码** |");
  L.push("| 为什么不是完整代码 | AI 看不到调用方、表结构、前端、配置等全部上下文 |");
  L.push("| 最该看哪部分 | **影响面清单**（要改哪些文件）—— 这是最缺的信息 |");
  L.push("| 风格依据 | **当前代码**（下面列出了读了哪些文件） |");
  L.push("| 业务依据 | 知识库中的相似历史需求 |");
  L.push("| 是否修改了文件 | **否**（本功能全程只读，输出仅为报告） |");
  L.push("");

  // 需求类型
  if (r.reqType) {
    L.push("## 需求类型判断");
    L.push("");
    L.push(`**${r.reqType}**`);
    L.push("");
  }

  // 影响面（核心）
  L.push("## 影响面清单");
  L.push("");
  if (r.changes.length === 0) {
    L.push("（未给出影响面 —— 可能是需求描述不够具体，或找不到相似历史需求）");
    L.push("");
  } else {
    L.push(`共 **${r.changes.length}** 处。按动作分组：`);
    L.push("");
    for (const act of ["新增", "修改", "可能需改"] as const) {
      const list = r.changes.filter((c) => c.action === act);
      if (list.length === 0) continue;
      const icon = act === "新增" ? "➕" : act === "修改" ? "✏️" : "❓";
      L.push(`### ${icon} ${act}（${list.length} 处）`);
      L.push("");
      L.push("| 文件 | 改什么 | 为什么 | 参考 |");
      L.push("|---|---|---|---|");
      for (const c of list) {
        L.push(
          `| \`${c.path}\` | ${c.detail.slice(0, 70)} | ${c.reason.slice(0, 70)} ` +
            `| ${c.reference ? `\`${c.reference.slice(0, 40)}\`` : "-"} |`,
        );
      }
      L.push("");
    }
  }

  // 代码片段
  if (r.snippets.length > 0) {
    L.push(`## 关键代码片段（${r.snippets.length} 个）`);
    L.push("");
    L.push("> ⚠️ 这些是**片段**，需你自己判断插入位置和调整。**不要直接整段粘贴**。");
    L.push("");
    for (const s of r.snippets) {
      L.push(`### \`${s.path}\``);
      L.push("");
      if (s.note) {
        L.push(`**位置**：${s.note}`);
        L.push("");
      }
      L.push("```java");
      L.push(s.code);
      L.push("```");
      L.push("");
    }
  }

  // 待确认问题
  if (r.questions.length > 0) {
    L.push("## 待确认问题");
    L.push("");
    L.push("> AI 无法从材料判断、需要你澄清的点：");
    L.push("");
    for (const q of r.questions) L.push(`- ${q}`);
    L.push("");
  }

  // 风险
  if (r.riskNotes) {
    L.push("## 风险提示");
    L.push("");
    L.push(`> ${r.riskNotes}`);
    L.push("");
  }

  // 参考来源
  L.push("## 参考来源");
  L.push("");
  L.push("### 相似历史需求");
  L.push("");
  if (r.hits.length === 0) {
    L.push("（无）");
  } else {
    L.push("| 相关性 | 项目 | 需求 | 仓库 | 时间 |");
    L.push("|---:|---|---|---|---|");
    for (const h of r.hits.slice(0, 8)) {
      const sup = h.superseded ? " ⚠️" : "";
      L.push(
        `| ${Math.round(h.coverage * 100)}% | ${h.project}${sup} | ${h.requirement.slice(0, 44)} | ` +
          `${h.repos.length} | ${h.lastDate} |`,
      );
    }
    L.push("");
  }

  L.push("### 读取的当前代码");
  L.push("");
  if (r.filesRead.length === 0) {
    L.push("（无）");
  } else {
    L.push("| 文件 | 大小 | 截断 |");
    L.push("|---|---:|---|");
    for (const f of r.filesRead) {
      L.push(`| \`${f.path}\` | ${f.chars} 字符 | ${f.truncated ? "⚠️ 是" : "否"} |`);
    }
    L.push("");
  }

  if (r.confidence) {
    L.push(`**置信度**：${r.confidence}`);
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("> 数据来源：知识库（历史提交）+ 当前代码　|　AI 无文件权限　|　**未修改任何文件**");
  L.push("");
  return L.join("\n");
}
