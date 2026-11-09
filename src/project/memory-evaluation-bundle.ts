/** E4a 任务包 Repository；Java 对照：有界 JSON 校验、独占写入和精确内容版本绑定。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { hash, relativePath, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { excluded } from "./scan";
import { SCENARIO_TASK_KINDS } from "./scenario-rules";
import { createMemoryControl, controlReference, MEMORY_CONTROL_VERSION } from "./memory-evaluation-data";
import type { ControlCorpus, ControlTasks, ControlGold } from "./memory-evaluation-data";

export interface MemoryEvaluationPlan { version: 1; id: string; kind: "synthetic-control"; createdAt: string;
  controlVersion: string; protocolHash: string; corpusHash: string; tasksHash: string; goldHash: string; cases: number }
export interface MemoryEvaluationBundle { corpus: ControlCorpus; tasks: ControlTasks; gold: ControlGold;
  plan: MemoryEvaluationPlan; planHash: string; bundleHash: string }
export const EVALUATION_MAX_BYTES = 4000000;
const digest = (raw: unknown) => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
export const evaluationObject = (raw: unknown, keys: string[]): Record<string, unknown> => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length || Object.keys(raw).some(key => !keys.includes(key))) throw new Error("评测JSON字段无效或含未知字段");
  return raw as Record<string, unknown>;
};
const text = (raw: unknown, max: number) => typeof raw === "string" && raw.trim().length > 0 && raw.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(raw);
const id = (raw: unknown) => typeof raw === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(raw);

/**
 * 计算实际执行的检索、门禁、缓存和评测协议代码指纹。
 * @returns 只含摘要的当前协议版本；Java 对照：部署制品版本绑定。
 * @throws 运行文件缺失时拒绝，不能把旧任务包静默迁移到新实现。
 */
export function memoryEvaluationProtocolHash(): string {
  const extension = path.extname(__filename);
  const names = ["memory-evaluation-data", "memory-evaluation-bundle", "memory-evaluation-run", "memory-evaluation-score", "context", "chunks", "memory-eligibility",
    "memory-retrieval", "domain-store", "experience-store", "scenario-session", "scenario-rules", "scenario-facts", "scenario-config", "embeddings", "embedding-config",
    "cache-producer-proof", "cache-quarantine-operations", "cache-quarantine-store", "cache-quarantine-replay", "cache-maintenance-plan", "cache-plan-record", "cache-manifest-store",
    "retained-reference-closure", "cache-storage", "cache-config", "baseline", "events", "identity", "index", "scan", "config", "language-inspect", "graph", "paths", "policies", "../git", "../languages/registry"];
  return hash(JSON.stringify([names.map(name => [name, hash(fs.readFileSync(path.join(__dirname, name + extension)))]),
    hash(fs.readFileSync(path.join(__dirname, "..", "..", "policies", "retrieval.md"))), process.version]));
}

/**
 * 严格解析合成语料，路径只用于新的夹具文件。
 * @param raw 有界未校验的 JSON 值。
 * @returns 固定来源类型的语料 DTO；Java 对照：Bean Validation。
 * @throws 未知字段、重复标识、非法路径或容量超限时拒绝。
 */
export function parseControlCorpus(raw: unknown): ControlCorpus {
  const o = evaluationObject(raw, ["version", "kind", "sources", "memories"]);
  if (o.version !== 1 || o.kind !== "synthetic-control" || !Array.isArray(o.sources) || !o.sources.length || o.sources.length > 32 ||
    !Array.isArray(o.memories) || !o.memories.length || o.memories.length > 64) throw new Error("评测语料版本或容量无效");
  const languages = new Set<string>(), refs = new Set<string>();
  for (const rawSource of o.sources) {
    const source = evaluationObject(rawSource, ["language", "path", "text"]);
    if (!id(source.language) || languages.has(source.language as string) || !text(source.path, 128) || !text(source.text, 64000)) throw new Error("评测源码规格无效");
    relativePath(source.path as string);
    if ((source.path as string).includes("/") || excluded(source.path as string)) throw new Error("评测源码须为安全单文件名");
    languages.add(source.language as string);
  }
  for (const rawMemory of o.memories) {
    const memory = evaluationObject(rawMemory, ["slot", "kind", "title", "text", "gate", "scenario", "crossRepo"]);
    if (!id(memory.slot) || !["K", "X"].includes(memory.kind as string) || !text(memory.title, 512) || !text(memory.text, 16000) ||
      !["current", "candidate", "archived", "stale"].includes(memory.gate as string) || !["task", "blocked", "unknown", "legacy"].includes(memory.scenario as string) ||
      typeof memory.crossRepo !== "boolean" || memory.crossRepo && memory.kind !== "X") throw new Error("评测记忆规格无效");
    const reference = controlReference(memory as unknown as ControlCorpus["memories"][number]);
    if (refs.has(reference)) throw new Error("评测记忆标识重复"); refs.add(reference);
  }
  return o as unknown as ControlCorpus;
}

