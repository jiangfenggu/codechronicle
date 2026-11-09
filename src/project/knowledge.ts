import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, hash, safeJoin } from "./paths";
import { curatedFingerprint, fingerprint } from "./baseline";
import type { ProjectConfig, ProjectIndex, SourceFile } from "./types";
import { domainFingerprint, knowledgeIsCurrent, latestKnowledge, loadKnowledgeLedger, parseKnowledgeLedger } from "./domain-store";
import { taskFingerprint } from "./policies";
import { loadExperiences, parseExperienceLedger } from "./experience-store";
import { loadEvents, parseEventLedger } from "./events";
import { assertWritableStorage } from "./storage-compatibility";

interface ModuleKnowledge {
  id: string;
  repo: string;
  directory: string;
  basis: string;
  record: string;
  files: { id: string; hash: string; object: string }[];
  evidence: string[];
  status: "new" | "changed" | "unchanged";
}

interface KnowledgeCatalog {
  version: 1;
  baseline: string;
  curated: string;
  domain?: string;
  generatedAt: string;
  modules: ModuleKnowledge[];
  removed: string[];
}

/**
 * Web 导入的内部读写控制，HTTP 不能提交这些函数。
 * Java 对照：这是注入的 I/O 接口；发布算法不变，读取预算和写入授权由应用服务负责。
 * read 缺文件返回 null，预算/链接/并发变化必须抛错；不能用空正文掩盖拒绝原因。
 */
export interface KnowledgePublishControl {
  projectId: string;
  read: (relative: string, maxBytes: number) => Buffer | null;
  readPolicy: (file: string, maxBytes: number) => Buffer;
  beforeWrite: () => void;
  accountNativeReads: (bytes: number) => void;
}

function publishWrite(cfg: ProjectConfig, relative: string, value: string, control?: KnowledgePublishControl): void {
  control?.beforeWrite();
  atomicWrite(control ? safeJoin(cfg.output, relative) : path.join(cfg.output, relative), value);
}

function objectFile(cfg: ProjectConfig, value: string, extension: string, control?: KnowledgePublishControl): string {
  const relative = `knowledge/objects/${hash(value)}.${extension}`;
  const target = path.join(cfg.output, relative);
  let present = false;
  if (control) present = control.read(relative, Math.max(1, Buffer.byteLength(value)))?.toString("utf8") === value;
  else try { present = fs.readFileSync(target, "utf8") === value; } catch { /* New or damaged object. */ }
  if (!present) publishWrite(cfg, relative, value, control);
  return relative;
}

function readCatalog(cfg: ProjectConfig, control?: KnowledgePublishControl): KnowledgeCatalog | undefined {
  // 读取在解析 try 外：坏派生 JSON 可以重建，预算耗尽和链接不能被当作可重建 JSON。
  const bounded = control?.read("knowledge/catalog.json", 32000000);
  try {
    const catalog = JSON.parse(control ? bounded?.toString("utf8") ?? "null" : fs.readFileSync(path.join(cfg.output, "knowledge", "catalog.json"), "utf8")) as KnowledgeCatalog;
    if (catalog.version === 1 && Array.isArray(catalog.modules) && catalog.modules.every((m) => m &&
      typeof m.id === "string" && typeof m.basis === "string" && Array.isArray(m.files))) return catalog;
  } catch { /* Derived knowledge is rebuilt from authoritative source evidence. */ }
  return undefined;
}

/**
 * 从当前索引和原生记忆发布派生目录。目录分组不表示推断出的业务边界。
 * @param control Web 导入时传入有界 reader 和写前授权；CLI 省略保持既有行为。
 * @throws 受控读取/授权失败直接抛出；调用者保留已提交的候选，只将展示标为待恢复。
 * @remarks 账本是权威事实，catalog/status 是可恢复展示；它们不是跨文件原子事务。
 */
