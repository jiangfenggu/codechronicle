/**
 * 只读代码审查应用服务：校验真实行引用，绑定明确范围和 Git 变更，并复核发布来源。
 * 模型发现始终待人工验证；场景匹配不能证明测试通过或自动生成工程验收结论。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { assertIndexedBaseline, BaselineError, curatedFingerprint, fingerprint } from "./baseline";
import { domainFingerprint } from "./domain-store";
import { checkedEvidence, checkedText, jsonObject, modelInstructions, noteDroppedReads, READ_PLAN_RULES, requestReadPlan, stringList, textField, validatedModelOutput } from "./model";
import { atomicWrite, relativePath, validateOutput, withProjectLock } from "./paths";
import { taskFingerprint, taskPolicy } from "./policies";
import { ragContext } from "./rag";
import type { ContextBundle, RetrievalTrace } from "./retrieve";
import type { Model, ProjectConfig, ProjectIndex, ScenarioTaskDeclaration } from "./types";
import { focusCoverage, inScope, selectChanges } from "./changes";
import { recordArtifactEvents } from "./events";
import { createExternalSession } from "./external/session";
import { createScenarioSession } from "./scenario-session";

export const REVIEW_RULES = ["CORRECTNESS", "SECURITY", "CONTRACT", "DISTRIBUTED", "OPERABILITY", "TESTABILITY", "CONSISTENCY"] as const;
export interface AuditCitation { file: string; startLine: number; endLine: number; quote: string }
export interface AuditFinding {
  rule: typeof REVIEW_RULES[number];
  severity: "critical" | "high" | "medium" | "low";
  title: string;
  trigger: string;
  impact: string;
  recommendation: string;
  counterevidence: string[];
  verification: string[];
  citations: AuditCitation[];
  evidence: string[];
  confidence: { source: "quote-matched"; reasoning: "needs-verification"; tests: "not-run"; history: "incomplete" | "indexed-window" };
}

/** Quoting a real line is necessary evidence, not a proof of the model's causal reasoning. */
export function parseAudit(raw: string, index: ProjectIndex, cfg: ProjectConfig, context: ContextBundle,
  scopeFiles: Set<string>): { summary: string; findings: AuditFinding[]; questions: string[] } {
  const result = jsonObject(raw);
  if (!Array.isArray(result.findings) || result.findings.length > 30) throw new Error("findings 必须为最多30条审查发现");
  const findings = result.findings.map((value: unknown): AuditFinding => {
    if (!value || typeof value !== "object") throw new Error("审查发现格式无效");
    const finding = value as Record<string, unknown>;
    if (!REVIEW_RULES.includes(finding.rule as AuditFinding["rule"]) || !["critical", "high", "medium", "low"].includes(String(finding.severity))) {
      throw new Error("审查规则或严重级别无效");
    }
    const evidence = checkedEvidence(finding.evidence, context.evidence);
    if (finding.rule === "CONSISTENCY" && !cfg.policies?.review && !evidence.some((id) => id.startsWith("K:"))) {
      throw new Error("一致性发现需要操作者规范或已确认知识依据");
    }
    if (!Array.isArray(finding.citations) || !finding.citations.length || finding.citations.length > 8) throw new Error("发现需要1～8条当前源码引用");
    const citations = finding.citations.map((v: unknown): AuditCitation => {
      if (!v || typeof v !== "object") throw new Error("源码引用格式无效");
      const citation = v as Record<string, unknown>;
      const file = textField(citation.file, "file");
      const startLine = citation.startLine; const endLine = citation.endLine;
      const quote = textField(citation.quote, "quote").replace(/\r\n/g, "\n");
      if (typeof startLine !== "number" || typeof endLine !== "number" || !Number.isInteger(startLine) || !Number.isInteger(endLine) ||
        startLine < 1 || endLine < startLine || endLine - startLine >= 80 || quote.length > 8000) throw new Error("源码引用行范围无效");
      const source = index.files.find((f) => f.id === file);
      const read = context.spans.some((s) => s.file === file && s.hash === source?.hash && s.startLine <= startLine && s.endLine >= endLine);
      if (!source || !read || !evidence.includes(`F:${file}`)) throw new Error("审查引用了未读取行范围或缺少当前文件证据");
      const lines = source.text.split(/\r?\n/).slice(startLine - 1, endLine).join("\n");
      if (!lines.includes(quote)) throw new Error("审查引用的源码原文与行号不匹配");
      return { file, startLine, endLine, quote };
    });
    if (!citations.some((c) => scopeFiles.has(c.file))) throw new Error("审查发现没有引用指定范围内的源码");
    const verification = stringList(finding.verification, "verification");
    if (!verification.length) throw new Error("审查发现必须列出后续验证方法");
    return { rule: finding.rule as AuditFinding["rule"], severity: finding.severity as AuditFinding["severity"],
      title: checkedText(finding.title, "title", context.evidence), trigger: checkedText(finding.trigger, "trigger", context.evidence), impact: checkedText(finding.impact, "impact", context.evidence),
      recommendation: checkedText(finding.recommendation, "recommendation", context.evidence), counterevidence: stringList(finding.counterevidence, "counterevidence").map((item) => checkedText(item, "counterevidence", context.evidence)),
      verification: verification.map((item) => checkedText(item, "verification", context.evidence)), citations, evidence, confidence: { source: "quote-matched", reasoning: "needs-verification", tests: "not-run",
        history: context.trace.historyIncomplete.length ? "incomplete" : "indexed-window" } };
  });
  return { summary: checkedText(result.summary, "summary", context.evidence), findings, questions: stringList(result.questions, "questions").map((item) => checkedText(item, "question", context.evidence)) };
}

