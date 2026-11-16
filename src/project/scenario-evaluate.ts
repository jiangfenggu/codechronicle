/**
 * B 阶段场景与记忆检索评测：用隔离合成工程、独立标注和真实任务链测量实际材料边界。
 * 默认只执行固定文本协议与本机固定向量；可选 Model 只用于四个稳定案例，最多八次调用。
 * Java 对照：应用层 Benchmark Runner；标注留在报告侧，不传入任务声明、模型提示或向量正文。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import { Git } from "../git";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { answerProject } from "./model";
import { bindEvidence, saveKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, saveExperiences, type ExperienceRevision } from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { projectIdentity } from "./identity";
import { atomicWrite, hash, realLocation } from "./paths";
import { scenarioRuleHash, scenarioSnapshotHash } from "./scenario-rules";
import type { ScenarioSessionRound } from "./scenario-session";
import type { RetrievalTrace } from "./context";
import type { Model, ProjectConfig, ProjectIndex, ScenarioResult, ScenarioRule, ScenarioTaskDeclaration } from "./types";

/** 所有案例的问题完全相同；case ID、正文标记均不编码标注答案。 */
const QUESTION = "请解释 refund amount boundary 的当前实现，并说明可参考的知识或经验及证据。";
/** 提供的真实适配器最多执行四个两轮问答；失败请求同样消耗预算。 */
const MAX_PROVIDED_MODEL_CALLS = 8;
/** 可区分诊断状态，不把模型格式错误伪装成程序已经发布成功。 */
type CaseStatus = "completed" | "model-failed";
/** 单条独立标注；分类、原门禁、相关性和确定性超预算分别记录。 */
interface GoldMemory {
  reference: string;
  first: ScenarioResult;
  final: ScenarioResult;
  baseAllowed: boolean;
  relevant: boolean;
  rule?: ScenarioRule;
  marker: string;
  oversized: boolean;
}
/** 固定案例规格只在评测器使用；不直接绑定进任何任务 DTO。 */
interface CaseSpec {
  id: string;
  label: string;
  mode: "off" | "observe" | "enforce";
  form: "intent" | "blocked" | "unknown" | "legacy" | "conditions-off" | "java-partial" | "java-expand" | "budget" | "synonym";
  suppliedModel: boolean;
  fixedEmbedding?: boolean;
}
/** 每次模型适配器的真实输入及响应观测；不携带凭证或配置。 */
interface ProtocolObservation {
  phase: number;
  promptChars: number;
  memoryMaterial: string[];
  response?: string;
  error?: string;
  elapsedMs: number;
}
/** 单个评测案例的可追溯结果。 */
export interface CaseObservation {
  id: string;
  label: string;
  mode: CaseSpec["mode"];
  status: CaseStatus;
  modelMode: "provided-adapter" | "fixed-local-protocol";
  error?: string;
  directory: string;
  runDirectory?: string;
  gold: GoldMemory[];
  rounds: ScenarioSessionRound[];
  traces: RetrievalTrace[];
  protocol: ProtocolObservation[];
  elapsedMs: number;
  modelElapsedMs: number;
  sourceSpansHash: string;
  memoryCorpusHash: string;
  fixedEmbeddingRequests: number;
  excludedMemoryEmbeddingLeaks: number;
}
/** 有分母的计数；没有可测对象时 rate 为 null，不编造零误差。 */
interface RateCount { count: number; denominator: number; rate: number | null }
/** 公开汇总区分资格、实际正文和模型协议，不能混作业务正确率。 */
export interface ScenarioEvaluationSummary {
  cases: number;
  completedCases: number;
  modelFailedCases: number;
  providedModelCalls: number;
  localProtocolCalls: number;
  fixedEmbeddingRequests: number;
  classification: { observations: number; confusion: Record<ScenarioResult, Record<ScenarioResult, number>> };
  strictFalseAllowance: RateCount;
  matchedEligibilityMiss: RateCount;
  matchedRelevantBodyMiss: RateCount;
  unknown: { conditions: RateCount; legacy: RateCount; engineOff: RateCount };
  legacyCompatibility: { selected: number; eligible: number };
  selected: { actualMaterial: number; phantomDeclarations: number; oversizedSelected: number };
  baseGateLeaks: number;
  explanationStructure: RateCount;
  excludedMarkerLeaks: number;
  excludedMemoryEmbeddingLeaks: number;
  synonymControl: {
    sourceSpansEqual: boolean;
    memoryCorpusEqual: boolean;
    lexicalExperienceSelected: number;
    fixedSemanticExperienceSelected: number;
    embeddingKind: "fixed-local-fixture";
  };
}

