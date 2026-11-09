import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { developProject } from "./review";
import { loadEvents, recordArtifactEvents, recordCommitEvents, eventAvailable } from "./events";
import { extractExperiences, listExperiences, reviewExperience } from "./experience";
import { acceptedExperienceContext, latestExperiences, loadExperiences, experienceValidation } from "./experience-store";
import { answerProject, explainProject } from "./model";
import { auditProject } from "./audit";
import { domainFingerprint, bindEvidence, evidenceFingerprint, knowledgeIsCurrent, type KnowledgeRevision } from "./domain-store";
import { hash } from "./paths";
import type { Model } from "./types";

async function fixture(action: (base: string, cfg: ReturnType<typeof parseProjectConfig>) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-experience-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "payment.js"), "export const minimum = 1;\n");
    await action(base, parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 16000 }));
  } finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-experience-")); fs.rmSync(base, { recursive: true, force: true }); }
}
function draft(events: string[]) {
  return { title: "payment minimum validation", problem: "payment minimum must be validated", conditions: ["root service, current payment implementation"],
    solution: "Check the lower boundary and keep validation tests", contraindications: ["Not a general accounting rule"], repositories: ["root"], sourceEvents: events, evidence: ["F:root/payment.js"] };
}
const extractor = (entries: unknown[]): Model => {
  let calls = 0; return async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries });
};

test("真实提案和验证生成独立事件；经验须审核，失败验证不能被模型伪装通过", async () => fixture(async (_base, cfg) => {
  const index = await buildProjectIndex(cfg);
  cfg.validation.root = [
    { command: process.execPath, args: ["-e", "process.exit(0)"], timeoutMs: 2000 },
    { command: process.execPath, args: ["-e", "process.exit(1)"], timeoutMs: 2000 },
  ];
  let calls = 0;
  const result = await developProject(index, cfg, "payment minimum to two", async () => ++calls === 1 ?
    JSON.stringify({ summary: "payment minimum validation", readFiles: [], questions: [] }) :
    JSON.stringify({ summary: "payment minimum validation", questions: [], edits: [{ file: "root/payment.js", operation: "replace", search: "minimum = 1", replace: "minimum = 2", reason: "payment minimum", evidence: ["F:root/payment.js"] }] }));
  assert.equal(result.status, "validation-failed", result.error);
  const events = loadEvents(cfg); assert.equal(events.filter((e) => e.kind === "proposal").length, 1); assert.equal(events.filter((e) => e.kind === "validation").length, 2);
  const pass = events.find((e) => e.outcome === "pass")!;
  // Select only the passing event. Verification must still include its sibling failure.
  const candidate = draft([pass.id]); const before = domainFingerprint(cfg);
  const created = await extractExperiences(index, cfg, "root", "validation", extractor([{ ...candidate, decision: "accepted", validation: "pass" }]));
  assert.equal(created.created.length, 1); assert.notEqual(domainFingerprint(cfg), before);
  const id = created.created[0]!;
  assert.equal(latestExperiences(loadExperiences(cfg))[0]!.decision, "candidate");
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000).evidence.length, 0);
  const accepted = await reviewExperience(index, cfg, { id, revision: 1, decision: "accept", note: "确认作为失败案例参考，尚未修复" });
  assert.equal(experienceValidation(accepted, events), "fail");
  const memory = acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000);
  assert.deepEqual(memory.evidence, [`X:${id}:2`]); assert.match(memory.text, /验证：fail/);
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["another-service"]), 4000).evidence.length, 0);
  let questionCalls = 0;
  const answer = await answerProject(index, cfg, "payment minimum", async (prompt) => {
    assert.ok(prompt.includes(`X:${id}:2`));
    return ++questionCalls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "Use the boundary validation lesson", evidence: [`X:${id}:2`], uncertainties: ["Historical validation failed"] });
  });
  assert.match(answer, /X:/);
  const duplicate = await extractExperiences(index, cfg, "root", "validation", extractor([{ ...candidate, solution: "overwrite" }]));
  assert.equal(duplicate.skipped, 1); assert.equal(latestExperiences(loadExperiences(cfg))[0]!.solution, candidate.solution);
  await assert.rejects(() => reviewExperience(index, cfg, { id, revision: 1, decision: "reject", note: "stale reviewer" }), /版本/);
  fs.appendFileSync(path.join(result.directory, "manifest.json"), " ");
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000).evidence.length, 0);
  await assert.rejects(() => reviewExperience(index, cfg, { id, revision: 2, decision: "accept", note: "reaccept" }), /过期/);
  assert.equal((await listExperiences(index, cfg, id) as any[]).length, 2);
  assert.equal(fs.readFileSync(path.join(cfg.root, "payment.js"), "utf8"), "export const minimum = 1;\n");
}));

