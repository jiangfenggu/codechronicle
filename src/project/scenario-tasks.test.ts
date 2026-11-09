/** B 阶段真实任务入口验收；仅使用合成源码和固定 JSON 模型，不访问远程服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { answerProject, explainProject } from "./model";
import { auditProject } from "./audit";
import { developProject } from "./review";
import { extractKnowledge } from "./domain";
import { extractExperiences } from "./experience";
import { inspectScenario } from "./scenario-inspect";
import { bindEvidence, loadKnowledgeLedger, saveKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import { bindExperience, loadExperiences, saveExperiences, type ExperienceRevision } from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { projectIdentity } from "./identity";
import type { Model, ProjectConfig, ProjectIndex, ScenarioEvaluation, ScenarioRule, ScenarioTaskDeclaration } from "./types";

interface Fixture { base: string; cfg: ProjectConfig; index: ProjectIndex }
interface ScenarioRound {
  round: number; selected: string[]; eligibleReferences: string[]; evaluations: ScenarioEvaluation[];
}
interface ScenarioReport { currentRound: number; rounds: ScenarioRound[]; taskKind: string; mode: string }
interface TaskTrace { scenario?: ScenarioRound }

/** 源码与产物严格分离；多仓库样例也仅在本测试专用目录初始化 Git。 */
async function fixture(action: (f: Fixture) => Promise<void>, options: {
  mode?: "observe" | "enforce"; opaque?: boolean; multi?: boolean; maxReadFiles?: number;
} = {}): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-scenario-tasks-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    if (options.multi) {
      for (const repo of ["web", "ledger"]) {
        const directory = path.join(root, repo); fs.mkdirSync(directory);
        const initialized = await run("git", ["-C", directory, "-c", "init.templateDir=", "init", "--quiet"]);
        assert.equal(initialized.code, 0, initialized.stderr);
      }
      fs.writeFileSync(path.join(root, "web/main.js"), "export const amount = 1;\n" +
        Array.from({ length: 180 }, (_value, i) => `// amount boundary ${i}\n`).join(""));
      fs.writeFileSync(path.join(root, "ledger/Payment.java"), "public class Payment { public int value = 1; }\n");
    } else {
      fs.writeFileSync(path.join(root, "main.js"), "export const amount = 1;\n");
      fs.writeFileSync(path.join(root, "Payment.java"), "public class Payment { public int value = 1; }\n");
      if (options.opaque) fs.writeFileSync(path.join(root, "guide.opaque"), "opaquechange opaquechange opaquechange\n");
    }
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "scenario-task-fixture",
      contextChars: 16000, maxReadFiles: options.maxReadFiles ?? 8, graph: { enabled: false },
      memoryGovernance: { scenario: { mode: options.mode ?? "observe", maxFacts: 128, maxEntries: 2000 } } });
    const index = await buildProjectIndex(cfg);
    await action({ base, cfg, index });
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-scenario-tasks-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 规则绑定实际任务及明确声明；禁止 Java 用于观察补读前后的硬边界。 */
function rule(task: "ask" | "explain" | "audit" | "develop" | "knowledge-extract" | "experience-extract",
  options: { intent?: string; forbidJava?: boolean } = {}): ScenarioRule {
  return { version: 1, mode: "conditions", requiresAll: [
    { id: "actual-task", field: "task.kind", operator: "eq", value: task },
    ...(options.intent ? [{ id: "operator-intent", field: "task.intent" as const, operator: "eq" as const, value: options.intent }] : []),
  ], forbidsAny: options.forbidJava ? [{ id: "not-java", field: "scope.languages", operator: "contains", value: "java" }] : [], prefersAll: [] };
}

function knowledge(index: ProjectIndex, marker: string, scenarioRule?: ScenarioRule, id = "a".repeat(24), file = "root/main.js"): KnowledgeRevision {
  return { id, revision: 1, kind: "rule", title: "amount boundary", statement: marker,
    evidence: [`F:${file}`], uncertainties: [], decision: "accepted", origin: "human", rationale: "checked source and scenario",
    createdAt: "2026-11-03T00:00:00.000Z", lifecycle: "active", anchors: bindEvidence(index, [`F:${file}`]),
    ...(scenarioRule ? { scenarioRule } : {}) };
}