/**
 * 严格解析任务规格并检查语言来源、ID 和上下文容量。
 * @param raw 未校验任务 JSON。
 * @param corpus 已受检的完整语料。
 * @returns 可绑定精确计划的任务 DTO；Java 对照：请求校验器。
 * @throws 非法范围、重复 ID 或缺失来源时拒绝。
 */
export function parseControlTasks(raw: unknown, corpus: ControlCorpus): ControlTasks {
  const o = evaluationObject(raw, ["version", "tasks"]), ids = new Set<string>();
  if (o.version !== 1 || !Array.isArray(o.tasks) || !o.tasks.length || o.tasks.length > 64) throw new Error("评测任务容量或版本无效");
  for (const rawTask of o.tasks) {
    const task = evaluationObject(rawTask, ["id", "language", "query", "task", "mode", "contextChars", "linked", "form"]);
    if (!id(task.id) || ids.has(task.id as string) || !corpus.sources.some(source => source.language === task.language) || !text(task.query, 3000) ||
      !SCENARIO_TASK_KINDS.includes(task.task as never) || !["off", "observe", "enforce"].includes(task.mode as string) || !Number.isSafeInteger(task.contextChars) ||
      (task.contextChars as number) < 2000 || (task.contextChars as number) > 32000 || typeof task.linked !== "boolean" || !["normal", "budget", "no-eligible"].includes(task.form as string)) throw new Error("评测任务规格无效");
    ids.add(task.id as string);
  }
  return o as unknown as ControlTasks;
}

/**
 * 独立解析预先写定的作者 Gold，要求完整覆盖；不重新计算真值。
 * @param raw 未校验规范 JSON。
 * @param corpus 已受检语料。
 * @param tasks 已受检任务。
 * @returns 完整作者规范；Java 对照：评分标注导入 DTO。
 * @throws 来源标签、引用覆盖或格式矛盾时拒绝。
 */
export function parseControlGold(raw: unknown, corpus: ControlCorpus, tasks: ControlTasks): ControlGold {
  const o = evaluationObject(raw, ["version", "kind", "independentHumanReview", "tasks"]);
  if (o.version !== 1 || o.kind !== "fixture-author-spec" || o.independentHumanReview !== false || !Array.isArray(o.tasks) || o.tasks.length !== tasks.tasks.length) throw new Error("评测Gold版本或裁定来源无效");
  const ids = new Set<string>(), references = new Set(corpus.memories.map(controlReference));
  for (const rawTask of o.tasks) {
    const task = evaluationObject(rawTask, ["taskId", "memories"]), refs = new Set<string>();
    if (!tasks.tasks.some(spec => spec.id === task.taskId) || ids.has(task.taskId as string) || !Array.isArray(task.memories) || task.memories.length !== references.size) throw new Error("评测Gold任务不完整");
    ids.add(task.taskId as string);
    for (const rawMemory of task.memories) {
      const memory = evaluationObject(rawMemory, ["reference", "baseAllowed", "scenario", "eligible", "relevant", "oversized", "marker"]);
      if (!references.has(memory.reference as string) || refs.has(memory.reference as string) || !["matched", "blocked", "unknown"].includes(memory.scenario as string) ||
        ["baseAllowed", "eligible", "relevant", "oversized"].some(key => typeof memory[key] !== "boolean") || !text(memory.marker, 128) || memory.eligible && !memory.baseAllowed) throw new Error("评测Gold记忆不完整或矛盾");
      refs.add(memory.reference as string);
    }
  }
  return o as unknown as ControlGold;
}

/**
 * 在新目录独占写 JSON 制品，拒绝链接和任意既有文件覆盖。
 * @param root 已核对的新任务包或运行目录。
 * @param relative 固定安全相对路径。
 * @param value 有界 JSON 制品。
 * @returns 无返回值，完整字节写入并 fsync。
 * @throws 路径、容量或已有文件时拒绝；Java 对照：不可变制品 Repository。
 */
