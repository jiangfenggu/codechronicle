import * as fs from "node:fs";
import * as path from "node:path";
import { Git } from "../git";
import { hash, relativePath, safeJoin } from "./paths";
import type { ProjectConfig, ProjectIndex, Repository, SourceFile } from "./types";
import { identifyFileLanguage, LANGUAGE_REGISTRY_VERSION } from "../languages/registry";

const SKIP_DIRS = new Set([".git", ".hg", ".svn", "node_modules", "vendor", "target", "dist", "build",
  ".next", ".nuxt", ".venv", "venv", "__pycache__", ".idea", ".vscode", "coverage", ".cache",
  ".local", ".codex", ".agents", ".ssh", ".aws"]);
const BUILD = /(^|\/)(package\.json|pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|go\.mod|pyproject\.toml|requirements[^/]*\.txt|Gemfile|composer\.json|Makefile|CMakeLists\.txt|Dockerfile|[^/]+\.(csproj|sln))$/i;

export function excluded(rel: string, prefixes: string[] = []): boolean {
  const parts = rel.split("/");
  const base = parts[parts.length - 1] ?? "";
  return parts.some((p) => SKIP_DIRS.has(p.toLowerCase())) ||
    /^\.env(?:\.|$)/i.test(base) || /(?:^|[-_.])(credentials?|secrets?)(?:[-_.]|$)/i.test(base) ||
    /\.(pem|key|p12|pfx|jks|keystore)$/i.test(base) || /^id_(rsa|ed25519|ecdsa)$/i.test(base) ||
    /^(\.npmrc|\.pypirc|\.netrc|project\.config\.json)$/i.test(base) || /\.local\./i.test(base) ||
    prefixes.some((p) => rel === p || rel.startsWith(p.replace(/\/$/, "") + "/"));
}

export function fileKind(rel: string): SourceFile["kind"] {
  if (BUILD.test(rel)) return "build";
  if (/\.(md|rst|txt)$/i.test(rel) || /(^|\/)(README|LICENSE|CONTRIBUTING)/i.test(rel)) return "doc";
  if (/\.(json|xml|ya?ml|toml|ini|properties)$/i.test(rel)) return "config";
  return "code";
}

export function sourceHints(text: string): Pick<SourceFile, "symbols" | "imports"> {
  const symbols: SourceFile["symbols"] = [];
  const imports = new Set<string>();
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    // Heuristics deliberately retain line evidence; they do not claim AST completeness.
    const symbol = /\b(?:class|interface|enum|struct|trait|type|def|fn|func|function|module)\s+([\p{L}_$][\p{L}\p{N}_$]*)/u.exec(line) ??
      /\b(?:export\s+)?(?:const|let|var)\s+([\p{L}_$][\p{L}\p{N}_$]*)\s*=/u.exec(line);
    if (symbol?.[1] && symbols.length < 300) symbols.push({ name: symbol[1], line: i + 1 });
    const dep = /\bfrom\s+["']([^"']+)["']|\brequire\s*\(["']([^"']+)["']|^\s*(?:import|from|use|#include)\s+["'<]?([\w./:@-]+)/.exec(line);
    const name = dep?.[1] ?? dep?.[2] ?? dep?.[3];
    if (name && imports.size < 100) imports.add(name);
  }
  return { symbols, imports: [...imports] };
}

export async function discoverProject(root: string, git: Git): Promise<Repository[]> {
  const roots: { id: string; root: string }[] = [];
  if (fs.existsSync(path.join(root, ".git"))) roots.push({ id: "root", root });
  else {
    for (const e of fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && !excluded(e.name) && fs.existsSync(path.join(root, e.name, ".git"))) {
        relativePath(e.name);
        roots.push({ id: e.name, root: path.join(root, e.name) });
      }
    }
  }
  if (!roots.length) roots.push({ id: "root", root });
  const repos: Repository[] = [];
  for (const item of roots) {
    const hasGit = fs.existsSync(path.join(item.root, ".git"));
    let head: string | null = null;
    if (hasGit) {
      // Fail for corrupt repositories, but accept unborn HEAD.
      await git.raw(item.root, ["rev-parse", "--git-dir"]);
      try { head = (await git.raw(item.root, ["rev-parse", "--verify", "HEAD"])).trim(); }
      catch {
        const count = (await git.raw(item.root, ["rev-list", "--all", "--count"])).trim();
        if (count !== "0") throw new Error(`无法读取 ${item.id} HEAD`);
      }
    }
    repos.push({ ...item, git: hasGit, head });
  }
  return repos;
}