/** 经验依据使用真实本地产物事件，防止场景测试意外绕过原工程事件门禁。 */
function experience(f: Fixture, marker: string, scenarioRule?: ScenarioRule): ExperienceRevision {
  const artifact = path.join(f.cfg.output, "scenario-audit-event.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(f.cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "scenario-task-audit",
    summary: "amount boundary", outcome: "needs-verification", evidence: ["F:root/main.js"] }]);
  const draft = { title: "amount boundary lesson", problem: "amount boundary", conditions: ["root service current amount"],
    solution: marker, contraindications: ["not a universal payment rule"], repositories: ["root"],
    sourceEvents: [loadEvents(f.cfg)[0]!.id], evidence: ["F:root/main.js"] };
  return { ...draft, ...bindExperience(draft, f.index, f.cfg), id: "b".repeat(24), revision: 1, project: projectIdentity(f.cfg),
    decision: "accepted", origin: "human", rationale: "checked event and scenario", createdAt: "2026-11-03T00:00:00.000Z",
    lifecycle: "active", ...(scenarioRule ? { scenarioRule } : {}) };
}

function putKnowledge(f: Fixture, entries: KnowledgeRevision[]): void {
  saveKnowledgeLedger(f.cfg, { version: 2, revisions: entries, appliedOperations: [] });
}

function latestDirectory(cfg: ProjectConfig, task: "ask" | "explain"): string {
  const latest = JSON.parse(fs.readFileSync(path.join(cfg.output, `latest-${task}.json`), "utf8")) as { file: string };
  return path.dirname(path.join(cfg.output, latest.file));
}

function scenario(directory: string): ScenarioReport {
  return JSON.parse(fs.readFileSync(path.join(directory, "scenario.json"), "utf8")) as ScenarioReport;
}

function traces(directory: string): TaskTrace[] {
  const raw = JSON.parse(fs.readFileSync(path.join(directory, "retrieval.json"), "utf8")) as TaskTrace[] | { traces: TaskTrace[] };
  return Array.isArray(raw) ? raw : raw.traces;
}

function finalRound(report: ScenarioReport): ScenarioRound {
  const current = report.rounds.find((round) => round.round === report.currentRound);
  assert.ok(current, "保存的最终轮次必须与 currentRound 一致"); return current;
}

function resultFor(round: ScenarioRound, reference: string): string | undefined {
  return round.evaluations.find((evaluation) => evaluation.memoryRef === reference)?.result;
}

function answerModel(onFinal?: () => void, reads: { id: string }[] = [], evidence = "F:root/main.js"): Model {
  let calls = 0;
  return async () => {
    await Promise.resolve();
    if (++calls === 1) return JSON.stringify({ readFiles: reads });
    onFinal?.(); return JSON.stringify({ answer: "current source amount", evidence: [evidence], uncertainties: [] });
  };
}

test("ask 补读前未知禁止条件与补读后 blocked 分轮记录，旧记忆不进入最终请求", async () => fixture(async (f) => {
  const marker = "SCENARIO_FORBIDDEN_JAVA_MEMORY";
  const entry = knowledge(f.index, marker, rule("ask", { forbidJava: true })); putKnowledge(f, [entry]);
  const prompts: string[] = [];
  await answerProject(f.index, f.cfg, "opaquechange", async (prompt) => {
    prompts.push(prompt); assert.equal(prompt.includes(marker), false);
    return prompts.length === 1 ? JSON.stringify({ readFiles: [{ id: "root/Payment.java" }] }) :
      JSON.stringify({ answer: "Payment is present in Java source", evidence: ["F:root/Payment.java"], uncertainties: [] });
  });
  const directory = latestDirectory(f.cfg, "ask"), report = scenario(directory);
  const reference = `K:${entry.id}:1`;
  assert.equal(resultFor(report.rounds[0]!, reference), "unknown");
  assert.equal(resultFor(finalRound(report), reference), "blocked");
  assert.equal(finalRound(report).selected.includes(reference), false);
  assert.equal(traces(directory).at(-1)!.scenario!.selected.includes(reference), false);
}, { opaque: true, maxReadFiles: 1 }));

