import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { Git } from "../git";
import { run } from "../exec";
import { atomicWrite, hash, safeJoin, validateOutput, withProjectLock } from "./paths";
import { indexFingerprint } from "./index";
import { projectContext } from "./retrieve";
import { jsonObject, modelInstructions, parseReads, stringList, textField } from "./model";
import { materializeEdits, parseProposal, type EditProposal } from "./edits";
import type { Model, ProjectConfig, ProjectIndex } from "./types";

export interface ValidationResult {
  repo: string;
  status: "pass" | "fail" | "not-configured" | "inconclusive";
  command: string[];
  output: string;
}

export interface ReviewResult {
  directory: string;
  status: "ready-for-review" | "unverified" | "validation-failed" | "needs-clarification" | "failed";
  summary: string;
  questions: string[];
  changedFiles: string[];
  validation: ValidationResult[];
  error?: string;
}

/** A snapshot refers to working files, including WIP; it must not silently become stale. */
export async function assertSourceUnchanged(index: ProjectIndex, git: Git, created: string[] = []): Promise<void> {
  for (const repo of index.repositories) {
    if (repo.git && repo.head && (await git.raw(repo.root, ["rev-parse", "HEAD"])).trim() !== repo.head) {
      throw new Error(`${repo.id} HEAD 已变化，请重新生成`);
    }
  }
  for (const f of index.files) {
    const repo = index.repositories.find((r) => r.id === f.repo)!;
    const current = fs.readFileSync(safeJoin(repo.root, f.path));
    if (hash(current) !== f.hash) throw new Error(`源码已变化: ${f.id}，请重新生成`);
  }
  for (const id of created) {
    const slash = id.indexOf("/");
    const repo = index.repositories.find((r) => r.id === id.slice(0, slash))!;
    if (fs.existsSync(safeJoin(repo.root, id.slice(slash + 1)))) throw new Error(`新建目标已存在（可能未被索引）: ${id}`);
  }
}

async function initializeSnapshot(git: Git, dir: string): Promise<void> {
  // Empty templates: no copied hooks/config/remote. The source repository is never mutated.
  await git.raw(dir, ["-c", "init.templateDir=", "init", "--quiet"]);
  await git.raw(dir, ["config", "core.autocrlf", "false"]);
  await git.raw(dir, ["config", "core.hooksPath", path.join(dir, ".git", "disabled-hooks")]);
  fs.mkdirSync(path.join(dir, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".git", "info", "attributes"), "* -filter -text -ident -working-tree-encoding diff\n");
  await git.raw(dir, ["add", "--all", "--force", "--", "."]);
}

async function validateSnapshots(cfg: ProjectConfig, workspace: string, repoIds: string[]): Promise<ValidationResult[]> {
  const results: ValidationResult[] = [];
  for (const repo of repoIds) {
    const commands = cfg.validation[repo] ?? [];
    if (!commands.length) results.push({ repo, status: "not-configured", command: [], output: "未配置验证命令" });
    for (const spec of commands) {
      try {
        const r = await run(spec.command, spec.args, { cwd: safeJoin(workspace, repo), timeoutMs: spec.timeoutMs });
        results.push({ repo, status: r.timedOut ? "inconclusive" : r.code === 0 ? "pass" : "fail",
          command: [spec.command, ...spec.args], output: `${r.stdout}\n${r.stderr}`.slice(-12000) });
      } catch (e) {
        results.push({ repo, status: "inconclusive", command: [spec.command, ...spec.args], output: (e as Error).message });
      }
    }
  }
  return results;
}

function renderReview(result: ReviewResult, index: ProjectIndex, proposal?: EditProposal): string {
  return ["# 需求代码审查", "", `状态：${result.status}`, `基线：${indexFingerprint(index)}`, "", result.summary, "",
    "源工作区没有被本流程编辑。workspace/ 是独立副本，patches/ 是相对于本次源码快照的差异，包含未提交源码基线。",
    "代码尚未合入。验证命令成功不等于业务需求已被证明正确。独立目录不是操作系统级沙箱。",
    `复制范围：索引中的 UTF-8 文本；${index.omissions.length} 个文件未纳入，二进制资产/依赖须按需准备。`, "",
    "## 改动与依据", "", ...(proposal?.edits ?? []).map((e) => `- ${e.file} (${e.operation})：${e.reason}\n  - ${e.evidence.join("；")}`), "",
    "## 验证", "", ...result.validation.map((v) => `- ${v.repo}: ${v.status} — ${v.command.join(" ")}\n\n\`\`\`text\n${v.output}\n\`\`\``), "",
    "## 待确认", "", ...result.questions.map((q) => `- ${q}`), ...(result.error ? [`- 错误：${result.error}`] : []), ""].join("\n");
}

