import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { evaluateProject, evaluationMain, scoreAudits } from "./evaluate";
import { parseProjectConfig } from "./config";

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "benchmark-test-")); const root = path.join(base, "source"); fs.mkdirSync(root);
  return { base, root, cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("benchmark-test-"));
    fs.rmSync(base, { recursive: true, force: true });
  } };
}

test("合成双服务本地评估复现两个缺陷和正常对照，召回按真实上下文计算且零模型调用", async () => {
  const f = fixture();
  try {
    const result = await evaluateProject({ output: path.join(f.base, "reports") });
    const report = JSON.parse(fs.readFileSync(path.join(result.directory, "report.json"), "utf8"));
    assert.equal(report.cases.length, 4); assert.equal(report.summary.modelCalls, 0); assert.equal(report.summary.auditQuality, null);
    assert.equal(report.summary.meanEvidenceRecall, 1);
    assert.deepEqual(report.cases.map((c: { behaviorMatchesExpectation: boolean }) => c.behaviorMatchesExpectation), [false, false, true, true]);
    assert.equal(report.cases[0].observedBehavior.accepted, false); assert.equal(report.cases[1].observedBehavior.debitCount, 2);
    for (const row of report.cases) {
      assert.ok(row.retrieval.contextChars <= row.retrieval.budget);
      assert.ok(row.retrieval.indexedFiles > row.retrieval.selectedFiles.length);
      assert.ok(row.retrieval.indexedSourceChars > row.retrieval.budget * 5);
      assert.ok(row.retrieval.unavailable.length > 0);
    }
    assert.equal(report.summary.providerCost, null);
  } finally { f.cleanup(); }
});

test("真实模型模式使用独立合成索引，固定规则计分不从模型自评分读取", async () => {
  const f = fixture();
  try {
    const cfg = parseProjectConfig({ root: f.root, output: path.join(f.base, "unused"), contextChars: 14000, maxReadFiles: 1 });
    let calls = 0;
    const result = await evaluateProject({ output: path.join(f.base, "reports"), config: cfg, model: async (prompt) => {
      assert.ok(!prompt.includes("expectedDefect")); assert.ok(!prompt.includes("retry-without-key"));
      return JSON.stringify(++calls % 2 ? { readFiles: [] } : { summary: "No model candidates in this injected protocol test", findings: [], questions: [] });
    } });
    const report = JSON.parse(fs.readFileSync(path.join(result.directory, "report.json"), "utf8"));
    assert.equal(calls, 8); assert.equal(report.summary.modelCalls, 8);
    assert.equal(report.summary.auditQuality.missingKnownCases, 2); assert.equal(report.summary.auditQuality.recallProxy, 0);
    assert.equal(report.summary.auditQuality.precisionProxy, null); assert.equal(report.summary.auditQuality.controlsWithFindings, 0);
    assert.equal(report.summary.meanEvidenceRecall, 1 / 3);
  } finally { f.cleanup(); }
});

test("评估计分不会把重复发现算额外命中，正常对照有发现计入误报", () => {
  const score = scoreAudits([{ expectedDefect: true, matched: true, findingCount: 2 },
    { expectedDefect: true, matched: false, findingCount: 0 }, { expectedDefect: false, matched: false, findingCount: 1 }]);
  assert.equal(score.matchedKnownCases, 1); assert.equal(score.unmatchedFindings, 2); assert.equal(score.missingKnownCases, 1);
  assert.equal(score.precisionProxy, 1 / 3); assert.equal(score.recallProxy, 0.5); assert.equal(score.controlsWithFindings, 1);
});

test("外部模型配置必须主动指定live，默认入口不意外加载模型或向量配置", async () => {
  await assert.rejects(() => evaluationMain(["--config", "missing-config.json"]), /同时指定/);
  await assert.rejects(() => evaluationMain(["--live"]), /同时指定/);
});