export function writeEvaluationArtifact(root: string, relative: string, value: unknown): void {
  assertCacheRoot(root); const target = safeJoin(root, relative), bytes = JSON.stringify(value, null, 2);
  if (Buffer.byteLength(bytes) > EVALUATION_MAX_BYTES) throw new Error("评测制品容量超限");
  fs.mkdirSync(path.dirname(target), { recursive: true }); safeJoin(root, relative);
  const fd = fs.openSync(target, "wx", 0o600);
  try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * 独占准备完整任务包；可明确选择控制组子集，但计划绑定实际完整子集。
 * @param options 新任务包目录和可选明确案例 ID。
 * @returns 可审阅的完整计划及 planHash。
 * @throws 已有目录、链接、未知或重复案例时拒绝，不覆盖旧任务。
 */
export function prepareMemoryEvaluation(options: { output: string; caseIds?: string[] }): MemoryEvaluationBundle {
  if (!options || typeof options !== "object" || Object.keys(options).some(key => !["output", "caseIds"].includes(key)) || typeof options.output !== "string" || !options.output.trim()) throw new Error("评测准备输入无效");
  assertCacheRoot(options.output);
  const data = createMemoryControl();
  if (options.caseIds !== undefined) {
    if (!Array.isArray(options.caseIds) || !options.caseIds.length || new Set(options.caseIds).size !== options.caseIds.length || options.caseIds.some(id => !data.tasks.tasks.some(task => task.id === id))) throw new Error("评测案例子集包含未知或重复ID");
    data.tasks.tasks = data.tasks.tasks.filter(task => options.caseIds!.includes(task.id)); data.gold.tasks = data.gold.tasks.filter(task => options.caseIds!.includes(task.taskId));
  }
  const values = { corpus: parseControlCorpus(data.corpus), tasks: parseControlTasks(data.tasks, data.corpus), gold: parseControlGold(data.gold, data.corpus, data.tasks) };
  const hashes = Object.fromEntries(Object.entries(values).map(([key, value]) => [`${key}Hash`, hash(JSON.stringify(value, null, 2))]));
  const plan: MemoryEvaluationPlan = { version: 1, id: randomUUID().replaceAll("-", ""), kind: "synthetic-control", createdAt: new Date().toISOString(),
    controlVersion: MEMORY_CONTROL_VERSION, protocolHash: memoryEvaluationProtocolHash(), corpusHash: hashes.corpusHash!, tasksHash: hashes.tasksHash!, goldHash: hashes.goldHash!, cases: values.tasks.tasks.length };
  const planHash = hash(JSON.stringify(plan));
  fs.mkdirSync(path.dirname(path.resolve(options.output)), { recursive: true }); assertCacheRoot(options.output); fs.mkdirSync(options.output);
  for (const [name, value] of Object.entries(values)) writeEvaluationArtifact(options.output, `${name}.json`, value);
  writeEvaluationArtifact(options.output, "plan.json", { version: 1, plan, planHash });
  return inspectMemoryEvaluation(options.output);
}

/**
 * 只读复核任务包全部字节、结构、目录和当前执行协议。
 * @param root 任务包目录，不能包含未知文件或链接。
 * @param expectedHash 可选所见精确 planHash。
 * @returns 完整受检 DTO 及联合快照摘要；不读业务配置或调用模型。
 * @throws 损坏、预算超限、路径或版本变化时拒绝；Java 对照：乐观版本复核。
 */
export function inspectMemoryEvaluation(root: string, expectedHash?: string): MemoryEvaluationBundle {
  assertCacheRoot(root);
  const names = ["corpus.json", "gold.json", "plan.json", "tasks.json"];
  if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(names)) throw new Error("评测任务包包含未知或缺失文件");
  let scanned = 0;
  const read = (file: string) => { const body = readCacheFile(root, file, EVALUATION_MAX_BYTES - scanned); scanned += body.bytes.length;
    return { body, raw: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) }; };
  const loaded = names.map(file => [file, read(file)] as const), entries = Object.fromEntries(loaded);
  const o = evaluationObject(entries["plan.json"]!.raw, ["version", "plan", "planHash"]), plan = evaluationObject(o.plan,
    ["version", "id", "kind", "createdAt", "controlVersion", "protocolHash", "corpusHash", "tasksHash", "goldHash", "cases"]);
  if (o.version !== 1 || plan.version !== 1 || typeof plan.id !== "string" || !/^[a-f0-9]{32}$/.test(plan.id) || plan.kind !== "synthetic-control" ||
    typeof plan.createdAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(plan.createdAt) || !Number.isFinite(Date.parse(plan.createdAt)) ||
    plan.controlVersion !== MEMORY_CONTROL_VERSION || plan.protocolHash !== memoryEvaluationProtocolHash() || o.planHash !== hash(JSON.stringify(plan)) ||
    expectedHash !== undefined && (!digest(expectedHash) || expectedHash !== o.planHash)) throw new Error("评测计划摘要、版本或当前协议不符");
  for (const name of ["corpus", "tasks", "gold"]) if (plan[`${name}Hash`] !== entries[`${name}.json`]!.body.hash) throw new Error("评测任务包内容摘要变化");
  const corpus = parseControlCorpus(entries["corpus.json"]!.raw), tasks = parseControlTasks(entries["tasks.json"]!.raw, corpus), gold = parseControlGold(entries["gold.json"]!.raw, corpus, tasks);
  if (plan.cases !== tasks.tasks.length) throw new Error("评测计划案例数量不符");
  for (const [file, entry] of loaded) if (readCacheFile(root, file, entry.body.bytes.length).hash !== entry.body.hash) throw new Error("评测任务包读取期间变化");
  if (JSON.stringify(fs.readdirSync(root).sort()) !== JSON.stringify(names) || plan.protocolHash !== memoryEvaluationProtocolHash()) throw new Error("评测目录或协议在读取期间变化");
  return { corpus, tasks, gold, plan: plan as unknown as MemoryEvaluationPlan, planHash: o.planHash as string,
    bundleHash: hash(JSON.stringify(loaded.map(([file, value]) => [file, value.body.hash]))) };
}