test("经验批次证据越界不部分写入，源码变化退出上下文，修订保留历史", async () => fixture(async (_base, cfg) => {
  let index = await buildProjectIndex(cfg);
  const artifact = path.join(cfg.output, "sample.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "sample-audit", summary: "payment boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const candidate = draft([loadEvents(cfg)[0]!.id]);
  await assert.rejects(() => extractExperiences(index, cfg, "root", "payment", extractor([candidate, { ...candidate, title: "forged", sourceEvents: ["E:" + "0".repeat(32)] }])), /未读取|越界/);
  assert.equal(loadExperiences(cfg).revisions.length, 0);
  const id = (await extractExperiences(index, cfg, "root", "payment", extractor([candidate]))).created[0]!;
  await reviewExperience(index, cfg, { id, revision: 1, decision: "accept", note: "已核对适用条件" });
  fs.writeFileSync(path.join(cfg.root, "payment.js"), "export const minimum = 3;\n"); index = await buildProjectIndex(cfg);
  assert.equal(acceptedExperienceContext(index, cfg, "payment", new Set(["root"]), 4000).evidence.length, 0);
  const revised = await reviewExperience(index, cfg, { id, revision: 2, decision: "revise", note: "重新核对当前源码", draft: candidate });
  assert.equal(revised.decision, "candidate"); assert.equal(revised.revision, 3);
  await reviewExperience(index, cfg, { id, revision: 3, decision: "accept", note: "当前条件仍适用" });
  assert.equal((await listExperiences(index, cfg, id) as any[]).length, 4);
  const file = path.join(cfg.output, "knowledge/experiences.json"); fs.writeFileSync(file, "{broken");
  assert.throws(() => loadExperiences(cfg), /损坏/); assert.equal(fs.readFileSync(file, "utf8"), "{broken");
}));

test("无关提交保留历史知识；源码契约变动和旧版HEAD指纹需要复核，事件保留父DAG", async () => fixture(async (_base, cfg) => {
  const git = async (...args: string[]) => {
    const r = await run("git", ["-C", cfg.root, ...args]); assert.equal(r.code, 0, r.stderr); return r.stdout.trim();
  };
  await git("init", "--quiet"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  await git("add", "."); await git("commit", "--quiet", "-m", "payment boundary");
  let index = await buildProjectIndex(cfg); const entry = index.history.root!.entries[0]!; const ref = `C:root:${entry.sha}`;
  const historical: KnowledgeRevision = { kind: "decision", title: "payment initial boundary", statement: "initial minimum is one", applicability: "historical", evidence: [ref], uncertainties: [],
    id: "a".repeat(24), revision: 1, decision: "accepted", origin: "human", rationale: "checked commit", createdAt: new Date().toISOString(), anchors: bindEvidence(index, [ref]) };
  const legacy = { ...historical, anchors: [{ evidence: ref, fingerprint: hash(JSON.stringify([index.history.root!.head, entry])) }] };
  assert.equal(knowledgeIsCurrent(legacy, index), false);
  const current = { ...historical, applicability: "current" as const, evidence: [ref, "F:root/payment.js"], anchors: bindEvidence(index, [ref, "F:root/payment.js"]) };
  fs.writeFileSync(path.join(cfg.root, "unrelated.js"), "export const other = 1;\n"); await git("add", "."); await git("commit", "--quiet", "-m", "unrelated feature");
  index = await buildProjectIndex(cfg);
  assert.equal(knowledgeIsCurrent(historical, index), true); assert.equal(knowledgeIsCurrent(current, index), true);
  assert.equal(evidenceFingerprint(index, ref), historical.anchors[0]!.fingerprint);
  const events = loadEvents(cfg); const count = events.length; recordCommitEvents(index, cfg); assert.equal(loadEvents(cfg).length, count);
  const latest = events.find((e) => e.commit?.sha === index.history.root!.head)!; assert.deepEqual(latest.commit!.parents, [entry.sha]);
  fs.writeFileSync(path.join(cfg.root, "payment.js"), "export const minimum = 2;\n"); index = await buildProjectIndex(cfg);
  assert.equal(knowledgeIsCurrent(current, index), false); assert.equal(knowledgeIsCurrent(historical, index), true);
  const limited = { ...index, history: { root: { ...index.history.root!, entries: [] } } };
  assert.equal(knowledgeIsCurrent(historical, limited), false); assert.equal(eventAvailable(latest, limited, cfg), false);
}));

test("问答期间经验产物被修改则拒绝发布，人工记录保持可追溯", async () => fixture(async (_base, cfg) => {
  const index = await buildProjectIndex(cfg);
  const artifact = path.join(cfg.output, "record.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "sample", summary: "payment boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const id = (await extractExperiences(index, cfg, "root", "payment", extractor([draft([loadEvents(cfg)[0]!.id])]))).created[0]!;
  await reviewExperience(index, cfg, { id, revision: 1, decision: "accept", note: "人工确认条件" });
  let calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "payment boundary", async () => {
    if (++calls === 1) return JSON.stringify({ readFiles: [] });
    fs.appendFileSync(artifact, " ");
    return JSON.stringify({ answer: "stale lesson", evidence: [`X:${id}:2`], uncertainties: [] });
  }), /知识|修订/);
  assert.equal(fs.existsSync(path.join(cfg.output, "latest-ask.json")), false);
  assert.equal(loadExperiences(cfg).revisions.length, 2);
}));

test("解释、审查和代码生成遵守X引用语义；驳回的旧经验与伪造经验不能继续引用", async () => fixture(async (_base, cfg) => {
  const index = await buildProjectIndex(cfg);
  const artifact = path.join(cfg.output, "architecture-record.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "sample", summary: "payment architecture boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const candidate = { ...draft([loadEvents(cfg)[0]!.id]), title: "payment architecture boundary" };
  const id = (await extractExperiences(index, cfg, "root", "payment", extractor([candidate]))).created[0]!;
  await reviewExperience(index, cfg, { id, revision: 1, decision: "accept", note: "核对了适用条件" });
  const ref = `X:${id}:2`;
  const checkPrompt = (prompt: string) => {
    assert.match(prompt, /X:经验ID:修订号/); assert.match(prompt, /不能证明当前测试通过/); assert.match(prompt, /不能替代用户规范/); assert.ok(prompt.includes(`[${ref}]`));
  };
  const explanation = await explainProject(index, cfg, async (prompt) => {
    checkPrompt(prompt);
    return JSON.stringify({ summary: "architecture", sections: [{ title: "boundary lesson", text: "requires current conditions", evidence: ["F:root/payment.js", ref], inferred: true }], questions: [] });
  });
  assert.ok(fs.readFileSync(explanation, "utf8").includes(ref));
  const finding = { rule: "CORRECTNESS", severity: "low", title: "boundary", trigger: "invalid minimum", impact: "invalid input", recommendation: "check boundary",
    counterevidence: ["conditions require review"], verification: ["run boundary tests"], citations: [{ file: "root/payment.js", startLine: 1, endLine: 1, quote: "export const minimum = 1;" }], evidence: ["F:root/payment.js", ref] };
  let calls = 0;
  const audit = await auditProject(index, cfg, "root", "payment", async (prompt) => {
    checkPrompt(prompt); return ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ summary: "bounded review", findings: [finding], questions: [] });
  });
  assert.ok(fs.readFileSync(path.join(audit.directory, "audit.json"), "utf8").includes(ref));
  cfg.validation.root = [{ command: process.execPath, args: ["-e", "process.exit(0)"], timeoutMs: 2000 }];
  const proposal = (evidence: string[]) => ({ summary: "payment boundary", questions: [], edits: [{ file: "root/payment.js", operation: "replace", search: "minimum = 1", replace: "minimum = 2", reason: "apply checked conditions", evidence }] });
  calls = 0;
  const developed = await developProject(index, cfg, "payment boundary", async (prompt) => {
    checkPrompt(prompt); return ++calls === 1 ? JSON.stringify({ summary: "boundary", readFiles: [], questions: [] }) : JSON.stringify(proposal(["F:root/payment.js", ref]));
  });
  assert.equal(developed.status, "ready-for-review", developed.error);
  assert.ok(fs.readFileSync(path.join(developed.directory, "proposal.json"), "utf8").includes(ref));
  assert.equal(fs.readFileSync(path.join(cfg.root, "payment.js"), "utf8"), "export const minimum = 1;\n");
  await reviewExperience(index, cfg, { id, revision: 2, decision: "reject", note: "适用条件待复核" });
  calls = 0;
  const rejected = await developProject(index, cfg, "payment boundary", async () => ++calls === 1 ? JSON.stringify({ summary: "boundary", readFiles: [], questions: [] }) : JSON.stringify(proposal(["F:root/payment.js", ref])));
  assert.equal(rejected.status, "failed"); assert.match(rejected.error!, /未读取|不存在/);
  calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "payment boundary", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "forged lesson", evidence: ["X:" + "0".repeat(24) + ":2"], uncertainties: [] })), /未读取|不存在/);
}));