function walk(root: string, maxEntries: number, prefixes: string[], repoId: string): string[] {
  const files: string[] = [];
  const pending = [""];
  let visited = 0;
  while (pending.length) {
    const dir = pending.pop()!;
    for (const e of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
      if (++visited > maxEntries) throw new Error(`目录扫描超过 ${maxEntries} 项，请缩小 root 或使用 Git 忽略规则`);
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (excluded(rel, prefixes) || excluded(`${repoId}/${rel}`, prefixes)) continue;
      if (e.isDirectory()) pending.push(rel);
      else files.push(rel); // Symlinks are reported by safeJoin, never followed.
    }
  }
  return files;
}

export async function listSourcePaths(repo: Repository, git: Git, maxEntries = 1000000, prefixes: string[] = []): Promise<string[]> {
  const listed = repo.git
    ? (await git.raw(repo.root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"])).split("\0").filter(Boolean)
    : walk(repo.root, maxEntries, prefixes, repo.id);
  return [...new Set(listed)].sort();
}

export function sourcePolicy(cfg: ProjectConfig): string {
  return hash(JSON.stringify({ root: cfg.root, exclude: cfg.exclude, maxFiles: cfg.maxFiles,
    maxFileBytes: cfg.maxFileBytes, maxIndexBytes: cfg.maxIndexBytes, languageRegistry: LANGUAGE_REGISTRY_VERSION }));
}

export async function sourceInventory(repo: Repository, git: Git, cfg: ProjectConfig): Promise<string[]> {
  return (await listSourcePaths(repo, git, cfg.maxFiles * 20, cfg.exclude))
    .filter((rel) => !excluded(rel, cfg.exclude) && !excluded(`${repo.id}/${rel}`, cfg.exclude));
}

export async function scanProject(cfg: ProjectConfig, git: Git, previous?: ProjectIndex): Promise<ProjectIndex> {
  const repositories = await discoverProject(cfg.root, git);
  const old = new Map(previous?.root === cfg.root ? previous.files.map((f) => [f.id, f]) : []);
  const files: SourceFile[] = [];
  const omissions: ProjectIndex["omissions"] = [];
  let bytes = 0;
  let reusedFiles = 0;
  const inventory: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  for (const repo of repositories) {
    const listed = await listSourcePaths(repo, git, cfg.maxFiles * 20, cfg.exclude);
    inventory[repo.id] = listed.filter((rel) => !excluded(rel, cfg.exclude) && !excluded(`${repo.id}/${rel}`, cfg.exclude));
    for (const rel of listed) {
      const id = `${repo.id}/${rel}`;
      if (excluded(rel, cfg.exclude) || excluded(id, cfg.exclude)) {
        omissions.push({ path: id, reason: "excluded" });
        continue;
      }
      if (files.length >= cfg.maxFiles || bytes >= cfg.maxIndexBytes) {
        omissions.push({ path: id, reason: "index-budget" });
        continue;
      }
      try {
        const abs = safeJoin(repo.root, rel);
        const stat = fs.statSync(abs);
        if (!stat.isFile()) { omissions.push({ path: id, reason: "not-regular-file/submodule" }); continue; }
        if (stat.size > cfg.maxFileBytes) { omissions.push({ path: id, reason: "file-budget" }); continue; }
        if (bytes + stat.size > cfg.maxIndexBytes) { omissions.push({ path: id, reason: "index-budget" }); continue; }
        const data = fs.readFileSync(abs);
        if (data.includes(0)) { omissions.push({ path: id, reason: "binary" }); continue; }
        let text: string;
        try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data); }
        catch { omissions.push({ path: id, reason: "not-utf8" }); continue; }
        const contentHash = hash(data);
        const cached = old.get(id);
        if (cached?.hash === contentHash && cached.text === text) { files.push({ ...cached, language: identifyFileLanguage(rel).name, mode: stat.mode & 0o777 }); reusedFiles++; }
        else files.push({ id, repo: repo.id, path: rel, hash: contentHash, bytes: data.length,
          mode: stat.mode & 0o777,
          language: identifyFileLanguage(rel).name,
          kind: fileKind(rel), text, truncated: false, ...sourceHints(text) });
        bytes += data.length;
      } catch (e) { omissions.push({ path: id, reason: (e as Error).message }); }
    }
  }
  return { version: 1, root: cfg.root, generatedAt: new Date().toISOString(), repositories, files,
    history: {}, omissions, reusedFiles, inventory, sourcePolicy: sourcePolicy(cfg) };
}
