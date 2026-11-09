import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { BENCHMARK_CASES, createBenchmarkFixture } from "./benchmark-fixture";
import { parseProjectConfig, loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { ragContext } from "./rag";
import { atomicWrite, hash, isWithin, realLocation } from "./paths";
import { configuredModel } from "./model";
import { auditProject, type AuditFinding } from "./audit";
import { taskFingerprint } from "./policies";
import type { Model, ProjectConfig } from "./types";

interface AuditObservation { expectedDefect: boolean; matched: boolean; findingCount: number }

/** Fixed evidence/rule rubric; this is not a semantic judge of unrestricted model prose. */
export function scoreAudits(observations: AuditObservation[]) {
  const tp = observations.filter((o) => o.expectedDefect && o.matched).length;
  const fn = observations.filter((o) => o.expectedDefect && !o.matched).length;
  const fp = observations.reduce((sum, o) => sum + o.findingCount - (o.expectedDefect && o.matched ? 1 : 0), 0);
  return { rubric: "rule-and-producer-consumer-evidence-v1", matchedKnownCases: tp, unmatchedFindings: fp, missingKnownCases: fn,
    precisionProxy: tp + fp ? tp / (tp + fp) : null, recallProxy: tp + fn ? tp / (tp + fn) : null,
    controlsWithFindings: observations.filter((o) => !o.expectedDefect && o.findingCount > 0).length };
}

export async function evaluateProject(options: { output: string; config?: ProjectConfig; model?: Model }) {
  const output = realLocation(options.output);
  // Each report has a unique directory. Never overwrite a user's model configuration.
  const directory = path.join(output, randomUUID()); fs.mkdirSync(directory, { recursive: true });
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "codechronicle-evaluation-"));
  const observations: AuditObservation[] = [];
  const results: Record<string, unknown>[] = [];
  const live = !!options.config;
  const manifest = { status: "running", mode: live ? "live-model-synthetic-benchmark" : "local-retrieval-synthetic-benchmark",
    startedAt: new Date().toISOString(), finishedAt: "", error: "" };
  let modelCalls = 0;
  try {
    for (let i = 0; i < BENCHMARK_CASES; i++) {
      const caseDir = path.join(temporary, `case-${i}`); fs.mkdirSync(caseDir);
      const root = path.join(caseDir, "source"); fs.mkdirSync(root);
      const example = await createBenchmarkFixture(root, i, options.config?.gitExe);
      const cfg: ProjectConfig = { ...(options.config ?? parseProjectConfig({ root, output: path.join(caseDir, "out"), contextChars: 14000, maxReadFiles: 6 })),
        root, output: path.join(directory, `case-${i}`), projectId: undefined, knowledgeServices: [],
        services: [{ from: "orders", to: "payments", reason: "Payment response contract and retry idempotency" }], validation: {} };
      const index = await buildProjectIndex(cfg);
      const started = performance.now();
      const context = await ragContext(index, example.query, cfg, [], { priorityFiles: [example.scope], task: "audit" });
      const elapsedMs = performance.now() - started;
      const found = example.requiredEvidence.filter((id) => context.evidence.has(id));
      const row: Record<string, unknown> = { id: example.id, kind: example.kind, sourceBaseline: hash(JSON.stringify(index.files.map((f) => [f.id, f.hash]))),
        task: taskFingerprint(cfg, true), expectedBehavior: example.expected, observedBehavior: example.actual,
        behaviorMatchesExpectation: JSON.stringify(example.expected) === JSON.stringify(example.actual),
        retrieval: { indexedFiles: index.files.length, indexedSourceChars: index.files.reduce((sum, file) => sum + file.text.length, 0),
          required: example.requiredEvidence, retrievedRequired: found, evidenceRecall: found.length / example.requiredEvidence.length,
          selectedFiles: context.files, contextChars: context.trace.contextChars, budget: cfg.contextChars, elapsedMs, strategy: context.trace.strategy,
          unavailable: context.trace.unavailable }, audit: { status: "not-run" } };
      atomicWrite(path.join(cfg.output, "evaluation-retrieval.json"), JSON.stringify(context.trace, null, 2));
      if (live) {
        const model = options.model ?? configuredModel(cfg, "audit");
        const startedAudit = performance.now();
        const audit = await auditProject(index, cfg, example.scope, example.query, async (prompt) => { modelCalls++; return model(prompt); });
        const report = JSON.parse(fs.readFileSync(path.join(audit.directory, "audit.json"), "utf8")) as { findings: AuditFinding[] };
        const matched = report.findings.some((finding) => finding.rule === example.rule && example.matchEvidence.every((id) => finding.evidence.includes(id)));
        observations.push({ expectedDefect: example.kind === "defect", matched, findingCount: report.findings.length });
        row.audit = { status: audit.status, findingCount: report.findings.length, matchedKnownDefect: example.kind === "defect" ? matched : null,
          elapsedMs: performance.now() - startedAudit, artifact: path.relative(directory, audit.directory).replace(/\\/g, "/") };
      }
      results.push(row);
      atomicWrite(path.join(directory, "results.json"), JSON.stringify(results, null, 2));
    }
    const recalls = results.map((r) => (r.retrieval as { evidenceRecall: number }).evidenceRecall);
    const report = { ...manifest, status: "completed", finishedAt: new Date().toISOString(), cases: results,
      summary: { cases: results.length, meanEvidenceRecall: recalls.reduce((a, b) => a + b, 0) / recalls.length, modelCalls,
        auditQuality: live ? scoreAudits(observations) : null, providerTokenUsage: null, providerCost: null },
      limitations: ["Built-in synthetic services, not real production projects", "Document evidence recall does not measure reasoning correctness",
        "Audit scores are rule-and-evidence proxies; unmatched findings are not confirmed false positives, and matches do not prove reasoning", "Model token usage and provider billing are not measured"] };
    atomicWrite(path.join(directory, "report.json"), JSON.stringify(report, null, 2));
    manifest.status = "completed";
    return { directory, summary: report.summary };
  } catch (e) { manifest.status = "failed"; manifest.error = (e as Error).message; throw e; }
  finally {
    manifest.finishedAt = new Date().toISOString(); atomicWrite(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    // Verify the resolved temporary path before recursive deletion; preserve all report artifacts.
    if (path.dirname(temporary) === os.tmpdir() && path.basename(temporary).startsWith("codechronicle-evaluation-") &&
      isWithin(realLocation(os.tmpdir()), realLocation(temporary)) && !isWithin(realLocation(temporary), directory)) {
      fs.rmSync(temporary, { recursive: true, force: true });
    }
  }
}

export async function evaluationMain(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, strict: true, options: { output: { type: "string" }, config: { type: "string" },
    live: { type: "boolean" }, help: { type: "boolean", short: "h" } } });
  if (values.help) {
    process.stdout.write("用法：npm run evaluate -- [--output .local/evaluations] [--live --config project.config.json]\n默认只做本地合成双服务检索与行为复现；--live主动开启配置的模型/向量服务，发送内置合成样例及所配置的任务规范。\n"); return 0;
  }
  if (values.live !== !!values.config && (values.live || values.config)) throw new Error("真实模型评估需要同时指定 --live 和 --config");
  const output = path.resolve(values.output ?? path.join(".local", "evaluations"));
  const result = await evaluateProject({ output, ...(values.live ? { config: loadProjectConfig(values.config!) } : {}) });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n"); return 0;
}

if (require.main === module) evaluationMain(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e: unknown) => {
  process.stderr.write(`评估失败：${(e as Error).message}\n`); process.exitCode = 2;
});
