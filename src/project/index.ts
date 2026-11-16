import * as fs from "node:fs";
import * as path from "node:path";
import { Git } from "../git";
import { atomicWrite, hash, validateOutput, withProjectLock } from "./paths";
import { scanProject } from "./scan";
import { updateHistory } from "./history";
import type { ProjectConfig, ProjectIndex } from "./types";
import { assertLiveBaseline, fingerprint, indexReadLimit } from "./baseline";
import { publishKnowledge } from "./knowledge";
import { projectGraph, renderGraph } from "./graph";
import { resolveSemanticGraph } from "./semantic-service";
import { recordCommitEvents } from "./events";
import { initializeProjectIdentity } from "./identity";

export function evidenceIds(index: ProjectIndex): Set<string> {
  return new Set([...index.files.map((f) => `F:${f.id}`),
    ...Object.entries(index.history).flatMap(([repo, h]) => h.entries.map((c) => `C:${repo}:${c.sha}`))]);
}

export function indexFingerprint(index: ProjectIndex): string {
  return fingerprint(index);
}

/**
 * 校验索引中可复用的正文/历史字段，不把磁盘 JSON 的类型断言当作真实性证明。
 * @param value 未知缓存对象。
 * @param root 固定源码根。
 * @returns 类型谓词用于 TS 收窄；实时来源及仓库身份仍由调用方独立核验。
 */
export function reusableCache(value: unknown, root: string): value is ProjectIndex {
  const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
  const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
  if (!object(value) || value.version !== 1 || value.root !== root || !Array.isArray(value.files) ||
    !object(value.history)) return false;
  const ids = new Set<string>();
  for (const f of value.files) {
    if (!object(f) || typeof f.id !== "string" || ids.has(f.id) || typeof f.repo !== "string" ||
      typeof f.path !== "string" || f.id !== `${f.repo}/${f.path}` || typeof f.hash !== "string" ||
      typeof f.text !== "string" || typeof f.language !== "string" || typeof f.bytes !== "number" ||
      !["code", "build", "doc", "config"].includes(String(f.kind)) || !Array.isArray(f.symbols) || !strings(f.imports) ||
      !f.symbols.every((s: unknown) => object(s) && typeof s.name === "string" && Number.isInteger(s.line))) return false;
    ids.add(f.id);
  }
  for (const h of Object.values(value.history)) {
    if (!object(h) || !Array.isArray(h.entries) || typeof h.shallow !== "boolean") return false;
    for (const e of h.entries) {
      if (!object(e) || typeof e.sha !== "string" || !/^[a-f0-9]{40,64}$/.test(e.sha) || !strings(e.parents) ||
        typeof e.date !== "string" || typeof e.subject !== "string" || typeof e.body !== "string" ||
        typeof e.diff !== "string" || typeof e.truncated !== "boolean" || !Array.isArray(e.files) ||
        !e.files.every((f: unknown) => object(f) && typeof f.path === "string" && typeof f.status === "string" &&
          (f.previousPath === undefined || typeof f.previousPath === "string"))) return false;
    }
  }
  return true;
}

export function renderKnowledge(index: ProjectIndex): string {
  const lines = ["# 项目知识库", "", `生成时间：${index.generatedAt}`, `源码根：${index.root}`, "",
    `项目身份：${index.projectId ?? "旧版索引，重新索引可迁移"}`, "",
    "当前源码是实现基线；提交记录解释演进。以下结构事实由程序提取，业务动机不能仅凭代码证明。",
    "语言标签与声明/import 是轻量线索，不是完整 AST 或已解析调用图。未知语言仍可作为 UTF-8 文本索引。", "",
    "## 覆盖情况", "", `- 仓库/目录：${index.repositories.length}`,
    `- 已索引文本：${index.files.length}；复用内容指纹：${index.reusedFiles}`,
    `- 未纳入文件：${index.omissions.length}（完整原因见 omissions.json）`, "",
    "## 当前工程结构", ""];
  for (const repo of index.repositories) {
    const files = index.files.filter((f) => f.repo === repo.id);
    const languages = new Map<string, number>();
    for (const f of files) languages.set(f.language, (languages.get(f.language) ?? 0) + 1);
    lines.push(`### ${repo.id}`, "", `- HEAD：${repo.head ?? "无提交；以当前文件建库"}`,
      `- 语言：${[...languages].map(([l, n]) => `${l} (${n})`).join("、") || "未发现文本"}`, "",
      "#### 构建、配置与说明入口", "");
    for (const f of files.filter((f) => f.kind !== "code").slice(0, 80)) {
      lines.push(`- \`${f.path}\` [F:${f.id}] (${f.kind}，SHA256 ${f.hash.slice(0, 12)})`);
    }
    lines.push("", "#### 模块与文件", "");
    for (const f of files) {
      const symbols = f.symbols.slice(0, 8).map((s) => `${s.name}:L${s.line}`).join(", ");
      lines.push(`- \`${f.path}\` [F:${f.id}]${symbols ? ` — ${symbols}` : ""}`);
      if (f.imports.length) lines.push(`  - 导入线索：${f.imports.slice(0, 8).join(", ")}`);
    }
    lines.push("", "#### Git 演进", "");
    const history = index.history[repo.id];
    if (!history?.entries.length) lines.push("没有可用历史证据。不能据此推断项目最初的搭建步骤或作者动机。");
    else {
      lines.push(`已记录 ${history.entries.length} 条提交；${history.complete ? "已覆盖当前 HEAD 可达历史" : "历史未完整覆盖，继续 index 可回填；达到上限需调整 maxHistory"}。`,
        history.shallow ? "这是浅克隆，缺失的远端历史不会自动下载。" : "", "",
        "按父子拓扑顺序展示；日期仅用于辅助阅读。merge diff 相对第一父提交。", "");
      for (const c of history.entries) {
        lines.push(`- ${c.date} — ${c.subject.replace(/[\r\n]/g, " ")} [C:${repo.id}:${c.sha}]`,
          `  - 父提交：${c.parents.join(", ") || "根提交"}；文件 ${c.files.length}；diff ${c.truncated ? "有截断/排除" : "完整"}`);
      }
    }
    lines.push("");
  }
  lines.push("## 如何验证及继续完善", "", "- 编译/测试命令只能从配置确认；工具不会自动执行源码或 README 中的命令。",
    "- 提交信息为作者陈述，diff 为代码变化证据；未经需求文档或人工确认的业务动机应保留不确定性。",
    "- 文件共变、import 和声明可以用于寻找候选影响面，不能证明所有跨服务调用关系。",
    "- 可在输出目录维护 curated.md，补充业务词汇、架构决策和验收标准；自动建库不会覆盖该文件。", "");
  return lines.join("\n");
}