test("observe 按实际任务与操作者声明限制 K/X，enforce 排除 legacy 并保留人工 scope-only", async () => {
  for (const mode of ["observe", "enforce"] as const) await fixture(async (f) => {
    const governed = knowledge(f.index, "GOVERNED_AMOUNT_MEMORY", rule("ask", { intent: "refund" }));
    const legacy = knowledge(f.index, "LEGACY_AMOUNT_MEMORY", undefined, "c".repeat(24));
    const scope = knowledge(f.index, "HUMAN_SCOPE_ONLY_MEMORY", { version: 1, mode: "scope-only", requiresAll: [], forbidsAny: [], prefersAll: [] }, "d".repeat(24));
    putKnowledge(f, [governed, legacy, scope]);
    const lesson = experience(f, "GOVERNED_EXPERIENCE_MEMORY", rule("ask", { intent: "refund" }));
    saveExperiences(f.cfg, { version: 2, revisions: [lesson], appliedOperations: [] });
    let calls = 0;
    await answerProject(f.index, f.cfg, "amount boundary", async (prompt) => {
      assert.equal(prompt.includes("GOVERNED_AMOUNT_MEMORY"), false);
      assert.equal(prompt.includes("GOVERNED_EXPERIENCE_MEMORY"), false);
      assert.equal(prompt.includes("HUMAN_SCOPE_ONLY_MEMORY"), true);
      assert.equal(prompt.includes("LEGACY_AMOUNT_MEMORY"), mode === "observe");
      return ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "Only current source and allowed knowledge", evidence: ["F:root/main.js"], uncertainties: [] });
    }, { intent: "capture", repositories: ["root"] });
    const last = finalRound(scenario(latestDirectory(f.cfg, "ask")));
    assert.equal(resultFor(last, `K:${governed.id}:1`), "blocked");
    assert.equal(resultFor(last, `X:${lesson.id}:1`), "blocked");
    assert.equal(last.selected.includes(`K:${scope.id}:1`), true);
    assert.equal(last.selected.includes(`K:${legacy.id}:1`), mode === "observe");
  }, { mode });
});

test("scenario selected 只包含真正进入最终上下文的修订，预算外 matched 不能冒充已读", async () => fixture(async (f) => {
  const small = knowledge(f.index, "SELECTED_SMALL_MEMORY", rule("ask"));
  const large = knowledge(f.index, "BUDGET_OMITTED_MEMORY " + "amount ".repeat(950), rule("ask"), "c".repeat(24));
  putKnowledge(f, [small, large]); let calls = 0;
  await answerProject(f.index, f.cfg, "amount", async (prompt) => {
    assert.ok(prompt.includes("SELECTED_SMALL_MEMORY")); assert.equal(prompt.includes("BUDGET_OMITTED_MEMORY"), false);
    return ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "bounded answer", evidence: [`K:${small.id}:1`], uncertainties: [] });
  });
  const directory = latestDirectory(f.cfg, "ask"), last = finalRound(scenario(directory));
  assert.equal(resultFor(last, `K:${large.id}:1`), "matched");
  assert.equal(last.eligibleReferences.includes(`K:${large.id}:1`), true);
  assert.deepEqual(last.selected, [`K:${small.id}:1`]);
  assert.deepEqual(traces(directory).at(-1)!.scenario!.selected, last.selected);
}));