export function publishKnowledge(index: ProjectIndex, cfg: ProjectConfig, control?: KnowledgePublishControl): void {
  // 原生格式门禁最多读恢复标记4KB、兼容标记两次16KB、身份两次4KB；这是保守预留。
  control?.accountNativeReads(44288);
  assertWritableStorage(cfg.output, cfg.projectId);
  const previous = readCatalog(cfg, control);
  const inputs = control ? {
    knowledge: parseKnowledgeLedger(JSON.parse(control.read("knowledge/domain.json", 8000000)?.toString("utf8") ?? '{"version":1,"revisions":[]}'), control.projectId),
    ledger: parseExperienceLedger(JSON.parse(control.read("knowledge/experiences.json", 8000000)?.toString("utf8") ?? '{"version":1,"revisions":[]}'), control.projectId),
    events: parseEventLedger(JSON.parse(control.read("knowledge/engineering-events.json", 32000000)?.toString("utf8") ?? '{"version":1,"events":[]}'), control.projectId),
    artifactHash: (relative: string) => { const bytes = control.read(relative, 16000000); return bytes === null ? null : hash(bytes); },
  } : undefined;
  const boundedCurated = control?.read("curated.md", 32000000) ?? Buffer.alloc(0);
  // 原生联合指纹仍含已接受经验引用的产物，不能只用账本摘要代替。
  const domain = domainFingerprint(cfg, inputs);
  const old = new Map(previous?.modules.map((m) => [m.id, m]) ?? []);
  const groups = new Map<string, { repo: string; directory: string; files: SourceFile[] }>();
  for (const file of index.files) {
    const directory = file.path.includes("/") ? file.path.split("/")[0]! : "";
    const id = JSON.stringify([file.repo, directory]);
    if (!groups.has(id)) groups.set(id, { repo: file.repo, directory, files: [] });
    groups.get(id)!.files.push(file);
  }
  const modules: ModuleKnowledge[] = [];
  for (const [id, group] of groups) {
    const commits = (index.history[group.repo]?.entries ?? []).filter((c) => c.files.some((f) =>
      [f.path, f.previousPath].some((p) => p !== undefined &&
        (group.directory ? p.startsWith(group.directory + "/") : !p.includes("/")))));
    const facts = {
      id, repo: group.repo, directory: group.directory,
      files: group.files.map((f) => ({ id: f.id, hash: f.hash, mode: f.mode, language: f.language, kind: f.kind,
        symbols: f.symbols, imports: f.imports, object: objectFile(cfg, f.text, "txt", control) })),
      commits: commits.map((c) => ({ sha: c.sha, parents: c.parents, date: c.date, subject: c.subject,
        diffHash: hash(c.diff), truncated: c.truncated })),
    };
    const data = JSON.stringify(facts, null, 2);
    const basis = hash(data);
    const record = objectFile(cfg, data, "json", control);
    modules.push({ id, repo: group.repo, directory: group.directory, basis, record,
      files: facts.files.map((f) => ({ id: f.id, hash: f.hash, object: f.object })),
      evidence: [...facts.files.map((f) => `F:${f.id}`), ...commits.map((c) => `C:${group.repo}:${c.sha}`)],
      status: !old.has(id) ? "new" : old.get(id)!.basis === basis ? "unchanged" : "changed" });
  }
  const catalog: KnowledgeCatalog = { version: 1, baseline: fingerprint(index), curated: control ? hash(boundedCurated) : curatedFingerprint(cfg), domain,
    generatedAt: index.generatedAt, modules, removed: [...old.keys()].filter((id) => !groups.has(id)) };
  const snapshot = `knowledge/snapshots/${catalog.baseline}-${catalog.curated}-${catalog.domain}.json`;
  // Preserve a reproducible source/history snapshot plus human input; never overwrite curated.md.
  let curated = "";
  if (control) curated = boundedCurated.toString("utf8");
  else try { curated = fs.readFileSync(path.join(cfg.output, "curated.md"), "utf8"); } catch { /* Optional. */ }
  const manifest = { projectId: index.projectId, baseline: catalog.baseline, curated: objectFile(cfg, curated, "txt", control),
    domain: objectFile(cfg, JSON.stringify(inputs?.knowledge ?? loadKnowledgeLedger(cfg)), "json", control),
    experiences: objectFile(cfg, JSON.stringify(inputs?.ledger ?? loadExperiences(cfg)), "json", control),
    events: objectFile(cfg, JSON.stringify(inputs?.events ?? loadEvents(cfg)), "json", control),
    modules: modules.map(({ status: _status, ...m }) => m),
    history: objectFile(cfg, JSON.stringify(index.history), "json", control), omissions: index.omissions };
  publishWrite(cfg, snapshot, JSON.stringify(manifest, null, 2), control);
  publishWrite(cfg, "knowledge/catalog.json", JSON.stringify(catalog, null, 2), control);
  writeStatus(catalog, cfg, index, control, inputs?.knowledge);
}