/** Only index.json is authoritative. Failed builds do not advance its history cursor. */
export async function buildProjectIndex(cfg: ProjectConfig, options: { commitTriggers?: boolean } = {}): Promise<ProjectIndex> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, () => buildProjectIndexLocked(cfg, options));
}

/** Internal coordinator entry: the caller MUST hold this output's project lock. */
export async function buildProjectIndexLocked(cfg: ProjectConfig, options: { commitTriggers?: boolean } = {}): Promise<ProjectIndex> {
  validateOutput(cfg.root, cfg.output);
    const projectId = initializeProjectIdentity(cfg);
    let old: ProjectIndex | undefined;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"));
      if (reusableCache(parsed, cfg.root)) old = parsed;
    } catch { /* Missing/corrupt cache is rebuilt from source. */ }
    const git = new Git(cfg.gitExe, 120000);
    const index = await scanProject(cfg, git, old);
    index.projectId = projectId;
    index.historyPolicy = hash(JSON.stringify({ version: 2, exclude: cfg.exclude, maxDiffChars: cfg.maxDiffChars }));
    for (const repo of index.repositories) {
      index.history[repo.id] = await updateHistory(git, repo, cfg,
        old?.historyPolicy === index.historyPolicy ? old.history[repo.id] : undefined);
      if (repo.git && repo.head && (await git.raw(repo.root, ["rev-parse", "HEAD"])).trim() !== repo.head) {
        throw new Error(`${repo.id} HEAD 在索引期间变化，请重试`);
      }
    }
    await assertLiveBaseline(index, cfg, git);
    const graph = projectGraph(index, cfg);
    if (cfg.semanticAnalysis?.enabled) {
      // 异步助手只接收扫描所得文本；等待期间真实源码仍可能变化，发布前必须复核。
      await resolveSemanticGraph(index, cfg, () => assertLiveBaseline(index, cfg, git), { retryIncomplete: true });
    }
    atomicWrite(path.join(cfg.output, "graph", "code-graph.mmd"), renderGraph(graph).mermaid);
    atomicWrite(path.join(cfg.output, "knowledge.md"), renderKnowledge(index));
    atomicWrite(path.join(cfg.output, "omissions.json"), JSON.stringify(index.omissions, null, 2));
    const serialized = JSON.stringify(index);
    atomicWrite(path.join(cfg.output, "index.json"), serialized);
    const indexBytes = Buffer.byteLength(serialized), readable = indexReadLimit(cfg);
    if (indexBytes > readable) {
      // 索引本身已完整写入，CLI 任务不受影响；只提示有界读取路径会拒绝这份文件。
      process.stderr.write(`提示：index.json 为 ${(indexBytes / 1e6).toFixed(1)} MB，超过本地工作台的读取上限 ${(readable / 1e6).toFixed(1)} MB` +
        "（maxIndexBytes 与 64 MB 中较小者），工作台查询会返回 409。可调低 maxHistory、maxDiffChars 或缩小索引范围；上限低于 64 MB 时也可提高 maxIndexBytes。\n");
    }
    recordCommitEvents(index, cfg);
    publishKnowledge(index, cfg);
    if (options.commitTriggers && cfg.memoryEvolution?.onIndexedCommit) {
      // 索引已发布；本地触发有独立失败回执，不把触发失败误报为索引失败。
      const outcomes = await (await import("./commit-trigger")).processIndexedCommitsLocked(cfg);
      for (const outcome of outcomes) if (["failed", "blocked", "interrupted"].includes(outcome.status))
        process.stderr.write(`提交触发 ${outcome.repository}: ${outcome.status} (${outcome.reason ?? "unknown"})；索引已发布。\n`);
    }
    return index;
}