test("ask 的配置、声明、源码或已审核规则在 await 期间变化时不能覆盖 latest 成功结果", async () => {
  for (const mutation of ["config", "declaration", "source", "rule"] as const) await fixture(async (f) => {
    const entry = knowledge(f.index, "STABLE_SCENARIO_MEMORY", rule("ask", { intent: "refund" })); putKnowledge(f, [entry]);
    const declaration: ScenarioTaskDeclaration = { intent: "refund", repositories: ["root"] };
    await answerProject(f.index, f.cfg, "amount", answerModel(), declaration);
    const latestFile = path.join(f.cfg.output, "latest-ask.json"), answerFile = path.join(f.cfg.output, "answer.md");
    const previousLatest = fs.readFileSync(latestFile), previousAnswer = fs.readFileSync(answerFile);
    await assert.rejects(() => answerProject(f.index, f.cfg, "amount", answerModel(() => {
      if (mutation === "config") f.cfg.memoryGovernance!.scenario.mode = "enforce";
      else if (mutation === "declaration") declaration.intent = "capture";
      else if (mutation === "source") fs.appendFileSync(path.join(f.cfg.root, "main.js"), "export const added = 1;\n");
      else {
        const ledger = loadKnowledgeLedger(f.cfg);
        ledger.revisions.push({ ...entry, revision: 2, scenarioRule: rule("ask", { intent: "capture" }), rationale: "updated human rule" });
        saveKnowledgeLedger(f.cfg, ledger);
      }
    }), declaration));
    assert.deepEqual(fs.readFileSync(latestFile), previousLatest);
    assert.deepEqual(fs.readFileSync(answerFile), previousAnswer);
  });
});

test("explain 单轮也绑定声明和最终发布复核，失效运行不覆盖理解文档", async () => fixture(async (f) => {
  putKnowledge(f, [knowledge(f.index, "EXPLAIN_ONLY_MEMORY", rule("explain", { intent: "architecture" }))]);
  const declaration: ScenarioTaskDeclaration = { intent: "architecture", repositories: ["root"] };
  const response = JSON.stringify({ summary: "current architecture", sections: [{ title: "Entry", text: "main amount constant", evidence: ["F:root/main.js"], inferred: false }], questions: [] });
  await explainProject(f.index, f.cfg, async (prompt) => { assert.ok(prompt.includes("EXPLAIN_ONLY_MEMORY")); return response; }, declaration);
  const latest = path.join(f.cfg.output, "latest-explain.json"), document = path.join(f.cfg.output, "understanding.md");
  const beforeLatest = fs.readFileSync(latest), beforeDocument = fs.readFileSync(document);
  await assert.rejects(() => explainProject(f.index, f.cfg, async () => {
    await Promise.resolve(); declaration.repositories = []; return response;
  }, declaration));
  assert.deepEqual(fs.readFileSync(latest), beforeLatest); assert.deepEqual(fs.readFileSync(document), beforeDocument);
  assert.equal(scenario(latestDirectory(f.cfg, "explain")).taskKind, "explain");
}));

test("audit 按真实 audit 任务排除 ask 专用知识并保存最终场景", async () => fixture(async (f) => {
  const entry = knowledge(f.index, "ASK_ONLY_SHOULD_NOT_APPEAR_IN_AUDIT", rule("ask")); putKnowledge(f, [entry]); let calls = 0;
  const result = await auditProject(f.index, f.cfg, "root", "amount boundary", async (prompt) => {
    assert.equal(prompt.includes(entry.statement), false);
    return ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ summary: "No sufficient quoted finding", findings: [], questions: [] });
  }, { scenario: { intent: "audit", repositories: ["root"] } });
  const report = scenario(result.directory);
  assert.equal(report.taskKind, "audit"); assert.equal(resultFor(finalRound(report), `K:${entry.id}:1`), "blocked");
  assert.equal(finalRound(report).selected.includes(`K:${entry.id}:1`), false);
}));

test("audit 最终模型 await 期间声明变化时不发布 audit.json", async () => fixture(async (f) => {
  const declaration: ScenarioTaskDeclaration = { intent: "audit", repositories: ["root"] }; let calls = 0;
  await assert.rejects(() => auditProject(f.index, f.cfg, "root", "amount", async () => {
    await Promise.resolve();
    if (++calls === 1) return JSON.stringify({ readFiles: [] });
    declaration.intent = "capture"; return JSON.stringify({ summary: "would otherwise publish", findings: [], questions: [] });
  }, { scenario: declaration }));
  const directories = fs.readdirSync(path.join(f.cfg.output, "audits")); assert.equal(directories.length, 1);
  const directory = path.join(f.cfg.output, "audits", directories[0]!);
  assert.equal(fs.existsSync(path.join(directory, "audit.json")), false);
  assert.notEqual((JSON.parse(fs.readFileSync(path.join(directory, "manifest.json"), "utf8")) as { status: string }).status, "completed");
}));