function coverage(index: ProjectIndex, context: Pick<ContextBundle, "spans">, ids: Set<string>) {
  const files = index.files.filter((f) => ids.has(f.id)).map((file) => {
    const ranges = context.spans.filter((s) => s.file === file.id).map((s) => [s.startLine, s.endLine] as [number, number]).sort((a, b) => a[0] - b[0]);
    let readLines = 0; let previousEnd = 0;
    for (const [start, end] of ranges) { readLines += Math.max(0, end - Math.max(start - 1, previousEnd)); previousEnd = Math.max(previousEnd, end); }
    return { file: file.id, totalLines: file.text.split(/\r?\n/).length, readLines, ranges };
  });
  return { mode: "bounded-source-review" as const, files, scopeFiles: files.length, readFiles: files.filter((f) => f.readLines).length,
    fullyReadFiles: files.filter((f) => f.readLines === f.totalLines).length, omittedSourceFiles: index.omissions.length,
    testsExecuted: false, wholeProjectCertified: false };
}

/**
 * 审查明确范围，并将真实仓库选择和可选 Git 变更选择绑定到场景会话。
 * @param index 当前源码索引。
 * @param cfg 审查规范、检索预算及治理配置。
 * @param scope 已索引仓库 ID 或文件路径前缀。
 * @param topic 审查主题。
 * @param model 文本模型适配器。
 * @param options 本地比较基准及操作者明确声明；不接收客户端自报事实。
 * @returns 独立产物目录、发现数量与待人工核验状态。
 * @throws 范围、证据、规则、基准或发布前配置变化时抛错，禁止发布陈旧发现及事件。
 */
