import { assertWritableStorage } from "./storage-compatibility";
import * as fs from "node:fs";
import * as path from "node:path";
import { atomicWrite, hash, safeJoin } from "./paths";
import { terms } from "./chunks";
import type { ProjectConfig, ProjectIndex } from "./types";
import { projectIdentity } from "./identity";
export { projectIdentity } from "./identity";

export interface EngineeringEvent {
  id: string;
  project: string;
  kind: "commit" | "audit" | "proposal" | "validation";
  repositories: string[];
  source: string;
  occurredAt: string;
  summary: string;
  outcome: string;
  evidence: string[];
  commit?: { sha: string; parents: string[]; truncated: boolean };
  artifact?: { path: string; hash: string };
}
interface EventLedger { version: 1; events: EngineeringEvent[] }
const file = (cfg: ProjectConfig) => safeJoin(cfg.output, "knowledge/engineering-events.json");
const eventId = (e: Omit<EngineeringEvent, "id">): string => `E:${hash(JSON.stringify(e)).slice(0, 32)}`;

export function loadEvents(cfg: ProjectConfig): EngineeringEvent[] {
  const target = file(cfg);
  if (!fs.existsSync(target)) return [];
  const project = projectIdentity(cfg);
  try {
    if (fs.statSync(target).size > 32000000) throw new Error("size");
    return parseEventLedger(JSON.parse(fs.readFileSync(target, "utf8")), project);
  } catch { throw new Error("工程事件记录损坏、作用域不符或超出限制；不会覆盖原始记录"); }
}

/**
 * 解析已经有界读取的事件账本，供普通加载与存储引用检查共用。
 * @param raw 未知 JSON 对象，不因目录内存在文件就认为可信。
 * @param project 当前原生项目身份。
 * @returns 已校验的工程事件；不补读磁盘，不创建或修复事件。
 * @throws 版本、身份、事件内容摘要或固定来源结构不符时拒绝。
 */
export function parseEventLedger(raw: unknown, project: string): EngineeringEvent[] {
  try {
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).sort().join(",") !== "events,version") throw new Error("shape");
    const ledger = raw as EventLedger;
    if (ledger.version !== 1 || !Array.isArray(ledger.events) || ledger.events.length > 50000) throw new Error("shape");
    const ids = new Set<string>();
    for (const e of ledger.events) {
      const { id, ...body } = e;
      if (id !== eventId(body) || ids.has(id) || e.project !== project ||
        !["commit", "audit", "proposal", "validation"].includes(e.kind) || !Array.isArray(e.repositories) ||
        !e.repositories.length || e.repositories.some((r) => typeof r !== "string") || typeof e.summary !== "string" ||
        typeof e.source !== "string" || typeof e.outcome !== "string" || typeof e.occurredAt !== "string" ||
        !Array.isArray(e.evidence) || e.evidence.some((r) => typeof r !== "string")) throw new Error("event");
      if (e.kind === "commit" ? !e.commit || !Array.isArray(e.commit.parents) : !e.artifact) throw new Error("source");
      ids.add(id);
    }
    return ledger.events;
  } catch { throw new Error("工程事件记录损坏、作用域不符或超出限制；不会覆盖原始记录"); }
}

/** Caller holds the project lock. A batch is idempotent and publishes atomically. */
export function appendEvents(cfg: ProjectConfig, drafts: Omit<EngineeringEvent, "id" | "project">[]): EngineeringEvent[] {
  assertWritableStorage(cfg.output, cfg.projectId);
  const previous = loadEvents(cfg); const ids = new Set(previous.map((e) => e.id));
  const added: EngineeringEvent[] = [];
  for (const draft of drafts) {
    const body = { project: projectIdentity(cfg), ...draft };
    const id = eventId(body);
    if (!ids.has(id)) { added.push({ id, ...body }); ids.add(id); }
  }
  if (!added.length) return [];
  const events = [...previous, ...added]; const data = JSON.stringify({ version: 1, events });
  if (events.length > 50000 || Buffer.byteLength(data) > 32000000) throw new Error("工程事件达到容量限制；请备份并归档输出目录");
  atomicWrite(file(cfg), data);
  return added;
}

