import * as fs from "node:fs";
import * as path from "node:path";

/** 项目级知识上下文：把历史需求与当前工程事实连接起来。 */
export interface ProjectContext {
  generatedAt: string;
  repoRoot: string;
  repositories: string[];
  documents: { path: string; content: string }[];
  conventions: string[];
  entrypoints: { repo: string; path: string; kind: string }[];
}

const DOC_NAMES = [
  "README.md", "CONTRIBUTING.md", "架构.md", "设计.md", "开发规范.md",
  "docs/README.md", "docs/architecture.md", "docs/开发规范.md",
];
const MAX_DOC = 12000;

function candidates(root: string, rel: string): string[] {
  const abs = path.join(root, rel);
  const out = [abs];
  if (/^[A-Za-z]:[\\/]/.test(root)) {
    out.push(`/mnt/${root[0]?.toLowerCase()}/${root.slice(3).replace(/\\/g, "/")}/${rel}`);
  }
  return out;
}

function readFirst(root: string, rel: string): string | null {
  for (const f of candidates(root, rel)) {
    try { return fs.readFileSync(f, "utf8"); } catch { /* next */ }
  }
  return null;
}

/** 读取项目说明和少量结构事实，不读取业务代码全文，避免提示词爆炸。 */
export function loadProjectContext(repoRoot: string, kbDir: string): ProjectContext {
  const documents: { path: string; content: string }[] = [];
  const root = repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
  for (const rel of DOC_NAMES) {
    const content = readFirst(root, rel);
    if (content) documents.push({ path: rel, content: content.slice(0, MAX_DOC) });
  }

  const repositories: string[] = [];
  const entrypoints: { repo: string; path: string; kind: string }[] = [];
  for (const base of [root, `/mnt/${root[0]?.toLowerCase()}/${root.slice(3)}`]) {
    try {
      for (const e of fs.readdirSync(base, { withFileTypes: true })) {
        if (!e.isDirectory() || !fs.existsSync(path.join(base, e.name, ".git"))) continue;
        if (!repositories.includes(e.name)) repositories.push(e.name);
        for (const rel of ["pom.xml", "build.gradle", "package.json", "README.md"]) {
          if (fs.existsSync(path.join(base, e.name, rel))) {
            entrypoints.push({ repo: e.name, path: rel, kind: rel === "README.md" ? "说明" : "构建入口" });
          }
        }
      }
      if (repositories.length > 0) break;
    } catch { /* try compatible path */ }
  }

  const conventions: string[] = [
    "当前代码优先于历史提交；历史只说明演进背景。",
    "涉及数据库、接口契约、配置和权限的需求，必须把跨仓库影响面列全。",
    "不能确认的表结构、调用方和业务规则必须列为待确认问题。",
    "需求落地方案必须引用文件路径和方法/类，而不是只给抽象建议。",
  ];
  // 允许用户维护一个人工校正的项目上下文，不被自动生成覆盖。
  const curated = readFirst(kbDir, "project-context.md");
  if (curated) documents.push({ path: "kb/project-context.md", content: curated.slice(0, MAX_DOC) });

  return { generatedAt: new Date().toISOString(), repoRoot, repositories: repositories.sort(), documents, conventions, entrypoints };
}

export function renderProjectContext(ctx: ProjectContext): string {
  const lines = [
    "# 项目当前上下文（自动汇总）", "", `生成时间：${ctx.generatedAt}`, "",
    "## 当前仓库", "", ctx.repositories.map((r) => `- ${r}`).join("\n") || "- 未发现", "",
    "## 构建/说明入口", "", ...ctx.entrypoints.map((e) => `- ${e.repo}/${e.path}（${e.kind}）`), "",
    "## 项目规范", "", ...ctx.conventions.map((x) => `- ${x}`), "",
  ];
  for (const d of ctx.documents) lines.push(`## ${d.path}`, "", d.content, "");
  return lines.join("\n");
}

export function saveProjectContext(ctx: ProjectContext, kbDir: string): string {
  const file = path.join(kbDir, "project-context.auto.md");
  fs.mkdirSync(kbDir, { recursive: true });
  fs.writeFileSync(file, renderProjectContext(ctx), "utf8");
  return file;
}