/** Two-stage model protocol: inspect evidence, then propose exact edits for review. */
export async function developProject(index: ProjectIndex, cfg: ProjectConfig, requirement: string, model: Model): Promise<ReviewResult> {
  if (!requirement.trim()) throw new Error("需求不能为空");
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    const directory = safeJoin(cfg.output, `reviews/${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(directory, { recursive: true });
    const result: ReviewResult = { directory, status: "failed", summary: "", questions: [], changedFiles: [], validation: [] };
    let proposal: EditProposal | undefined;
    try {
      const context = projectContext(index, requirement, cfg);
      if (!context.files.length) throw new Error("未发现可分析源码，请检查扫描范围和 omissions.json");
      const plan = jsonObject(await model(`${modelInstructions(cfg)}\n需求：${requirement}\n` +
        '先分析需求和影响面，选择需要补读的代码、调用方和测试。返回 {"summary":"实施分析",' +
        '"readFiles":[{"id":"root/src/x.ts","startLine":1,"endLine":100}],"questions":[]}。' +
        "只有阻止正确实施的歧义放进 questions；不依赖任何特定编程语言。\n" + context.text));
      result.summary = textField(plan.summary, "summary");
      result.questions = stringList(plan.questions, "questions");
      const reads = parseReads(plan.readFiles, index, cfg.maxReadFiles);
      atomicWrite(path.join(directory, "plan.json"), JSON.stringify(plan, null, 2));
      if (result.questions.length) { result.status = "needs-clarification"; return result; }
      const expanded = projectContext(index, requirement, cfg, reads);
      const raw = await model(`${modelInstructions(cfg)}\n需求：${requirement}\n分析：${result.summary}\n` +
        '现在产出可审查的真实代码编辑。返回 {"summary":"改动说明","edits":[{"file":"root/src/x.ts",' +
        '"operation":"replace","search":"精确原文","replace":"完整替换文本","reason":"修改依据",' +
        '"evidence":["F:root/src/x.ts"]}],"questions":[]}。\n' +
        "replace 的 search 必须唯一精确匹配（包括空格）；create 用空 search 和完整新文件；delete 的 search 是完整原文件、replace 为空。" +
        "不要省略实现、不要伪代码；优先小范围替换；保留项目风格，必要时同时修改或新增测试。" +
        "路径必须使用地图的仓库ID前缀。不允许新增运行命令，只返回代码。材料不足就返回 questions，勿猜。\n" + expanded.text);
      proposal = parseProposal(raw, index, cfg, expanded.evidence);
      result.summary = proposal.summary; result.questions = proposal.questions;
      atomicWrite(path.join(directory, "proposal.json"), JSON.stringify(proposal, null, 2));
      if (proposal.questions.length) { result.status = "needs-clarification"; return result; }
      const changes = materializeEdits(index, proposal.edits);
      const created = [...changes.keys()].filter((id) => !index.files.some((f) => f.id === id));
      const git = new Git(cfg.gitExe, 120000);
      await assertSourceUnchanged(index, git, created);
      const workspace = path.join(directory, "workspace");
      // Copy all indexed repositories to keep sibling relative references available.
      for (const repo of index.repositories) fs.mkdirSync(safeJoin(workspace, repo.id), { recursive: true });
      for (const f of index.files) {
        const abs = safeJoin(workspace, f.id);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.text);
        const repo = index.repositories.find((r) => r.id === f.repo)!;
        fs.chmodSync(abs, fs.statSync(safeJoin(repo.root, f.path)).mode & 0o777);
      }
      const touchedRepos = [...new Set([...changes.keys()].map((id) => id.slice(0, id.indexOf("/"))))];
      for (const repo of touchedRepos) await initializeSnapshot(git, safeJoin(workspace, repo));
      for (const [id, content] of changes) {
        const abs = safeJoin(workspace, id);
        if (content === null) fs.unlinkSync(abs);
        else { fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content); }
      }
      for (const id of created) {
        const slash = id.indexOf("/");
        await git.raw(safeJoin(workspace, id.slice(0, slash)), ["add", "--intent-to-add", "--force", "--", id.slice(slash + 1)]);
      }
      result.changedFiles = [...changes.keys()];
      const diffs = new Map<string, string>();
      for (const repo of touchedRepos) {
        const diff = await git.raw(safeJoin(workspace, repo), ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--", "."]);
        if (!diff.trim()) throw new Error(`未生成实际 diff: ${repo}`);
        diffs.set(repo, diff);
        atomicWrite(path.join(directory, "patches", `${repo}.patch`), diff);
      }
      result.validation = await validateSnapshots(cfg, workspace, touchedRepos);
      // Build tools can rewrite sources. Do not report a stale patch as the validated result.
      for (const repo of touchedRepos) {
        const after = await git.raw(safeJoin(workspace, repo), ["diff", "--no-ext-diff", "--no-textconv", "--binary", "--", "."]);
        if (after !== diffs.get(repo)) result.validation.push({ repo, status: "inconclusive", command: [], output: "验证命令修改了源码，现有 patch 未代表验证后状态，请人工检查 workspace" });
        const extra = await git.raw(safeJoin(workspace, repo), ["ls-files", "--others", "--exclude-standard", "-z"]);
        if (extra.trim()) result.validation.push({ repo, status: "inconclusive", command: [], output: "验证生成了未纳入 patch 的非忽略文件，请人工检查 workspace" });
      }
      await assertSourceUnchanged(index, git, created);
      result.status = result.validation.some((v) => v.status === "fail" || v.status === "inconclusive") ? "validation-failed" :
        result.validation.some((v) => v.status === "not-configured") ? "unverified" : "ready-for-review";
    } catch (e) { result.status = "failed"; result.error = (e as Error).message; }
    finally {
      atomicWrite(path.join(directory, "manifest.json"), JSON.stringify({ ...result, requirement,
        baseline: indexFingerprint(index), repositories: index.repositories.map((r) => ({ id: r.id, head: r.head })),
        files: index.files.map((f) => ({ id: f.id, hash: f.hash })), omissions: index.omissions }, null, 2));
      atomicWrite(path.join(directory, "review.md"), renderReview(result, index, proposal));
    }
    return result;
  });
}