function writeStatus(catalog: KnowledgeCatalog, cfg: ProjectConfig, index: ProjectIndex, control?: KnowledgePublishControl, knowledge?: ReturnType<typeof loadKnowledgeLedger>): void {
  const modules = catalog.modules;
  const snapshot = `knowledge/snapshots/${catalog.baseline}-${catalog.curated}-${catalog.domain}.json`;
  const status: Record<string, unknown> = { baseline: catalog.baseline, snapshot, modules: modules.length,
    changedModules: modules.filter((m) => m.status !== "unchanged").map((m) => m.id), removedModules: catalog.removed };
  for (const kind of ["ask", "explain"]) {
    const bounded = control?.read(`latest-${kind}.json`, 16000);
    // 受控规范读取的拒绝不能被下面“无最近任务”降级分支吞掉。
    const task = control && bounded ? taskFingerprint(cfg, false, control.readPolicy) : undefined;
    try {
      const latest = JSON.parse(control ? bounded?.toString("utf8") ?? "null" : fs.readFileSync(path.join(cfg.output, `latest-${kind}.json`), "utf8"));
      status[kind] = { status: latest.baseline === catalog.baseline && latest.curated === catalog.curated && latest.domain === catalog.domain && latest.task === (task ?? taskFingerprint(cfg)) ? "current" : "stale", file: latest.file };
      if (latest.external?.assets) (status[kind] as Record<string, unknown>).external = { status: "not-rechecked", fingerprint: latest.external.fingerprint,
        note: "这里只核对原生基线；外部材料需要重新运行任务复核" };
    } catch { status[kind] = { status: "missing" }; }
  }
  const entries = latestKnowledge(knowledge ?? loadKnowledgeLedger(cfg));
  status.businessKnowledge = { total: entries.length,
    acceptedCurrent: entries.filter((e) => e.decision === "accepted" && knowledgeIsCurrent(e, index)).length,
    acceptedStale: entries.filter((e) => e.decision === "accepted" && !knowledgeIsCurrent(e, index)).length,
    candidates: entries.filter((e) => e.decision === "candidate").length,
    rejected: entries.filter((e) => e.decision === "rejected").length };
  publishWrite(cfg, "knowledge-status.json", JSON.stringify(status, null, 2), control);
}

export function refreshKnowledgeStatus(index: ProjectIndex, cfg: ProjectConfig): void {
  assertWritableStorage(cfg.output, cfg.projectId);
  const catalog = readCatalog(cfg);
  if (catalog?.baseline === fingerprint(index)) {
    if (catalog.curated !== curatedFingerprint(cfg) || catalog.domain !== domainFingerprint(cfg)) publishKnowledge(index, cfg);
    else writeStatus(catalog, cfg, index);
  }
}

export function knowledgeContext(index: ProjectIndex, cfg: ProjectConfig, budget: number): string {
  const catalog = readCatalog(cfg);
  if (!catalog || catalog.baseline !== fingerprint(index)) return "";
  let text = "\n版本化知识目录（按顶层目录分组；不是已证明的业务模块或调用图）：\n";
  for (const module of catalog.modules) {
    const line = `${module.repo}/${module.directory || '(root)'}: ${module.files.length} files; ${module.status}; ${module.files.slice(0, 3).map((f) => f.id).join(', ')}\n`;
    if (text.length + line.length > budget) break;
    text += line;
  }
  return text;
}