test("真实 scope 不会掩盖声明中的未知仓库，audit/experience/inspect 都在调用模型前拒绝", async () => {
  for (const kind of ["audit", "experience", "inspect"] as const) await fixture(async (f) => {
    const declaration: ScenarioTaskDeclaration = { repositories: ["ghost"] }; let calls = 0;
    const model: Model = async () => { calls++; throw new Error("未知仓库声明不应进入模型请求"); };
    const action = kind === "audit" ? () => auditProject(f.index, f.cfg, "root", "amount", model, { scenario: declaration }) :
      kind === "experience" ? () => extractExperiences(f.index, f.cfg, "root", "amount", model, declaration) :
        () => inspectScenario(f.index, f.cfg, "ask", "amount", "root", declaration);
    await assert.rejects(action, /场景声明.*仓库|未知仓库/);
    assert.equal(calls, 0);
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
    assert.equal(loadExperiences(f.cfg).revisions.length, 0);
  });
});

test("develop 补读阻断旧记忆后，旧正文与无引用旧摘要不进入最终代码请求", async () => fixture(async (f) => {
  const marker = "FIRST_ROUND_ONLY_MEMORY", staleAnalysis = "UNREFERENCED_OLD_ANALYSIS_DERIVED_FROM_MEMORY";
  const entry = knowledge(f.index, marker, rule("develop", { forbidJava: true }), "a".repeat(24), "web/main.js");
  putKnowledge(f, [entry]); const prompts: string[] = [];
  const result = await developProject(f.index, f.cfg, "amount boundary to two", async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) {
      assert.ok(prompt.includes(marker), "完整 web 范围首轮应允许此记忆，测试才能覆盖真正的旧摘要传播");
      return JSON.stringify({ summary: staleAnalysis, readFiles: [{ id: "ledger/Payment.java" }], questions: [] });
    }
    assert.equal(prompt.includes(marker), false); assert.equal(prompt.includes(staleAnalysis), false);
    if (prompt.includes('"edits"')) return JSON.stringify({ summary: "change current Java value", edits: [{ file: "ledger/Payment.java", operation: "replace",
      search: "value = 1", replace: "value = 2", reason: "current read Java source", evidence: ["F:ledger/Payment.java"] }], questions: [] });
    return JSON.stringify({ summary: "fresh analysis from current Java source", readFiles: [], questions: [] });
  });
  assert.ok(["ready-for-review", "unverified"].includes(result.status), result.error);
  assert.ok(prompts.length >= 2, "最终生成必须使用重新组装的当前上下文");
  const report = scenario(result.directory), reference = `K:${entry.id}:1`;
  assert.equal(resultFor(report.rounds[0]!, reference), "matched");
  assert.equal(resultFor(finalRound(report), reference), "blocked");
  assert.equal(finalRound(report).selected.includes(reference), false);
  assert.equal(fs.readFileSync(path.join(f.cfg.root, "ledger/Payment.java"), "utf8"), "public class Payment { public int value = 1; }\n");
}, { multi: true, maxReadFiles: 1 }));

test("develop 最终请求 await 期间配置变化时返回失败而非发布可用 patch 状态", async () => fixture(async (f) => {
  let calls = 0;
  const result = await developProject(f.index, f.cfg, "amount to two", async () => {
    await Promise.resolve();
    if (++calls === 1) return JSON.stringify({ summary: "update current amount", readFiles: [], questions: [] });
    f.cfg.memoryGovernance!.scenario.mode = "enforce";
    return JSON.stringify({ summary: "would otherwise apply", edits: [{ file: "root/main.js", operation: "replace", search: "amount = 1", replace: "amount = 2",
      reason: "current source", evidence: ["F:root/main.js"] }], questions: [] });
  });
  assert.equal(result.status, "failed"); assert.ok(result.error);
  assert.equal(fs.readFileSync(path.join(f.cfg.root, "main.js"), "utf8"), "export const amount = 1;\n");
  assert.equal((JSON.parse(fs.readFileSync(path.join(result.directory, "manifest.json"), "utf8")) as { status: string }).status, "failed");
}));

