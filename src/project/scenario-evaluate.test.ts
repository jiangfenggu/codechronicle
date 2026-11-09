/** 场景评测器的计分与可重现性验收；模型由固定函数注入，不访问外部服务。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { evaluateScenarios, recombineScenarioEvaluations } from "./scenario-evaluate";
import type { ScenarioSessionRound } from "./scenario-session";

/** 临时父目录在删除前核对绝对边界，仅清理本测试创建的评测报告。 */
async function fixture(action: (directory: string) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "cc-scenario-evaluation-"));
  try { await action(directory); }
  finally {
    assert.equal(path.dirname(directory), os.tmpdir());
    assert.ok(path.basename(directory).startsWith("cc-scenario-evaluation-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
/** 固定协议只引用当前提示实际带 SHA256 的源码头，不把文件地图当作已读取。 */
function source(prompt: string): string {
  const reference = [...prompt.matchAll(/\[(F:[A-Za-z0-9_.-]+\/[^\]\r\n]+)\] SHA256=/g)].at(-1)?.[1];
  assert.ok(reference);
  return reference;
}

test("场景本地评测分开记录分类、资格、正文预算、legacy风险及固定向量对照", async () => fixture(async (output) => {
  const result = await evaluateScenarios({ output });
  const report = JSON.parse(fs.readFileSync(path.join(result.directory, "report.json"), "utf8")) as {
    cases: { id: string; runDirectory: string; rounds: ScenarioSessionRound[]; gold: { reference: string; oversized: boolean }[] }[];
    providerTokenUsage: unknown; providerCost: unknown;
  };
  assert.equal(result.summary.cases, 12);
  assert.equal(result.summary.completedCases, 12);
  assert.equal(result.summary.modelFailedCases, 0);
  assert.equal(result.summary.providedModelCalls, 0);
  assert.equal(result.summary.localProtocolCalls, 24);
  assert.equal(result.summary.strictFalseAllowance.count, 0);
  assert.ok(result.summary.strictFalseAllowance.denominator > 0);
  assert.equal(result.summary.matchedEligibilityMiss.count, 0);
  assert.ok(result.summary.matchedRelevantBodyMiss.count > 0, "预算／零词法分漏选不能冒充资格误排除");
  assert.equal(result.summary.selected.phantomDeclarations, 0);
  assert.equal(result.summary.selected.oversizedSelected, 0);
  assert.equal(result.summary.baseGateLeaks, 0);
  assert.equal(result.summary.explanationStructure.count, 0);
  assert.equal(result.summary.excludedMarkerLeaks, 0);
  assert.equal(result.summary.excludedMemoryEmbeddingLeaks, 0);
  assert.ok(result.summary.legacyCompatibility.selected > 0);
  assert.equal(result.summary.synonymControl.sourceSpansEqual, true);
  assert.equal(result.summary.synonymControl.memoryCorpusEqual, true);
  assert.equal(result.summary.synonymControl.lexicalExperienceSelected, 0);
  assert.equal(result.summary.synonymControl.fixedSemanticExperienceSelected, 1);
  assert.ok(result.summary.fixedEmbeddingRequests > 0);
  const partial = report.cases.find((entry) => entry.id === "case-08")!;
  assert.equal(partial.rounds[0]!.evaluations[0]!.result, "unknown");
  assert.equal(partial.rounds[1]!.evaluations[0]!.result, "blocked");
  const expanded = report.cases.find((entry) => entry.id === "case-09")!;
  assert.equal(expanded.rounds[0]!.evaluations[0]!.result, "matched");
  assert.equal(expanded.rounds[1]!.evaluations[0]!.result, "blocked");
  assert.ok(expanded.rounds[0]!.selected.length > 0);
  assert.equal(expanded.rounds[1]!.selected.length, 0);
  for (const entry of report.cases) {
    assert.ok(fs.existsSync(path.join(result.directory, entry.runDirectory, "scenario.json")));
    assert.ok(fs.existsSync(path.join(result.directory, entry.runDirectory, "retrieval.json")));
    assert.equal(entry.rounds.at(-1)!.selected.some((reference) => entry.gold.some((gold) => gold.reference === reference && gold.oversized)), false);
  }
  const confusion = result.summary.classification.confusion;
  assert.equal(confusion.matched.blocked + confusion.matched.unknown + confusion.blocked.matched +
    confusion.blocked.unknown + confusion.unknown.matched + confusion.unknown.blocked, 0);
  assert.equal(report.providerTokenUsage, null);
  assert.equal(report.providerCost, null);
  assert.match(fs.readFileSync(path.join(result.directory, "report.md"), "utf8"), /不是实际 embedding 模型质量评测/);
}));

test("提供模型最多执行四个两轮真实ask协议，独立gold不进入提示且离线重计分复用观测", async () => fixture(async (output) => {
  let calls = 0;
  const result = await evaluateScenarios({ output, model: async (prompt) => {
    calls++;
    assert.equal(prompt.includes("baseAllowed"), false);
    assert.equal(prompt.includes("oversized"), false);
    assert.equal(prompt.includes("case-01 |"), false);
    return calls % 2 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({
      answer: "当前源码提供边界实现 [" + source(prompt) + "]", evidence: [source(prompt)], uncertainties: [],
    });
  } });
  assert.equal(calls, 8);
  assert.equal(result.summary.providedModelCalls, 8);
  assert.equal(result.summary.localProtocolCalls, 16);
  assert.equal(result.summary.completedCases, 12);
  assert.equal(result.summary.modelFailedCases, 0);
  const observations = JSON.parse(fs.readFileSync(path.join(result.directory, "observations.json"), "utf8")) as {
    modelMode: string; protocol: { response?: string }[];
  }[];
  assert.equal(observations.filter((entry) => entry.modelMode === "provided-adapter").length, 4);
  assert.ok(observations.filter((entry) => entry.modelMode === "provided-adapter").every((entry) => entry.protocol.every((protocol) => !!protocol.response)));
  const local = await evaluateScenarios({ output });
  const providedFile = path.join(result.directory, "report.json"), localFile = path.join(local.directory, "report.json");
  const beforeProvided = fs.readFileSync(providedFile, "utf8"), beforeLocal = fs.readFileSync(localFile, "utf8");
  const recombined = recombineScenarioEvaluations({ output, providedEvaluation: result.directory, localEvaluation: local.directory });
  assert.equal(calls, 8, "离线重计分不得再次调用提供的模型");
  assert.equal(recombined.summary.providedModelCalls, 8);
  assert.equal(recombined.summary.localProtocolCalls, 16, "只汇总采用的八个本地控制案例");
  assert.equal(recombined.summary.synonymControl.lexicalExperienceSelected, 0);
  assert.equal(recombined.summary.synonymControl.fixedSemanticExperienceSelected, 1);
  assert.equal(fs.readFileSync(providedFile, "utf8"), beforeProvided);
  assert.equal(fs.readFileSync(localFile, "utf8"), beforeLocal);
  const merged = JSON.parse(fs.readFileSync(path.join(recombined.directory, "report.json"), "utf8")) as {
    cases: { runDirectory: string }[];
    provenance: { newProviderCalls: number; sources: { adoptedCases: string[]; reportHash: string }[] };
  };
  assert.equal(merged.provenance.newProviderCalls, 0);
  assert.equal(merged.provenance.sources[0]!.adoptedCases.length, 4);
  assert.equal(merged.provenance.sources[1]!.adoptedCases.length, 8);
  assert.ok(merged.provenance.sources.every((entry) => /^[a-f0-9]{64}$/.test(entry.reportHash)));
  assert.ok(merged.cases.every((entry) => fs.existsSync(path.resolve(recombined.directory, entry.runDirectory, "scenario.json"))));
  const directories = fs.readdirSync(output);
  fs.writeFileSync(localFile, JSON.stringify({ version: 1, status: "running", cases: [] }));
  assert.throws(() => recombineScenarioEvaluations({ output, providedEvaluation: result.directory, localEvaluation: local.directory }), /已完成的十二案例/);
  assert.deepEqual(fs.readdirSync(output), directories, "损坏来源必须在写入新报告前拒绝");
  fs.writeFileSync(localFile, beforeLocal);
  fs.writeFileSync(path.join(local.directory, "manifest.json"), JSON.stringify({ version: 1, status: "running", suppliedModel: false }));
  assert.throws(() => recombineScenarioEvaluations({ output, providedEvaluation: result.directory, localEvaluation: local.directory }), /已完成的十二案例/);
  assert.deepEqual(fs.readdirSync(output), directories, "report已完成但顶层manifest未完成时仍不可采用");
}));

test("不合格模型响应逐案记为失败观测，raw保留且不虚报任务已发布成功", async () => fixture(async (output) => {
  let calls = 0;
  const result = await evaluateScenarios({ output, model: async () => { calls++; return "not-json-model-response"; } });
  assert.equal(calls, 4);
  assert.equal(result.summary.providedModelCalls, 4);
  assert.equal(result.summary.modelFailedCases, 4);
  assert.equal(result.summary.completedCases, 8);
  const report = JSON.parse(fs.readFileSync(path.join(result.directory, "report.json"), "utf8")) as {
    cases: { status: string; error?: string; runDirectory: string; protocol: { response?: string }[] }[];
  };
  const failed = report.cases.filter((entry) => entry.status === "model-failed");
  assert.equal(failed.length, 4);
  for (const entry of failed) {
    assert.match(entry.error!, /JSON/);
    assert.equal(entry.protocol[0]!.response, "not-json-model-response");
    const manifest = JSON.parse(fs.readFileSync(path.join(result.directory, entry.runDirectory, "manifest.json"), "utf8")) as { status: string };
    assert.equal(manifest.status, "failed");
    assert.equal(fs.existsSync(path.join(result.directory, entry.runDirectory, "answer.md")), false);
  }
  assert.equal(result.summary.strictFalseAllowance.count, 0);
}));