test("CLI可查看事件、提取经验、审核修订并回查完整历史", async () => fixture(async (base, cfg) => {
  await buildProjectIndex(cfg);
  const artifact = path.join(cfg.output, "cli-record.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "cli-sample", summary: "payment boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const candidate = draft([loadEvents(cfg)[0]!.id]);
  const adapter = path.join(base, "adapter.cjs");
  fs.writeFileSync(adapter, `let prompt='';process.stdin.setEncoding('utf8');process.stdin.on('data',s=>prompt+=s);process.stdin.on('end',()=>console.log(JSON.stringify(prompt.includes('"sourceEvents"')?{entries:[${JSON.stringify(candidate)}]}:{readFiles:[]})));`);
  const config = path.join(base, "project.local.json");
  fs.writeFileSync(config, JSON.stringify({ ...cfg, ai: { type: "command", command: process.execPath, args: [adapter], timeoutMs: 2000 } }));
  const cli = async (...args: string[]) => {
    const result = await run(process.execPath, [path.join(__dirname, "cli.js"), ...args, "--config", config]);
    assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout);
  };
  const listed = await cli("events-list", "--scope", "root"); assert.equal(listed.events.length, 1);
  const extracted = await cli("experience-extract", "--scope", "root", "--topic", "payment"); const id = extracted.created[0];
  assert.equal((await cli("experience-list"))[0].decision, "candidate");
  assert.equal((await cli("experience-review", "--id", id, "--revision", "1", "--decision", "accept", "--note", "checked")).decision, "accepted");
  const entry = path.join(base, "draft.json"); fs.writeFileSync(entry, JSON.stringify({ ...candidate, solution: "Recheck boundary conditions" }));
  assert.equal((await cli("experience-review", "--id", id, "--revision", "2", "--decision", "revise", "--note", "conditions refined", "--entry-file", entry)).decision, "candidate");
  assert.equal((await cli("experience-list", "--id", id)).length, 3);
}));