test("knowledge-extract 验证声明之后才写候选，await 变化不追加任何记忆修订", async () => fixture(async (f) => {
  putKnowledge(f, [knowledge(f.index, "EXTRACTION_K_MEMORY", rule("knowledge-extract", { intent: "rules" }))]);
  const declaration: ScenarioTaskDeclaration = { intent: "rules", repositories: ["root"] };
  const file = path.join(f.cfg.output, "knowledge/domain.json"), before = fs.readFileSync(file); let calls = 0;
  await assert.rejects(() => extractKnowledge(f.index, f.cfg, "amount", async () => {
    await Promise.resolve(); if (++calls === 1) return JSON.stringify({ readFiles: [] });
    declaration.intent = "capture"; return JSON.stringify({ entries: [{ kind: "rule", title: "new candidate rule", statement: "amount starts at one",
      evidence: ["F:root/main.js"], uncertainties: [] }] });
  }, declaration));
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 1);
}));

test("experience-extract 最终验证拒绝配置变化，原事件与经验依据不被候选覆盖", async () => fixture(async (f) => {
  const entry = experience(f, "EXTRACTION_X_MEMORY", rule("experience-extract"));
  saveExperiences(f.cfg, { version: 2, revisions: [entry], appliedOperations: [] });
  const file = path.join(f.cfg.output, "knowledge/experiences.json"), before = fs.readFileSync(file); let calls = 0;
  const events = JSON.stringify(loadEvents(f.cfg));
  await assert.rejects(() => extractExperiences(f.index, f.cfg, "root", "amount", async () => {
    await Promise.resolve(); if (++calls === 1) return JSON.stringify({ readFiles: [] });
    f.cfg.memoryGovernance!.scenario.mode = "enforce";
    return JSON.stringify({ entries: [{ title: "new candidate lesson", problem: "amount boundary", conditions: ["root"], solution: "validate amount",
      contraindications: [], repositories: ["root"], sourceEvents: entry.sourceEvents, evidence: ["F:root/main.js"] }] });
  }, { repositories: ["root"] }));
  assert.deepEqual(fs.readFileSync(file), before); assert.equal(loadExperiences(f.cfg).revisions.length, 1);
  assert.equal(JSON.stringify(loadEvents(f.cfg)), events);
}));

test("两种提取入口按实际任务过滤记忆，自己追加候选不会被最终会话当成并发篡改", async () => {
  for (const kind of ["knowledge", "experience"] as const) await fixture(async (f) => {
    const blocked = knowledge(f.index, "ASK_ONLY_EXTRACTION_MEMORY", rule("ask")); putKnowledge(f, [blocked]);
    const lesson = experience(f, "ASK_ONLY_EXTRACTION_EXPERIENCE", rule("ask"));
    saveExperiences(f.cfg, { version: 2, revisions: [lesson], appliedOperations: [] });
    let calls = 0;
    const model: Model = async (prompt) => {
      assert.equal(prompt.includes(blocked.statement), false); assert.equal(prompt.includes(lesson.solution), false);
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      return JSON.stringify({ entries: kind === "knowledge" ? [{ kind: "rule", title: "new successful rule", statement: "amount is bounded", evidence: ["F:root/main.js"], uncertainties: [] }] :
        [{ title: "new successful lesson", problem: "amount boundary", conditions: ["root"], solution: "check amount", contraindications: [],
          repositories: ["root"], sourceEvents: lesson.sourceEvents, evidence: ["F:root/main.js"] }] });
    };
    const result = kind === "knowledge" ? await extractKnowledge(f.index, f.cfg, "amount", model, { repositories: ["root"] }) :
      await extractExperiences(f.index, f.cfg, "root", "amount", model, { repositories: ["root"] });
    assert.equal(result.created.length, 1);
    const report = scenario(result.directory); assert.equal(report.taskKind, `${kind === "knowledge" ? "knowledge" : "experience"}-extract`);
    assert.equal(resultFor(finalRound(report), `K:${blocked.id}:1`), "blocked");
    assert.equal(resultFor(finalRound(report), `X:${lesson.id}:1`), "blocked");
    assert.deepEqual(finalRound(report).selected, []);
  });
});