export async function auditProject(index: ProjectIndex, cfg: ProjectConfig, scope: string, topic: string, model: Model,
  options: { base?: string; scenario?: ScenarioTaskDeclaration } = {}): Promise<{ directory: string; findings: number; status: "review-required" | "not-reviewed" }> {
  relativePath(scope);
  let scopeFiles = new Set(index.files.filter((f) => inScope(f.id, scope)).map((f) => f.id));
  if (!scopeFiles.size && options.base === undefined) throw new Error("审查范围没有已索引源码；--scope 使用知识库中的仓库ID/路径前缀");
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const changes = options.base === undefined ? undefined : await selectChanges(index, cfg, scope, options.base);
    if (changes) scopeFiles = new Set(changes.files.filter((f) => f.indexed && f.status !== "D").map((f) => f.file));
    const directory = path.join(cfg.output, "audits", randomUUID()); fs.mkdirSync(directory, { recursive: true });
    const policy = taskPolicy(cfg, "review");
    const external = createExternalSession(index, cfg, "audit");
    const query = `${scope}\n${topic}`;
    const scenario = createScenarioSession(index, cfg, "audit", query, options.scenario,
      { explicitRepositories: [scope.split("/")[0]!], changes });
    const manifest = { projectId: index.projectId, external: external?.summary(), baseline: fingerprint(index), task: taskFingerprint(cfg, true), curated: curatedFingerprint(cfg), domain: domainFingerprint(cfg),
      scope, topic, status: "running", error: "", startedAt: new Date().toISOString(), finishedAt: "", scopeFiles: [...scopeFiles], changes };
    const traces: RetrievalTrace[] = [];
    const verify = async () => {
      await external?.verify();
      await assertIndexedBaseline(index, cfg);
      if (changes && (await selectChanges(index, cfg, scope, changes.base)).fingerprint !== changes.fingerprint) {
        throw new BaselineError("Git变更范围在审查期间变化，请重新审查");
      }
      if (manifest.curated !== curatedFingerprint(cfg) || manifest.domain !== domainFingerprint(cfg) || manifest.task !== taskFingerprint(cfg, true)) {
        throw new BaselineError("规范、检索配置或人工知识在审查期间变化，请重新审查");
      }
      await scenario.verify();
      scenario.save(directory);
    };
    try {
      await assertIndexedBaseline(index, cfg);
      if (changes) atomicWrite(path.join(directory, "changes.json"), JSON.stringify(changes, null, 2));
      if (!scopeFiles.size) {
        await verify();
        const summary = changes?.files.length ? "变更仅包含删除或未索引文件，未完成代码审查。" : "指定基准与当前工作区间没有可审查的索引文件变化。";
        const report = { summary, findings: [], questions: [summary], assessment: "not-reviewed", changes,
          coverage: coverage(index, { spans: [] }, scopeFiles), reviewPolicy: policy.fingerprint };
        atomicWrite(path.join(directory, "audit.json"), JSON.stringify(report, null, 2));
        atomicWrite(path.join(directory, "retrieval.json"), "[]");
        atomicWrite(path.join(directory, "review.md"), `# 变更审查未执行\n\n${summary}\n\n基准：${changes?.base}\n\n未调用模型；未运行测试；不能作为质量通过依据。详细缺口见 changes.json。\n`);
        manifest.status = "not-reviewed";
        return { directory, findings: 0, status: "not-reviewed" };
      }
      const retrievalOptions = { priorityFiles: [...scopeFiles], task: "audit" as const, externalSession: external, scenarioSession: scenario };
      const first = await ragContext(index, query, cfg, changes?.focusReads ?? [], retrievalOptions); traces.push(first.trace);
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify(traces, null, 2));
      if (!first.files.some((id) => scopeFiles.has(id))) throw new Error("预算不足以读取指定范围源码，请缩小范围或增加上下文预算");
      const instructions = `${modelInstructions(cfg)}\n审查规范（操作者配置）：\n${policy.content}\n` +
        `只审查当前基线中 ${scope} 范围；关联文件作为支持材料。审查主题：${topic}\n` +
        (changes ? `变更比较：${changes.base} → 当前工作区；仅对变更的当前文件提出发现。变更清单（受截断）：\n${JSON.stringify(changes.files).slice(0, 4000)}\n` +
          "没有提供旧版原文，不得声称已核对删除逻辑或完整版本差异。\n" : "");
      const plan = await requestReadPlan(model, cfg, index, instructions +
        `先找潜在风险与缺失调用方/契约/测试，返回 {"readFiles":[],"keywords":[]}，最多一次补读。${READ_PLAN_RULES}不修改代码、不执行命令。\n` + first.text);
      const combinedReads = [...plan.reads, ...(changes?.focusReads ?? [])].slice(0, cfg.maxReadFiles);
      const context = await ragContext(index, query, cfg, combinedReads, { ...retrievalOptions, searchTerms: plan.keywords }); traces.push(context.trace);
      noteDroppedReads(context.trace, plan.dropped);
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify(traces, null, 2));
      if (!context.files.some((id) => scopeFiles.has(id))) throw new Error("补读耗尽范围内源码预算，请缩小审查范围或减少补读");
      const result = await validatedModelOutput(model, cfg, instructions +
        '返回 {"summary":"有界审查说明","findings":[{"rule":"CORRECTNESS|SECURITY|CONTRACT|DISTRIBUTED|OPERABILITY|TESTABILITY|CONSISTENCY",' +
        '"severity":"critical|high|medium|low","title":"具体问题","trigger":"触发条件","impact":"可观察影响",' +
        '"recommendation":"建议修复","counterevidence":["已检查的反证或缺少的保护信息"],"verification":["如何复现或验证"],' +
        '"citations":[{"file":"真实文件ID","startLine":1,"endLine":1,"quote":"这些行中的精确原文"}],"evidence":["F:..."]}],' +
        '"questions":["证据不足的问题"]}。最多30条。每条必须有指定范围内的当前源码证据。无充分证据放questions。' +
        '禁止自评置信度和声称已执行测试；不得因未发现问题断言通过。\n' + context.text, (output) => parseAudit(output, index, cfg, context, scopeFiles));
      result.questions = [...new Set([...result.questions, ...context.trace.unavailable.filter((note) => note.startsWith("外部"))])];
      await verify();
      const report = { ...result, external: external?.summary(), coverage: coverage(index, context, scopeFiles), assessment: "review-required", reviewPolicy: policy.fingerprint,
        ...(changes ? { changes, prioritizedRangeCoverage: focusCoverage(changes, context.spans) } : {}) };
      atomicWrite(path.join(directory, "audit.json"), JSON.stringify(report, null, 2));
      recordArtifactEvents(cfg, path.join(directory, "audit.json"), result.findings.map((finding, i) => ({
        kind: "audit", repositories: [...new Set(finding.citations.map((c) => c.file.slice(0, c.file.indexOf("/"))))],
        source: `${path.basename(directory)}:finding:${i}`, summary: `${finding.title}\n${finding.trigger}\n${finding.recommendation}`.slice(0, 800),
        outcome: "quote-matched-needs-verification", evidence: finding.evidence,
      })));
      atomicWrite(path.join(directory, "review.md"), ["# 当前代码审查（待验证）", "", `范围：${scope}`, `基线：${manifest.baseline}`, "",
        result.summary, "", "引用已核对原文；因果推断与影响仍待验证。本流程未运行测试；没有发现不代表审查通过。", "",
        ...(changes ? [`变更基准：${changes.base} → 当前工作区（含未提交与未跟踪的索引文本）。`,
          `未审查变更：${changes.files.filter((f) => !f.indexed).length}；排除路径：${changes.excludedPaths}。删除原文与旧版本逻辑未读取。`, ""] : []),
        `覆盖：${report.coverage.readFiles}/${report.coverage.scopeFiles} 个范围内文件有片段进入最终上下文；${report.coverage.fullyReadFiles} 个全文已读取。`, "",
        ...result.findings.flatMap((f) => [`## [${f.severity}] ${f.rule}: ${f.title}`, "", `触发：${f.trigger}`, `影响：${f.impact}`,
          `建议：${f.recommendation}`, "证据强度：原文已匹配，推断待验证，未运行测试。", "", ...f.citations.map((c) => `- ${c.file}:L${c.startLine}-L${c.endLine}\n\n\`\`\`text\n${c.quote}\n\`\`\``), "",
          "反证与限制：", "", ...f.counterevidence.map((c) => `- ${c}`), "", "验证方法：", "", ...f.verification.map((v) => `- ${v}`), ""]),
        "## 待补充证据", "", ...result.questions.map((q) => `- ${q}`), "", "完整覆盖、规范指纹和检索轨迹见 audit.json、manifest.json 与 retrieval.json。", ""].join("\n"));
      manifest.status = "completed";
      return { directory, findings: result.findings.length, status: "review-required" };
    } catch (e) { manifest.status = e instanceof BaselineError ? "stale" : "failed"; manifest.error = (e as Error).message; throw e; }
    finally {
      scenario.save(directory);
      manifest.external = external?.summary();
      external?.save(directory);
      manifest.finishedAt = new Date().toISOString();
      atomicWrite(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    }
  });
}