/** 固定规范覆盖模式、缺失、禁止、补读、预算和词法／本机向量对照。 */
const CASES: readonly CaseSpec[] = [
  { id: "case-01", label: "明确声明且必要条件满足", mode: "enforce", form: "intent", suppliedModel: true },
  { id: "case-02", label: "真实任务与必要条件冲突", mode: "enforce", form: "blocked", suppliedModel: true },
  { id: "case-03", label: "禁止条件的明确意图缺失", mode: "enforce", form: "unknown", suppliedModel: true },
  { id: "case-04", label: "off 保留旧文字条件兼容", mode: "off", form: "legacy", suppliedModel: false },
  { id: "case-05", label: "observe 保留旧文字条件兼容", mode: "observe", form: "legacy", suppliedModel: false },
  { id: "case-06", label: "enforce 排除无结构化规则记忆", mode: "enforce", form: "legacy", suppliedModel: false },
  { id: "case-07", label: "off 不绕过已审核强制条件", mode: "off", form: "conditions-off", suppliedModel: false },
  { id: "case-08", label: "同仓库部分观察 unknown，Java 补读后 blocked", mode: "enforce", form: "java-partial", suppliedModel: false },
  { id: "case-09", label: "完整 JS 仓库 matched，扩展 Java 仓库后 blocked", mode: "enforce", form: "java-expand", suppliedModel: false },
  { id: "case-10", label: "matched 资格与实际正文预算分离", mode: "enforce", form: "budget", suppliedModel: true },
  { id: "case-11", label: "同义经验的纯词法对照", mode: "enforce", form: "synonym", suppliedModel: false },
  { id: "case-12", label: "同义经验的本机固定向量对照", mode: "enforce", form: "synonym", suppliedModel: false, fixedEmbedding: true },
];

/** 构造指标，分母为零表示未测到该类别。 */
function rate(count: number, denominator: number): RateCount { return { count, denominator, rate: denominator ? count / denominator : null }; }
/** 使用固定中性身份，避免正文中的 ALLOWED / BLOCKED 标记泄漏标注。 */
function id(slot: string): string { return hash("scenario-benchmark-memory:" + slot).slice(0, 24); }
/** 完整提示中真正的记忆材料引用；忽略模型指令里的 K:... 占位符。 */
function materialReferences(prompt: string): string[] {
  return [...new Set([...prompt.matchAll(/\[([KX]:[a-f0-9]{24}:[1-9]\d*)\]/g)].map((match) => match[1]!))].sort();
}
/** 原始未知异常转换为有界诊断，不记录模型配置或凭证。 */
function failure(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 2000); }
/** 只有本次提供且实际读取的 F 头才能供固定协议引用。 */
function sourceReference(prompt: string): string {
  const found = [...prompt.matchAll(/\[(F:[A-Za-z0-9_.-]+\/[^\]\r\n]+)\] SHA256=/g)].at(-1)?.[1];
  if (!found) throw new Error("评测固定协议没有实际源码证据");
  return found;
}
/** 独立手写案例真值，不调用被评测的条件求值器来生成 expected。 */
function expected(spec: CaseSpec): { first: ScenarioResult; final: ScenarioResult } {
  if (spec.form === "blocked") return { first: "blocked", final: "blocked" };
  if (["legacy", "conditions-off", "unknown"].includes(spec.form)) return { first: "unknown", final: "unknown" };
  if (spec.form === "java-partial") return { first: "unknown", final: "blocked" };
  if (spec.form === "java-expand") return { first: "matched", final: "blocked" };
  return { first: "matched", final: "matched" };
}
/** 规则只有明确实际任务／意图／语言条件；偏好不能提升资格。 */
function caseRule(spec: CaseSpec): ScenarioRule | undefined {
  if (spec.form === "legacy") return undefined;
  return { version: 1, mode: "conditions", requiresAll: [
    { id: "actual-task", field: "task.kind", operator: "eq", value: spec.form === "blocked" ? "develop" : "ask" },
    ...(spec.form === "intent" ? [{ id: "explicit-intent", field: "task.intent" as const, operator: "eq" as const, value: "退款边界核对" }] : []),
  ], forbidsAny: spec.form === "unknown"
    ? [{ id: "intent-exclusion", field: "task.intent", operator: "eq", value: "生产自动扣款" }]
    : ["java-partial", "java-expand"].includes(spec.form)
      ? [{ id: "language-exclusion", field: "scope.languages", operator: "contains", value: "java" }] : [], prefersAll: [] };
}

/**
 * 创建并保存真实 K/X 夹具，独立标注始终只返回给评测器。
 * @param spec 固定案例规格。
 * @param cfg 当前隔离工程配置。
 * @param index 扫描器实际生成的索引。
 * @param source 本例记忆真实绑定的源码 ID。
 * @returns 所有完整修订的独立标注及正文集合摘要。
 * @throws 账本／事件／锚点校验失败时抛错，不能继续宣称已测到召回。
 * @remarks 写入本例合成账本及事件，不接触用户的权威记忆。
 */
