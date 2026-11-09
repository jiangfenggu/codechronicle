import { buildProjectIndex } from "./index";
import { isGenerationJobAction, parseGenerationJobInput, type GenerationJobInput, type GenerationJobAction } from "./generation-job-input";
import { executeGenerationJob } from "./generation-job-executor";
import type { GenerationJobControl } from "./generation-job-service";
import * as fs from "node:fs";
import { answerProject, configuredModel, explainProject } from "./model";
import { auditProject } from "./audit";
import { developProject } from "./review";
import { extractKnowledge, listKnowledge } from "./domain";
import { syncProject } from "./sync";
import { JOB_ACTIONS, type JobAction } from "./server-config";
import type { MaintenanceKind, ProjectConfig, ScenarioTaskDeclaration, ScenarioTaskKind } from "./types";
import { extractExperiences, listExperiences } from "./experience";
import { parseScenarioDeclaration } from "./scenario-config";
import { SCENARIO_TASK_KINDS } from "./scenario-rules";
import { inspectScenario } from "./scenario-inspect";
import { loadMaintenanceIndex } from "./maintenance-index";
import { listMemoryMaintenance, planMemoryMaintenance } from "./memory-maintenance";

/** HTTP 请求只绑定固定任务数据；声明不接受本地路径、来源、事实或规则。 */
export interface LegacyJobInput {
  action: Exclude<JobAction, GenerationJobAction>;
  question?: string;
  scope?: string;
  topic?: string;
  base?: string;
  requirement?: string;
  id?: string;
  /** 仅整理计划明确指定唯一账本。 */
  kind?: MaintenanceKind;
  /** 仅诊断动作明确指定实际模拟的生成任务种类。 */
  taskKind?: ScenarioTaskKind;
  /** 操作者明确声明，不提供额外仓库访问权限。 */
  scenario?: ScenarioTaskDeclaration;
}

/** 新生成动作是判别联合，旧可选字段在这些分支为never，不能夹带scenario等额外输入。 */
export type JobInput = LegacyJobInput | (GenerationJobInput & Partial<Record<Exclude<keyof LegacyJobInput, "action">, never>>);

/** 固定项目 HTTP 输入白名单；拒绝未来治理动作与未经核验的事实标签。 */
export function parseJobInput(raw: unknown): JobInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid job");
  const o = raw as Record<string, unknown>;
  if (!JOB_ACTIONS.includes(o.action as JobAction)) throw new Error("invalid action");
  if (isGenerationJobAction(o.action)) return parseGenerationJobInput(o);
  const fields: Record<LegacyJobInput["action"], string[]> = { index: [], ask: ["question", "scenario"], explain: ["scenario"], audit: ["scope", "topic", "base", "scenario"],
    "knowledge-list": ["id"], "knowledge-extract": ["topic", "scenario"], "experience-list": ["id"], "experience-extract": ["scope", "topic", "scenario"],
    develop: ["requirement", "scenario"], sync: [], "scenario-inspect": ["question", "scope", "taskKind", "scenario"],
    "maintenance-plan": ["kind", "scope"], "maintenance-list": ["id"] };
  const action = o.action as LegacyJobInput["action"];
  if (Object.keys(o).some((k) => k !== "action" && !fields[action].includes(k))) throw new Error("unsupported job field");
  for (const k of fields[action].filter((field) => field !== "scenario")) if (o[k] !== undefined && (typeof o[k] !== "string" || !(o[k] as string).trim() || (o[k] as string).length > 30000 || /\x00/.test(o[k] as string))) throw new Error("invalid job field");
  for (const [a, k] of [["ask", "question"], ["audit", "scope"], ["develop", "requirement"], ["experience-extract", "scope"], ["scenario-inspect", "question"], ["scenario-inspect", "taskKind"]]) {
    if (action === a && !o[k!]) throw new Error("required job field");
  }
  if (o.id !== undefined && !(action === "maintenance-list" ? /^[a-f0-9]{32}$/ : /^[a-f0-9]{24}$/).test(o.id as string)) throw new Error("invalid item id");
  if (action === "maintenance-plan" && !["knowledge", "experience"].includes(o.kind as string)) throw new Error("invalid maintenance kind");
  if (action === "scenario-inspect" && !SCENARIO_TASK_KINDS.includes(o.taskKind as ScenarioTaskKind)) throw new Error("invalid scenario task kind");
  return { ...o, ...(o.scenario === undefined ? {} : { scenario: parseScenarioDeclaration(o.scenario) }) } as unknown as JobInput;
}

export async function executeJob(cfg: ProjectConfig, input: JobInput, control?: GenerationJobControl): Promise<unknown> {
  if (isGenerationJobAction(input.action)) {
    if (!control) throw new Error("generation-job-requires-durable-binding");
    return executeGenerationJob(cfg, parseGenerationJobInput(input), control.binding, control);
  }
  if (input.action === "sync") return syncProject(cfg);
  if (input.action === "maintenance-plan" || input.action === "maintenance-list") {
    const index = await loadMaintenanceIndex(cfg, { verifyLive: input.action !== "maintenance-list" });
    return input.action === "maintenance-plan" ? planMemoryMaintenance(index, cfg, { kind: input.kind!, scope: input.scope }) : listMemoryMaintenance(index, cfg, input.id);
  }
  const index = await buildProjectIndex(cfg, { commitTriggers: input.action === "index" });
  switch (input.action) {
    case "index": return { files: index.files.length, omissions: index.omissions.length, repositories: index.repositories.length };
    case "ask": return answerProject(index, cfg, input.question!, configuredModel(cfg, "ask"), input.scenario);
    case "explain": return { content: fs.readFileSync(await explainProject(index, cfg, configuredModel(cfg, "explain"), input.scenario), "utf8") };
    case "audit": return auditProject(index, cfg, input.scope!, input.topic ?? "正确性、安全、服务契约与运维风险", (prompt) => configuredModel(cfg, "audit")(prompt), { base: input.base, scenario: input.scenario });
    case "develop": return developProject(index, cfg, input.requirement!, configuredModel(cfg, "develop"), input.scenario);
    case "knowledge-extract": return extractKnowledge(index, cfg, input.topic ?? "业务概念、规则与架构决策", configuredModel(cfg, "knowledge-extract"), input.scenario);
    case "knowledge-list": return listKnowledge(index, cfg, input.id);
    case "experience-list": return listExperiences(index, cfg, input.id);
    case "experience-extract": return extractExperiences(index, cfg, input.scope!, input.topic ?? "可复用工程方法", configuredModel(cfg, "experience-extract"), input.scenario);
    case "scenario-inspect": return inspectScenario(index, cfg, input.taskKind!, input.question!, input.scope, input.scenario);
  }
}