export function recordCommitEvents(index: ProjectIndex, cfg: ProjectConfig): void {
  appendEvents(cfg, Object.entries(index.history).flatMap(([repo, history]) => history.entries.map((e) => ({
    kind: "commit" as const, repositories: [repo], source: `C:${repo}:${e.sha}`, occurredAt: e.date,
    summary: `${e.subject}\n${e.body}`.slice(0, 800), outcome: "recorded-commit-not-validation",
    evidence: [`C:${repo}:${e.sha}`], commit: { sha: e.sha, parents: e.parents, truncated: e.truncated },
  }))));
}

export function recordArtifactEvents(cfg: ProjectConfig, artifact: string,
  drafts: Omit<EngineeringEvent, "id" | "project" | "artifact" | "occurredAt">[]): void {
  const relative = path.relative(cfg.output, artifact).split(path.sep).join("/");
  const target = safeJoin(cfg.output, relative);
  const content = fs.readFileSync(target);
  // Use artifact timestamp only once; repeated imports remain stable.
  const occurredAt = fs.statSync(target).mtime.toISOString();
  appendEvents(cfg, drafts.map((e) => ({ ...e, occurredAt, artifact: { path: relative, hash: hash(content) } })));
}

export function eventAvailable(event: EngineeringEvent, index: ProjectIndex, cfg: ProjectConfig, project = projectIdentity(cfg), artifactHash?: (relative:string)=>string|null): boolean {
  if (event.project !== project || event.repositories.some((r) => !index.repositories.some((repo) => repo.id === r))) return false;
  if (event.kind === "commit") return event.repositories.length === 1 &&
    !!index.history[event.repositories[0]!]?.entries.some((e) => `C:${event.repositories[0]}:${e.sha}` === event.source);
  try {
    if (!event.artifact) return false;
      // 只读快照查询可传入已计量并绑定的摘要，避免每条记忆反复读同一个大产物。
      // 默认调用保持原磁盘核验；资格规则仍由本函数决定。
      if (artifactHash) return artifactHash(event.artifact.path) === event.artifact.hash;
    const target = safeJoin(cfg.output, event.artifact.path);
    return fs.statSync(target).size <= 16000000 && hash(fs.readFileSync(target)) === event.artifact.hash;
  } catch { return false; }
}

/** Filter by repository before ranking; paths and summaries never widen scope. */
export function selectEvents(index: ProjectIndex, cfg: ProjectConfig, query: string, repositories: Set<string>, budget: number): { text: string; events: EngineeringEvent[] } {
  const project = projectIdentity(cfg);
  const words = new Set(terms(query));
  const scored = loadEvents(cfg).filter((e) => e.repositories.every((r) => repositories.has(r)) && eventAvailable(e, index, cfg, project))
    .map((event) => ({ event, score: terms(`${event.summary}\n${event.source}`).filter((w) => words.has(w)).length }))
    .filter((e) => e.score > 0).sort((a, b) => b.score - a.score || b.event.occurredAt.localeCompare(a.event.occurredAt) || a.event.id.localeCompare(b.event.id));
  let text = "\n工程事件（历史记录，不证明当前实现、测试通过、人工采纳或已合并）：\n";
  const events: EngineeringEvent[] = [];
  for (const { event } of scored) {
    const row = `[${event.id}] ${event.kind} ${event.outcome} repos=${event.repositories.join(",")}\n${event.summary}\n来源：${event.source}; evidence=${event.evidence.join(",")}\n`;
    if (text.length + row.length > budget || events.length >= 12) continue;
    text += row; events.push(event);
  }
  return { text: events.length ? text : "", events };
}