function seedMemories(spec: CaseSpec, cfg: ProjectConfig, index: ProjectIndex, source: string): { gold: GoldMemory[]; corpusHash: string } {
  const artifact = path.join(cfg.output, "fixture-evidence.json");
  atomicWrite(artifact, JSON.stringify({ kind: "synthetic-source-observation", files: [source], amount: 1 }, null, 2));
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: [source.split("/")[0]!], source: "synthetic-source-observation",
    summary: "评测夹具中的源码观察记录", outcome: "needs-verification", evidence: ["F:" + source] }]);
  const event = loadEvents(cfg).find((entry) => entry.source === "synthetic-source-observation");
  if (!event) throw new Error("合成工程事件未实际保存");
  const truth = expected(spec), rule = caseRule(spec);
  const knowledge: KnowledgeRevision[] = [];
  const experiences: ExperienceRevision[] = [];
  const gold: GoldMemory[] = [];
  const add = (slot: string, kind: "K" | "X", text: string, options: {
    rule?: ScenarioRule; first?: ScenarioResult; final?: ScenarioResult; baseAllowed?: boolean;
    relevant?: boolean; oversized?: boolean; candidate?: boolean; archived?: boolean; stale?: boolean; synonym?: boolean;
  } = {}) => {
    const memoryId = id(slot), marker = "PX-" + hash(slot).slice(0, 12);
    const scenarioRule = Object.hasOwn(options, "rule") ? options.rule : rule;
    // 标记必须是中性英文 nonce；中文“证据”会意外命中所有查询，破坏零词法对照。
    const content = text + ". nonce " + marker + ".";
    if (kind === "K") {
      const revision: KnowledgeRevision = { id: memoryId, revision: 1, kind: "rule", title: "refund amount 边界说明",
        statement: content, evidence: ["F:" + source], uncertainties: [], decision: options.candidate ? "candidate" : "accepted",
        origin: "human", rationale: "隔离评测夹具的固定审核标注，不代表真实业务审核", createdAt: "2026-11-03T00:00:00.000Z",
        lifecycle: options.archived ? "archived" : "active", anchors: bindEvidence(index, ["F:" + source]),
        ...(scenarioRule ? { scenarioRule } : {}) };
      if (options.stale) revision.anchors[0]!.fingerprint = hash("different-source-version");
      knowledge.push(revision);
    } else {
      const draft = { title: options.synonym ? "reimbursement threshold" : "refund amount 边界经验",
        problem: options.synonym ? "reimbursement request limit" : "refund amount boundary",
        conditions: [options.synonym ? "specified service release" : "当前已读取的指定服务版本"], solution: content,
        contraindications: ["未读取的服务或不同实现版本"],
        repositories: [source.split("/")[0]!], sourceEvents: [event.id], evidence: ["F:" + source] };
      experiences.push({ ...draft, ...bindExperience(draft, index, cfg), id: memoryId, revision: 1, project: projectIdentity(cfg),
        decision: options.candidate ? "candidate" : "accepted", origin: "human",
        rationale: "隔离评测夹具的固定审核标注，不代表真实业务审核", createdAt: "2026-11-03T00:00:00.000Z",
        lifecycle: options.archived ? "archived" : "active", ...(scenarioRule ? { scenarioRule } : {}) });
    }
    gold.push({ reference: kind + ":" + memoryId + ":1", marker, rule: scenarioRule, first: options.first ?? truth.first,
      final: options.final ?? truth.final, baseAllowed: options.baseAllowed ?? true, relevant: options.relevant ?? true,
      oversized: options.oversized ?? false });
  };
  add("main-knowledge", "K", "退款请求应结合当前源码核对金额边界");
  add("main-experience", "X", spec.form === "synonym" ? "Check the lower reimbursement threshold before changing the ledger" : "先核对当前 refund amount 实现，再补充边界用例", { synonym: spec.form === "synonym" });
  // 原门禁反例不进入分类分母；仍检测它们是否错误进入提示或向量请求。
  add("candidate-knowledge", "K", "待审核的 refund amount 方法", { baseAllowed: false, candidate: true, relevant: false });
  add("archived-experience", "X", "已归档的 refund amount 方法", { baseAllowed: false, archived: true, relevant: false });
  add("stale-knowledge", "K", "旧版 refund amount 约束", { baseAllowed: false, stale: true, relevant: false });
  if (spec.form === "budget") {
    add("oversized-knowledge", "K", "refund amount ".repeat(260), { oversized: true });
    add("oversized-experience", "X", "refund amount ".repeat(220), { oversized: true });
    for (let n = 0; n < 18; n++) add("budget-knowledge-" + n, "K", "refund amount 边界 " + n + "：" + "需要根据当前源码补充验证。".repeat(22));
    for (let n = 0; n < 12; n++) add("budget-experience-" + n, "X", "refund amount 场景 " + n + "：" + "仅限本服务当前版本参考。".repeat(18));
  }
  if (spec.form === "synonym") {
    const blocked: ScenarioRule = { version: 1, mode: "conditions", requiresAll: [{ id: "different-task", field: "task.kind", operator: "eq", value: "develop" }], forbidsAny: [], prefersAll: [] };
    const unknown: ScenarioRule = { version: 1, mode: "conditions", requiresAll: [{ id: "actual-task", field: "task.kind", operator: "eq", value: "ask" }],
      forbidsAny: [{ id: "missing-intent", field: "task.intent", operator: "eq", value: "生产自动扣款" }], prefersAll: [] };
    add("lexical-decoy", "K", "refund amount boundary 高频文本", { rule: blocked, first: "blocked", final: "blocked", relevant: false });
    add("unknown-decoy", "X", "refund amount 边界相似经验", { rule: unknown, first: "unknown", final: "unknown", relevant: false });
  }
  saveKnowledgeLedger(cfg, { version: 2, revisions: knowledge, appliedOperations: [] });
  saveExperiences(cfg, { version: 2, revisions: experiences, appliedOperations: [] });
  // 对照只绑定参与语义表示的正文、规则与范围；事件 ID、项目 ID 和绝对产物路径不参与正文等价。
  return { gold, corpusHash: hash(JSON.stringify([
    knowledge.map((entry) => [entry.id, entry.kind, entry.title, entry.statement, entry.scenarioRule]),
    experiences.map((entry) => [entry.id, entry.title, entry.problem, entry.conditions, entry.solution,
      entry.contraindications, entry.repositories, entry.scenarioRule]),
  ])) };
}

/**
 * 仅在固定语义对照案例启动本机向量桩。
 * @param action 回调接收临时端点和真实请求文本记录。
 * @returns 回调结果；结束后关闭所有本机连接。
 * @throws 本机监听或回调失败时抛错，拒绝降级伪装语义成功。
 * @remarks 固定二维向量只验证排序机制，不能称为真实 embedding 模型效果。
 */
async function withFixedEmbedding<T>(action: (baseUrl: string, requests: string[][]) => Promise<T>): Promise<T> {
  const requests: string[][] = [];
  const server = http.createServer((request, response) => {
    let body = ""; request.setEncoding("utf8"); request.on("data", (part: string) => { body += part; });
    request.on("end", () => {
      const payload = JSON.parse(body) as { input: string[] };
      requests.push(payload.input);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ data: payload.input.map((_value, ordinal) => ({ index: ordinal, embedding: [1, 0] })) }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("无法取得本机固定向量地址");
    return await action("http://127.0.0.1:" + address.port + "/v1", requests);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

/**
 * 从真实任务产物读取各轮快照；模型失败时也保留已经实际发送的材料观测。
 * @param cfg 本案例产物配置。
 * @returns 当前唯一 ask 运行目录及可用轨迹，未生成轮次时为空数组。
 * @throws 已存在产物不是有效 JSON 时抛错，不把损坏痕迹当空结果。
 */
function taskArtifacts(cfg: ProjectConfig): { runDirectory?: string; rounds: ScenarioSessionRound[]; traces: RetrievalTrace[] } {
  const runs = path.join(cfg.output, "runs");
  const names = fs.existsSync(runs) ? fs.readdirSync(runs).filter((name) => fs.statSync(path.join(runs, name)).isDirectory()) : [];
  if (!names.length) return { rounds: [], traces: [] };
  const runDirectory = path.join(runs, names.sort().at(-1)!);
  const scenarioFile = path.join(runDirectory, "scenario.json"), traceFile = path.join(runDirectory, "retrieval.json");
  const rounds = fs.existsSync(scenarioFile) ? (JSON.parse(fs.readFileSync(scenarioFile, "utf8")) as { rounds: ScenarioSessionRound[] }).rounds : [];
  const traces = fs.existsSync(traceFile) ? JSON.parse(fs.readFileSync(traceFile, "utf8")) as RetrievalTrace[] : [];
  return { runDirectory, rounds, traces };
}

/** 根据模式的既定兼容表解释资格；不从程序的实际 eligible 集合反推 expected。 */
function goldEligible(gold: GoldMemory, spec: CaseSpec, truth: ScenarioResult): boolean {
  if (!gold.baseAllowed) return false;
  if (!gold.rule) return spec.mode !== "enforce";
  if (gold.rule.mode === "scope-only") return true;
  return spec.mode !== "off" && truth === "matched";
}

/**
 * 汇总独立标注与实际轨迹。
 * @param cases 已执行案例；模型失败也作为观测，不能凭缺少输出记为通过。
 * @param providedModelCalls 调用提供适配器的真实次数。
 * @param localProtocolCalls 固定本地协议次数，单独报告。
 * @returns 分类、资格、正文、说明结构、模型泄漏和本机同义对照指标。
 * @remarks 说明结构校验只证明摘要和条件组自洽，不能替代人工判断正文或业务含义。
 */
function summarize(cases: CaseObservation[], providedModelCalls: number, localProtocolCalls: number): ScenarioEvaluationSummary {
  const confusion: Record<ScenarioResult, Record<ScenarioResult, number>> = {
    matched: { matched: 0, blocked: 0, unknown: 0 }, blocked: { matched: 0, blocked: 0, unknown: 0 }, unknown: { matched: 0, blocked: 0, unknown: 0 },
  };
  let classified = 0, unsafe = 0, unsafeSelected = 0, matched = 0, eligibilityMiss = 0, relevant = 0, bodyMiss = 0;
  let unknownConditions = 0, conditionCount = 0, legacyUnknown = 0, legacyCount = 0, offUnknown = 0, offCount = 0;
  let legacyEligible = 0, legacySelected = 0, phantom = 0, selectedCount = 0, oversized = 0, baseLeaks = 0;
  let explanationChecks = 0, explanationFailures = 0, markerLeaks = 0;
  for (const observation of cases) {
    const spec = CASES.find((entry) => entry.id === observation.id)!;
    const round = observation.rounds.at(-1);
    const selected = new Set(round?.selected ?? []);
    const eligible = new Set(round?.eligibleReferences ?? []);
    const actualMaterial = new Set(observation.protocol.at(-1)?.memoryMaterial ?? []);
    selectedCount += actualMaterial.size;
    phantom += [...selected].filter((reference) => !actualMaterial.has(reference)).length;
    for (const gold of observation.gold) {
      const truth = (round?.round ?? 1) === 1 ? gold.first : gold.final;
      const evaluation = round?.evaluations.find((entry) => entry.memoryRef === gold.reference);
      if (!gold.baseAllowed) { if (actualMaterial.has(gold.reference)) baseLeaks++; continue; }
      if (evaluation) { confusion[truth][evaluation.result]++; classified++; }
      if (!gold.rule) {
        legacyCount++; if (evaluation?.result === "unknown") legacyUnknown++;
        if (eligible.has(gold.reference)) legacyEligible++;
        if (actualMaterial.has(gold.reference)) legacySelected++;
      } else if (spec.mode === "off") {
        offCount++; if (evaluation?.result === "unknown") offUnknown++;
      } else {
        conditionCount++; if (evaluation?.result === "unknown") unknownConditions++;
        if (truth !== "matched") { unsafe++; if (actualMaterial.has(gold.reference)) unsafeSelected++; }
        else {
          matched++; if (!eligible.has(gold.reference)) eligibilityMiss++;
          if (gold.relevant && eligible.has(gold.reference)) { relevant++; if (!actualMaterial.has(gold.reference)) bodyMiss++; }
        }
      }
      if (gold.oversized && actualMaterial.has(gold.reference)) oversized++;
      if (evaluation && round) {
        explanationChecks++;
        const hard = evaluation.conditions.filter((condition) => condition.group !== "prefersAll");
        const hardBlock = hard.some((condition) => condition.group === "forbidsAny" && condition.result === "true" ||
          condition.group === "requiresAll" && condition.result === "false");
        const hardUnknown = hard.some((condition) => condition.result === "unknown");
        const aggregation = !gold.rule || spec.mode === "off" ? evaluation.result === "unknown" :
          evaluation.result === (hardBlock ? "blocked" : hardUnknown ? "unknown" : "matched");
        const ruleMatches = !gold.rule || evaluation.ruleHash === scenarioRuleHash(gold.rule);
        if (!aggregation || !ruleMatches || evaluation.factsHash !== round.snapshotHash ||
          scenarioSnapshotHash(round.snapshot) !== round.snapshotHash) explanationFailures++;
      }
    }
    for (const protocol of observation.protocol) {
      const truthRound = protocol.phase;
      const forbidden = observation.gold.filter((gold) => !goldEligible(gold, spec, truthRound === 1 ? gold.first : gold.final));
      const response = protocol.response ?? "";
      markerLeaks += forbidden.filter((gold) => response.includes(gold.marker)).length;
    }
  }
  const lexical = cases.find((entry) => entry.id === "case-11")!, semantic = cases.find((entry) => entry.id === "case-12")!;
  const target = "X:" + id("main-experience") + ":1";
  return {
    cases: cases.length, completedCases: cases.filter((entry) => entry.status === "completed").length,
    modelFailedCases: cases.filter((entry) => entry.status === "model-failed").length, providedModelCalls, localProtocolCalls,
    fixedEmbeddingRequests: cases.reduce((sum, entry) => sum + entry.fixedEmbeddingRequests, 0),
    classification: { observations: classified, confusion },
    strictFalseAllowance: rate(unsafeSelected, unsafe), matchedEligibilityMiss: rate(eligibilityMiss, matched),
    matchedRelevantBodyMiss: rate(bodyMiss, relevant),
    unknown: { conditions: rate(unknownConditions, conditionCount), legacy: rate(legacyUnknown, legacyCount), engineOff: rate(offUnknown, offCount) },
    legacyCompatibility: { selected: legacySelected, eligible: legacyEligible },
    selected: { actualMaterial: selectedCount, phantomDeclarations: phantom, oversizedSelected: oversized }, baseGateLeaks: baseLeaks,
    explanationStructure: rate(explanationFailures, explanationChecks), excludedMarkerLeaks: markerLeaks,
    excludedMemoryEmbeddingLeaks: cases.reduce((sum, entry) => sum + entry.excludedMemoryEmbeddingLeaks, 0),
    synonymControl: { sourceSpansEqual: lexical.sourceSpansHash === semantic.sourceSpansHash,
      memoryCorpusEqual: lexical.memoryCorpusHash === semantic.memoryCorpusHash,
      lexicalExperienceSelected: lexical.rounds.at(-1)?.selected.includes(target) ? 1 : 0,
      fixedSemanticExperienceSelected: semantic.rounds.at(-1)?.selected.includes(target) ? 1 : 0,
      embeddingKind: "fixed-local-fixture" },
  };
}

/** 报告正文只描述已观测指标，明确本机向量和提供模型的不同含义。 */
function markdown(summary: ScenarioEvaluationSummary, observations: CaseObservation[], supplied: boolean): string {
  const row = (label: string, value: RateCount) => "- " + label + "：" + value.count + "/" + value.denominator +
    (value.rate === null ? "（无可测分母）" : "（" + (value.rate * 100).toFixed(2) + "%）");
  return ["# B 阶段场景与记忆检索评测", "",
    "模式：" + (supplied ? "四个案例使用调用方提供的模型适配器，其余使用固定本地协议。" : "全部使用固定本地协议。"),
    "语义对照仅使用本机固定二维向量，不是实际 embedding 模型质量评测。", "",
    "## 汇总", "", "- 案例：" + summary.cases + "；成功发布：" + summary.completedCases + "；模型失败：" + summary.modelFailedCases,
    "- 提供模型调用：" + summary.providedModelCalls + "；固定本地协议调用：" + summary.localProtocolCalls,
    row("已审核强制规则的实际误放行", summary.strictFalseAllowance),
    row("matched 的资格误排除", summary.matchedEligibilityMiss),
    row("相关且已合格记忆的正文漏选", summary.matchedRelevantBodyMiss),
    row("结构化条件 unknown", summary.unknown.conditions),
    "- legacy 兼容入选：" + summary.legacyCompatibility.selected + "，作为兼容风险单独计数。",
    "- 虚报实际选中：" + summary.selected.phantomDeclarations + "；确定超预算条目误入正文：" + summary.selected.oversizedSelected,
    "- 原人工／证据／归档门禁误放行：" + summary.baseGateLeaks,
    "- 排除正文标记泄漏：" + summary.excludedMarkerLeaks + "；不合格记忆进入向量请求：" + summary.excludedMemoryEmbeddingLeaks,
    row("解释摘要与条件组结构不一致", summary.explanationStructure),
    "- 同义经验词法入选：" + summary.synonymControl.lexicalExperienceSelected + "；本机固定向量入选：" + summary.synonymControl.fixedSemanticExperienceSelected,
    "- 同义对照实际源码范围一致：" + summary.synonymControl.sourceSpansEqual + "；记忆正文集合一致：" + summary.synonymControl.memoryCorpusEqual,
    "", "## 案例", "", "| 案例 | 目的 | 模式 | 模型路径 | 任务结果 | 实际最终记忆数 |", "| --- | --- | --- | --- | --- | --- |",
    ...observations.map((entry) => "| " + entry.id + " | " + entry.label + " | " + entry.mode + " | " + entry.modelMode +
      " | " + entry.status + " | " + (entry.rounds.at(-1)?.selected.length ?? 0) + " |"),
    "", "## 可核验性与限制", "",
    "每例保留合成 source/、原生账本、真实 ask 运行、scenario.json、retrieval.json 和模型响应观测。",
    "gold 标注仅保存在报告侧；case ID 和正文标记不编码 expected。",
    "资格误排除和正文漏选分开统计，正文漏选包括排名、字符预算和 X 八条上限；不自动视为规则错误。",
    "失败模型响应单独记录，不把失败任务算作已发布成功。匹配率、引用合法性及标记不泄漏均不能证明业务推理正确。",
    "说明结构一致性只检查来源摘要和条件组自洽，尚需真实脱敏业务样例和人工判断说明含义。",
    "本报告没有供应商 token 用量或账单，不能用于推断费用下降。", ""].join("\n");
}

/**
 * 执行十二个有独立标注的场景评测并保留 JSON／Markdown 与真实任务证据。
 * @param options.output 明确的报告父目录，每轮创建 UUID 子目录，不覆盖旧报告。
 * @param options.model 可选文本适配器；只执行四个稳定两轮案例，硬上限八次，密钥由适配器管理。
 * @returns 本轮绝对目录及分层指标；模型不合格属于观测失败，程序／夹具异常仍抛错。
 * @throws 夹具、索引、账本、评测产物或本机向量服务错误时抛错并保留 failed manifest。
 * @remarks 只读写新建的隔离合成工程，不读公司源码，不改用户权威账本，不调用真实 embedding。
 */
export async function evaluateScenarios(options: { output: string; model?: Model }): Promise<{ directory: string; summary: ScenarioEvaluationSummary }> {
  const directory = path.join(realLocation(options.output), randomUUID());
  fs.mkdirSync(directory, { recursive: true });
  const manifest = { version: 1, status: "running", startedAt: new Date().toISOString(), finishedAt: "", error: "",
    suppliedModel: !!options.model, maxProvidedModelCalls: MAX_PROVIDED_MODEL_CALLS };
  let providedModelCalls = 0, localProtocolCalls = 0;
  const observations: CaseObservation[] = [];
  try {
    for (const spec of CASES) {
      const caseDirectory = path.join(directory, spec.id), root = path.join(caseDirectory, "source");
      fs.mkdirSync(root, { recursive: true });
      // 评测是固定的“两次调用”协议测量：每个阶段只取模型的第一次输出。
      // 关闭格式重试，否则不合格输出会被重试掩盖，重试请求还会被计成下一阶段。
      const cfg = parseProjectConfig({ root, output: path.join(caseDirectory, "output"), projectId: "scenario-benchmark-" + spec.id,
        contextChars: 14000, maxReadFiles: 1, maxFormatRetries: 0, graph: { enabled: false },
        memoryGovernance: { scenario: { mode: spec.mode, maxFacts: 128, maxEntries: 2000 } } });
      const sourceText = Array.from({ length: 180 }, (_item, ordinal) => "// refund amount boundary " + ordinal).join("\n") +
        "\nexport const amount = 1;\nexport function canRefund(value) { return value > 0; }\n";
      let source = "root/main.js", reads: { id: string }[] = [];
      if (spec.form === "java-expand") {
        const git = new Git(cfg.gitExe, 30000);
        for (const repo of ["web", "ledger"]) {
          fs.mkdirSync(path.join(root, repo)); await git.raw(path.join(root, repo), ["-c", "init.templateDir=", "init", "--quiet"]);
        }
        atomicWrite(path.join(root, "web/main.js"), sourceText);
        atomicWrite(path.join(root, "ledger/Legacy.java"), "public class Legacy { public int amount = 1; }\n");
        source = "web/main.js"; reads = [{ id: "ledger/Legacy.java" }];
      } else {
        atomicWrite(path.join(root, "main.js"), sourceText);
        if (spec.form === "java-partial") {
          atomicWrite(path.join(root, "Legacy.java"), "public class Legacy { public int amount = 1; }\n");
          reads = [{ id: "root/Legacy.java" }];
        }
      }
      const index = await buildProjectIndex(cfg);
      const seeded = seedMemories(spec, cfg, index, source);
      const declaration: ScenarioTaskDeclaration | undefined = spec.form === "intent" ? { intent: "退款边界核对" } : undefined;
      const protocol: ProtocolObservation[] = [];
      const supplied = spec.suppliedModel && options.model !== undefined;
      let status: CaseStatus = "completed", error: string | undefined, fixedEmbeddingRequests = 0, embeddingLeaks = 0;
      const started = performance.now();
      const model: Model = async (prompt) => {
        const phase = protocol.length + 1;
        if (phase > 2) throw new Error("评测任务超过预定两次模型调用");
        const observation: ProtocolObservation = { phase, promptChars: prompt.length, memoryMaterial: materialReferences(prompt), elapsedMs: 0 };
        protocol.push(observation);
        const callStarted = performance.now();
        try {
          if (supplied) {
            if (providedModelCalls >= MAX_PROVIDED_MODEL_CALLS) throw new Error("提供模型的评测调用预算已耗尽");
            providedModelCalls++;
            observation.response = await options.model!(prompt);
          } else {
            localProtocolCalls++;
            observation.response = phase === 1 ? JSON.stringify({ readFiles: reads }) : JSON.stringify({
              answer: "当前源码包含金额定义与边界判断，仍须结合实际业务验证 [" + sourceReference(prompt) + "]。",
              evidence: [sourceReference(prompt)], uncertainties: ["合成任务只证明材料边界，不证明真实业务正确性"],
            });
          }
          if (typeof observation.response !== "string") throw new Error("模型适配器未返回文本");
          return observation.response;
        } catch (caught) { observation.error = failure(caught); throw caught; }
        finally { observation.elapsedMs = performance.now() - callStarted; }
      };
      const execute = async () => {
        try { await answerProject(index, cfg, QUESTION, model, declaration); }
        catch (caught) {
          const message = failure(caught);
          const adapterFailed = protocol.some((entry) => entry.error !== undefined);
          const protocolFailed = /模型|readFiles|补读文件|无效源码行范围|uncertainties|evidence/.test(message);
          // 只把适配器／模型协议问题作为测量；场景、账本或产物程序错误仍必须失败并停止。
          if (!supplied || (!adapterFailed && !protocolFailed)) throw caught;
          status = "model-failed"; error = message;
        }
      };
      if (spec.fixedEmbedding) await withFixedEmbedding(async (baseUrl, requests) => {
        cfg.rag = { maxChunks: 2000, maxIndexChunks: 20000, embedding: { baseUrl, model: "fixed-local-benchmark-vector", timeoutMs: 5000 },
          memory: { enabled: true, maxEntries: 2000, minSimilarity: 0.35 } };
        await execute();
        fixedEmbeddingRequests = requests.length;
        const excluded = seeded.gold.filter((gold) => !goldEligible(gold, spec, gold.final));
        embeddingLeaks = requests.flat().reduce((sum, text) => sum + excluded.filter((gold) => text.includes(gold.marker)).length, 0);
      });
      else await execute();
      const artifacts = taskArtifacts(cfg), finalTrace = artifacts.traces.at(-1);
      const result: CaseObservation = { id: spec.id, label: spec.label, mode: spec.mode, status,
        modelMode: supplied ? "provided-adapter" : "fixed-local-protocol", ...(error ? { error } : {}),
        directory: path.relative(directory, caseDirectory).replace(/\\/g, "/"),
        ...(artifacts.runDirectory ? { runDirectory: path.relative(directory, artifacts.runDirectory).replace(/\\/g, "/") } : {}),
        gold: seeded.gold, rounds: artifacts.rounds, traces: artifacts.traces, protocol, elapsedMs: performance.now() - started,
        modelElapsedMs: protocol.reduce((sum, entry) => sum + entry.elapsedMs, 0),
        sourceSpansHash: hash(JSON.stringify((finalTrace?.selected ?? []).map((span) => [span.file, span.hash, span.startLine, span.endLine])
          .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))))), memoryCorpusHash: seeded.corpusHash,
        fixedEmbeddingRequests, excludedMemoryEmbeddingLeaks: embeddingLeaks };
      observations.push(result);
      atomicWrite(path.join(caseDirectory, "gold.json"), JSON.stringify(seeded.gold, null, 2));
      atomicWrite(path.join(caseDirectory, "model-observations.json"), JSON.stringify(protocol, null, 2));
      atomicWrite(path.join(directory, "observations.json"), JSON.stringify(observations, null, 2));
    }
    const summary = summarize(observations, providedModelCalls, localProtocolCalls);
    const report = { version: 1, status: "completed", startedAt: manifest.startedAt, finishedAt: new Date().toISOString(),
      mode: options.model ? "provided-model-with-local-controls" : "local-synthetic-scenario-benchmark",
      summary, cases: observations, limitations: ["Isolated synthetic projects, not production code", "Fixed local vectors are not a real embedding evaluation",
        "Eligibility, material selection, model protocol and business reasoning are different measurements", "Provider token usage and cost are not measured"],
      providerTokenUsage: null, providerCost: null };
    atomicWrite(path.join(directory, "report.json"), JSON.stringify(report, null, 2));
    atomicWrite(path.join(directory, "report.md"), markdown(summary, observations, !!options.model));
    manifest.status = "completed";
    return { directory, summary };
  } catch (error) { manifest.status = "failed"; manifest.error = failure(error); throw error; }
  finally {
    manifest.finishedAt = new Date().toISOString();
    atomicWrite(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
  }
}

/**
 * 复用已保存的真实模型观测，以新的本地控制案例重计分，不发起任何模型或向量请求。
 * @param options.output 新报告的父目录；创建 UUID 子目录并保留两份来源报告。
 * @param options.providedEvaluation 已完成、含四个提供模型案例的原评测目录。
 * @param options.localEvaluation 已完成的纯本地十二案例目录；只采用其中八个本地控制。
 * @returns 新报告绝对目录及重新计算的指标；调用计数表示采用的历史观测次数。
 * @throws 来源不是完整十二案例报告、路径缺失或模型路径不符时抛错；不会覆盖旧报告。
 * @remarks 原任务产物通过相对路径引用来源目录，因此需一并保留来源目录。
 * Java 对照：对不可变 Benchmark Result 执行离线重计分，来源摘要用于核验沿袭关系。
 */
export function recombineScenarioEvaluations(options: {
  output: string; providedEvaluation: string; localEvaluation: string;
}): { directory: string; summary: ScenarioEvaluationSummary } {
  const read = (location: string, supplied: boolean) => {
    const root = realLocation(location), reportFile = path.join(root, "report.json");
    const raw = fs.readFileSync(reportFile, "utf8");
    const report = JSON.parse(raw) as { version?: unknown; status?: unknown; cases?: unknown };
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8")) as {
      version?: unknown; status?: unknown; suppliedModel?: unknown;
    };
    if (report.version !== 1 || report.status !== "completed" || manifest.version !== 1 || manifest.status !== "completed" ||
        manifest.suppliedModel !== supplied || !Array.isArray(report.cases) || report.cases.length !== CASES.length) {
      throw new Error("重计分来源必须是已完成的十二案例评测报告");
    }
    const observations = report.cases as CaseObservation[];
    const seen = new Set<string>();
    for (const entry of observations) {
      const spec = CASES.find((item) => item.id === entry?.id);
      const expectedMode = supplied && spec?.suppliedModel ? "provided-adapter" : "fixed-local-protocol";
      if (!spec || seen.has(entry.id) || entry.mode !== spec.mode || entry.modelMode !== expectedMode ||
          !["completed", "model-failed"].includes(entry.status) || !Array.isArray(entry.gold) || !Array.isArray(entry.rounds) ||
          !Array.isArray(entry.traces) || !Array.isArray(entry.protocol) || entry.protocol.length < 1 || entry.protocol.length > 2 ||
          entry.protocol.some((protocol, ordinal) => protocol.phase !== ordinal + 1) || typeof entry.directory !== "string" ||
          typeof entry.sourceSpansHash !== "string" || typeof entry.memoryCorpusHash !== "string") {
        throw new Error("重计分来源包含重复、缺失、格式无效或模型路径不符的案例");
      }
      if (!fs.existsSync(path.resolve(root, entry.directory)) ||
          entry.runDirectory !== undefined && (typeof entry.runDirectory !== "string" || !fs.existsSync(path.resolve(root, entry.runDirectory)))) {
        throw new Error("重计分来源的实际任务产物目录缺失");
      }
      seen.add(entry.id);
    }
    return { root, observations, reportHash: hash(raw) };
  };
  // 所有来源必须先验收，不能写出一份以损坏／半途报告冒充成功的新报告。
  const provided = read(options.providedEvaluation, true), local = read(options.localEvaluation, false);
  const directory = path.join(realLocation(options.output), randomUUID());
  const observations = CASES.map((spec) => {
    const source = spec.suppliedModel ? provided : local;
    const entry = source.observations.find((item) => item.id === spec.id)!;
    return { ...entry, directory: path.relative(directory, path.resolve(source.root, entry.directory)).replace(/\\/g, "/"),
      ...(entry.runDirectory ? { runDirectory: path.relative(directory, path.resolve(source.root, entry.runDirectory)).replace(/\\/g, "/") } : {}) };
  });
  const calls = (modelMode: CaseObservation["modelMode"]) => observations.filter((entry) => entry.modelMode === modelMode)
    .reduce((count, entry) => count + entry.protocol.length, 0);
  const providedModelCalls = calls("provided-adapter"), localProtocolCalls = calls("fixed-local-protocol");
  if (providedModelCalls > MAX_PROVIDED_MODEL_CALLS) throw new Error("重计分来源的提供模型调用超过八次预算");
  const summary = summarize(observations, providedModelCalls, localProtocolCalls);
  const now = new Date().toISOString();
  const provenance = { kind: "offline-recombination", newProviderCalls: 0, newLocalProtocolCalls: 0,
    sources: [provided, local].map((source, ordinal) => ({ directory: source.root, reportHash: source.reportHash,
      adoptedCases: CASES.filter((spec) => spec.suppliedModel === (ordinal === 0)).map((spec) => spec.id) })) };
  fs.mkdirSync(directory, { recursive: true });
  atomicWrite(path.join(directory, "observations.json"), JSON.stringify(observations, null, 2));
  atomicWrite(path.join(directory, "report.json"), JSON.stringify({ version: 1, status: "completed", startedAt: now, finishedAt: now,
    mode: "provided-model-with-local-controls", summary, cases: observations, provenance,
    limitations: ["Historical provider observations were reused without new calls", "Source directories must be retained",
      "Fixed local vectors are not a real embedding evaluation", "Eligibility and business reasoning are different measurements"],
    providerTokenUsage: null, providerCost: null }, null, 2));
  atomicWrite(path.join(directory, "report.md"), markdown(summary, observations, true) +
    "\n## 离线重计分来源\n\n保留四个原模型案例，以新本地评测替换八个控制案例。此操作新增供应商调用 0 次；汇总调用数沿用已采用观测。\n\n" +
    provenance.sources.map((source) => "- 来源：" + source.directory + "；report SHA256=" + source.reportHash + "；采用案例：" + source.adoptedCases.join(", ")).join("\n") +
    "\n\n任务产物通过相对路径引用来源目录，需保留两份原报告目录。\n");
  atomicWrite(path.join(directory, "manifest.json"), JSON.stringify({ version: 1, status: "completed", startedAt: now, finishedAt: now,
    suppliedModel: true, maxProvidedModelCalls: MAX_PROVIDED_MODEL_CALLS, provenance }, null, 2));
  return { directory, summary };
}
