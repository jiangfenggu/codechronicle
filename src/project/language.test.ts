/** 多语言通用能力与真实混合仓库回归，不调用外部模型，不将文本支持当成语义解析。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { Git } from "../git";
import { run } from "../exec";
import { identifyFileLanguage, fileLanguageCapabilities, JAVA_CONFLICT_PROVIDER_ID, LANGUAGE_REGISTRY_VERSION } from "../languages/registry";
import { inspectConflictLanguage } from "../languages/conflict-providers";
import { classifyConflict, fileTypeOf } from "../resolve/classify";
import { runAllGates } from "../resolve/gates";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { buildCodeGraph, GRAPH_VERSION, projectGraph } from "./graph";
import { inspectProjectLanguages } from "./language-inspect";
import { projectMain } from "./cli";
import { bindEvidence, acceptedKnowledgeContext, knowledgeId, loadKnowledgeLedger, saveKnowledgeLedger,
  type KnowledgeRevision } from "./domain-store";
import { bindExperience, acceptedExperienceContext, experienceId, loadExperiences, saveExperiences,
  type ExperienceRevision } from "./experience-store";
import { loadEvents } from "./events";
import { projectIdentity } from "./identity";
import { developProject } from "./review";
import { hash } from "./paths";
import { parseScenarioRule } from "./scenario-rules";
import { applyMemoryMaintenance } from "./memory-apply";
import { planMemoryMaintenance, reviewMemoryMaintenance } from "./memory-maintenance";
import type { ProjectConfig, ProjectIndex } from "./types";

const SOURCES: Record<string, string> = {
  "src/main.ts": 'import { boundary } from "./helper"; export function check() { return boundary(); }\n',
  "src/helper.ts": "export function boundary() { return 1; }\n",
  "src/main.java": "class Boundary { int check() { return 1; } }\n",
  "src/main.py": "def boundary():\n    return 1\n",
  "src/main.go": "package boundary\nfunc Check() int { return 1 }\n",
  "src/main.cpp": "int boundary() { return 1; }\n",
  "src/main.cs": "class Boundary { public int Check() { return 1; } }\n",
  "src/main.rs": "pub fn boundary() -> i32 { 1 }\n",
  "src/custom.xyz": "custom boundary => 1\n",
};

/** 每个夹具只写自己的临时目录，结束前核对绝对边界后删除。 */
async function fixture(action: (cfg: ProjectConfig, directory: string) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "polyglot-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    for (const [file, body] of Object.entries(SOURCES)) {
      const target = path.join(root, file); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, body);
    }
    const cfg = parseProjectConfig({ root, output: path.join(directory, "out"),
      memoryGovernance: { maintenance: { enabled: true } } });
    await action(cfg, directory);
  } finally {
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("polyglot-")); fs.rmSync(directory, { recursive: true, force: true });
  }
}

/** 用现有 Git 封装创建两份真实混合语言提交，便于检验所有文件的 C/E 来源。 */
async function indexedHistory(cfg: ProjectConfig): Promise<ProjectIndex> {
  const git = new Git(cfg.gitExe, 30000);
  await git.raw(cfg.root, ["-c", "init.templateDir=", "init", "--quiet"]);
  await git.raw(cfg.root, ["config", "user.name", "Polyglot Fixture"]);
  await git.raw(cfg.root, ["config", "user.email", "fixture@example.invalid"]);
  await git.raw(cfg.root, ["config", "core.autocrlf", "false"]);
  await git.raw(cfg.root, ["config", "core.hooksPath", path.join(cfg.root, ".git", "disabled-hooks")]);
  await git.raw(cfg.root, ["add", "--all", "--", "."]);
  await git.raw(cfg.root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "mixed-language source baseline"]);
  for (const file of Object.keys(SOURCES)) fs.appendFileSync(path.join(cfg.root, file), "\n");
  await git.raw(cfg.root, ["add", "--all", "--", "."]);
  await git.raw(cfg.root, ["-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "format source baseline"]);
  return buildProjectIndex(cfg);
}

test("language registry: file identities include ESM/CJS, multiple ecosystems and conservative ambiguity", () => {
  for (const [file, id] of [["src/api.py", "python"], ["A.JAVA", "java"], ["main.go", "go"], ["main.cpp", "cpp"],
    ["main.cs", "csharp"], ["main.rs", "rust"], ["main.mts", "typescript"], ["main.cts", "typescript"],
    ["main.cjs", "javascript"], ["main.tsx", "tsx"], ["main.kt", "kotlin"], ["main.dart", "dart"], ["build.ps1", "powershell"]]) {
    assert.equal(identifyFileLanguage(file!).id, id);
    assert.equal(fileLanguageCapabilities(file!).validation, "explicit-commands-only");
  }
  assert.equal(identifyFileLanguage("main.h").ambiguous, true);
  assert.equal(identifyFileLanguage("main.m").ambiguous, true);
  assert.equal(identifyFileLanguage("main.xyz").recognized, false);
  assert.equal(identifyFileLanguage("Dockerfile").id, "dockerfile");
  for (const raw of [null, "", "src/", "main\u0000.java"]) assert.throws(() => identifyFileLanguage(raw as string));
});

test("language conflict provider: actual file identity prevents Java checks on other languages or spoofed classification", () => {
  const sides = { base: "class Boundary { int check() { return 1; } }\n",
    remote: "class Boundary { int check() { return 1; } }\n", local: "class Boundary { int check() { return 1; } }\n" };
  const java = inspectConflictLanguage("Boundary.java", sides, sides.base);
  assert.equal(java.providerId, JAVA_CONFLICT_PROVIDER_ID); assert.equal(java.status, "checked"); assert.equal(java.checks!.pass, true);
  assert.equal(inspectConflictLanguage("Boundary.java", sides, "class Boundary {\n").checks!.pass, false);
  for (const file of ["main.ts", "main.js", "main.py", "main.go", "main.cpp", "main.cs", "main.rs", "main.m", "custom.xyz"]) {
    const result = inspectConflictLanguage(file, sides, "}} arbitrary non-Java text\n");
    assert.equal(result.status, "semantic-unsupported"); assert.equal(result.checks, null); assert.equal(result.providerId, null);
    const classification = classifyConflict({ ...sides, file, source: "index-stage" });
    if (file.endsWith(".xyz")) assert.equal(classification.cls, "F-unparsable");
    else { assert.equal(classification.layer, 5); assert.equal(fileTypeOf(file), "code"); }
    const gates = runAllGates({ ...classification, fileType: "java" }, sides, sides.base, "high");
    assert.equal(gates.g5Ast, undefined); assert.equal(gates.g5Language!.status, "semantic-unsupported"); assert.equal(gates.pass, false);
  }
  assert.throws(() => inspectConflictLanguage("Boundary.java", { ...sides, base: "x".repeat(512 * 1024 + 1) }, sides.base), /512/);
});

test("language graph: mixed files preserve JS/TS binding and report actual unsupported providers with source fingerprints", async () => fixture(async cfg => {
  const index = await buildProjectIndex(cfg), graph = buildCodeGraph(index, cfg);
  assert.ok(GRAPH_VERSION.includes(LANGUAGE_REGISTRY_VERSION)); assert.equal(graph.providers.length, 1);
  assert.equal(graph.coverage.supportedFiles, 2); assert.equal(graph.coverage.unsupportedFiles.length, 7);
  assert.ok(graph.edges.some(edge => edge.kind === "calls"));
  assert.ok(graph.nodes.every(node => node.file.endsWith(".ts")));
  assert.ok(graph.fileCapabilities.every(file => file.contentHash === index.files.find(source => source.id === file.fileId)!.hash));
  assert.ok(graph.fileCapabilities.filter(file => !file.fileId.endsWith(".ts")).every(file => file.status === "semantic-unsupported" && file.providerId === null));
  const source = index.files.find(file => file.path.endsWith(".py"))!;
  const spoofed = { ...index, files: index.files.map(file => file.id === source.id ? { ...file, language: "TypeScript" } : file) };
  assert.equal(buildCodeGraph(spoofed, cfg).fileCapabilities.find(file => file.fileId === source.id)!.status, "semantic-unsupported");
  const limited = buildCodeGraph(index, { ...cfg, graph: { ...cfg.graph!, maxFiles: 1 } });
  assert.equal(limited.fileCapabilities.filter(file => file.status === "budget-excluded").length, 1);
  const disabled = buildCodeGraph(index, { ...cfg, graph: { ...cfg.graph!, enabled: false } });
  assert.equal(disabled.nodes.length, 0); assert.equal(disabled.fileCapabilities.filter(file => file.status === "disabled").length, 2);
  const broken = { ...index, files: index.files.map(file => file.path.endsWith("main.ts") ? { ...file, text: "export function broken( {", hash: hash("export function broken( {") } : file) };
  assert.equal(buildCodeGraph(broken, cfg).fileCapabilities.find(file => file.fileId.endsWith("main.ts"))!.status, "parse-error");
  for (const extension of ["TS", "JS", "mts", "cts", "mjs", "cjs", "tsx", "jsx"]) {
    const variant = { ...index, files: index.files.map(file => file.path.endsWith("main.ts")
      ? { ...file, id: `root/src/main.${extension}`, path: `src/main.${extension}` } : file) };
    const analyzed = buildCodeGraph(variant, cfg);
    assert.equal(analyzed.fileCapabilities.find(file => file.fileId === `root/src/main.${extension}`)!.status, "analyzed");
    assert.ok(analyzed.edges.some(edge => edge.kind === "calls" && edge.file === `root/src/main.${extension}`));
  }
}));

test("language graph cache: missing or forged provider/file coverage and old versions rebuild safely", async () => fixture(async cfg => {
  const index = await buildProjectIndex(cfg), graph = projectGraph(index, cfg), file = path.join(cfg.output, "graph/code-graph.json");
  const unsupported = index.files.find(source => source.path.endsWith("main.py"))!;
  const forgedNode = { ...graph.nodes[0]!, file: unsupported.id, hash: unsupported.hash,
    startLine: 1, endLine: unsupported.text.split(/\r?\n/).length };
  for (const corrupt of [{ ...graph, providers: [] }, { ...graph, fileCapabilities: [] },
    { ...graph, fileCapabilities: graph.fileCapabilities.map(item => ({ ...item, status: "analyzed" })) },
    { ...graph, nodes: [forgedNode, ...graph.nodes.slice(1)] },
    { ...graph, edges: graph.edges.map(edge => ({ ...edge, column: 1000000 })) },
    { ...graph, parser: "typescript-old-version" }, { ...graph, providers: [{ id: "injected-provider", version: "1" }] }]) {
    fs.writeFileSync(file, JSON.stringify(corrupt)); assert.deepEqual(projectGraph(index, cfg), graph);
  }
}));

test("language inspection CLI: read-only capabilities report leaves index, graph, ledgers and events unchanged", async () => fixture(async (cfg, directory) => {
  const index = await buildProjectIndex(cfg);
  const report = inspectProjectLanguages(index, cfg);
  assert.equal(report.validation[0]!.status, "unverified"); assert.equal(report.validation[0]!.toolAvailability, "not-probed");
  const configured = inspectProjectLanguages(index, { ...cfg, validation: { root: [{ command: "must-not-execute", args: [], timeoutMs: 1000 }] } });
  assert.equal(configured.validation[0]!.status, "configured-not-run");
  const configFile = path.join(directory, "project.json");
  fs.writeFileSync(configFile, JSON.stringify({ root: cfg.root, output: cfg.output }));
  const snapshot = () => ["index.json", "knowledge/project-identity.json", "knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json", "graph/code-graph.json"].map(name => {
    const file = path.join(cfg.output, name); return fs.existsSync(file) ? fs.readFileSync(file).toString("base64") : null;
  });
  const before = snapshot();
  const result = await run(process.execPath, [path.join(__dirname, "cli.js"), "language-inspect", "--config", configFile]);
  assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).files.length, Object.keys(SOURCES).length);
  assert.deepEqual(snapshot(), before);
  await assert.rejects(projectMain(["language-inspect", "--config", "missing.json", "--scope", "root"]), /只接受/);
}));

/** 为每种实际源码绑定已审核 K/X；来源事件来自夹具的真实混合语言 Git 提交。 */
async function seedMixedMemories(cfg: ProjectConfig) {
  const index = await indexedHistory(cfg);
  assert.equal(index.history.root!.entries.length, 2);
  assert.ok(Object.keys(SOURCES).every(file => index.history.root!.entries[0]!.files.some(change => change.path === file)));
  const event = loadEvents(cfg).find(item => item.kind === "commit")!; assert.ok(event);
  const scenarioRule = parseScenarioRule({ version: 1, mode: "scope-only" });
  const knowledge: KnowledgeRevision[] = [], experiences: ExperienceRevision[] = [];
  for (const file of index.files) {
    const evidence = [`F:${file.id}`];
    const draft = { kind: "rule" as const, title: `polyglot boundary ${file.path}`, statement: `polyglot boundary rule for ${file.path}`,
      evidence, uncertainties: [], lifecycle: "active" as const, scenarioRule };
    knowledge.push({ ...draft, id: knowledgeId(draft), revision: 1, origin: "human", decision: "accepted", rationale: "fixture reviewed",
      createdAt: "2026-11-04T00:00:00.000Z", anchors: bindEvidence(index, evidence) });
    const experience = { title: `polyglot boundary ${file.path}`, problem: `polyglot boundary ${file.path}`, conditions: ["same repository"],
      solution: "inspect the actual source", contraindications: ["unrelated source"], repositories: ["root"], sourceEvents: [event.id],
      evidence, lifecycle: "active" as const, scenarioRule };
    experiences.push({ ...experience, id: experienceId(experience), revision: 1, project: projectIdentity(cfg), origin: "human", decision: "accepted",
      rationale: "fixture reviewed", createdAt: "2026-11-04T00:00:00.000Z", ...bindExperience(experience, index, cfg) });
  }
  saveKnowledgeLedger(cfg, { version: 2, revisions: knowledge, appliedOperations: [] });
  saveExperiences(cfg, { version: 2, revisions: experiences, appliedOperations: [] });
  return { index, knowledge, experiences };
}

test("all-language Git/F/C/E/K/X: real mixed commits and evidence gates share one pipeline; source changes invalidate only related bodies", async () => fixture(async cfg => {
  const seeded = await seedMixedMemories(cfg);
  let index = seeded.index;
  const { knowledge, experiences } = seeded;
  assert.equal(acceptedKnowledgeContext(index, cfg, "polyglot boundary", 20000).evidence.length, index.files.length);
  assert.equal(acceptedExperienceContext(index, cfg, "polyglot boundary", new Set(["root"]), 20000).evidence.length, 8);
  for (const entry of experiences) {
    assert.ok(acceptedExperienceContext(index, cfg, entry.title, new Set(["root"]), 20000).evidence.includes(`X:${entry.id}:1`));
  }
  fs.appendFileSync(path.join(cfg.root, "src/main.py"), "# source changed\n");
  index = await buildProjectIndex(cfg);
  const changedK = knowledge.find(item => item.evidence[0]!.endsWith("main.py"))!;
  const changedX = experiences.find(item => item.evidence[0]!.endsWith("main.py"))!;
  assert.ok(!acceptedKnowledgeContext(index, cfg, "polyglot boundary", 20000).evidence.includes(`K:${changedK.id}:1`));
  assert.ok(!acceptedExperienceContext(index, cfg, "polyglot boundary", new Set(["root"]), 20000).evidence.includes(`X:${changedX.id}:1`));
  assert.deepEqual(loadKnowledgeLedger(cfg).revisions, knowledge); assert.deepEqual(loadExperiences(cfg).revisions, experiences);
}));

for (const kind of ["knowledge", "experience"] as const) {
  test(`all-language D ${kind}: archive, exact retry and restore preserve decisions, evidence and history`, async () => fixture(async cfg => {
    const { index, knowledge, experiences } = await seedMixedMemories(cfg);
    const entries = kind === "knowledge" ? knowledge : experiences;
    const events = fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json"));
    const read = () => kind === "knowledge" ? loadKnowledgeLedger(cfg) : loadExperiences(cfg);
    for (const entry of entries) {
      for (const action of ["archive", "restore"] as const) {
        const view = (await planMemoryMaintenance(index, cfg, { kind, action, id: entry.id })).proposals[0]!;
        const approved = await reviewMemoryMaintenance(index, cfg, { id: view.proposal.id, revision: view.latest.revision,
          planHash: view.latest.planHash, decision: "accept", note: "核对混合语言来源、决定与生命周期" });
        const input = { kind, id: approved.proposal.id, revision: approved.latest.revision, planHash: approved.latest.planHash,
          approvalHash: approved.proposal.reviews.at(-1)!.approvalHash, operationId: hash(`${kind}:${entry.id}:${action}`).slice(0, 32) };
        const applied = await applyMemoryMaintenance(index, cfg, input);
        assert.equal(applied.status, "applied");
        const beforeRetry = read();
        assert.equal((await applyMemoryMaintenance(index, cfg, input)).replayed, true);
        assert.deepEqual(read(), beforeRetry);
        const latest = read().revisions.filter(item => item.id === entry.id).at(-1)!;
        assert.equal(latest.decision, entry.decision);
        assert.equal(latest.lifecycle, action === "archive" ? "archived" : "active");
        assert.deepEqual(latest.anchors, entry.anchors); assert.deepEqual(latest.evidence, entry.evidence);
      }
    }
    assert.deepEqual(read().revisions.slice(0, entries.length), entries);
    assert.equal(read().appliedOperations!.length, entries.length * 2);
    assert.deepEqual(fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json")), events);
  }));
}

test("validation tool unavailable: non-Java proposal remains unverified and does not trigger model repair", async () => fixture(async cfg => {
  cfg.validation = { root: ["missing-polyglot-compiler.exe", "missing-polyglot-compiler.cmd"].map(name => ({
    command: path.join(cfg.root, name), args: [], timeoutMs: 1000 })) };
  cfg.maxRepairAttempts = 2;
  const index = await buildProjectIndex(cfg); let calls = 0;
  const result = await developProject(index, cfg, "add Python boundary note", async () => ++calls === 1 ? JSON.stringify({
    summary: "inspect Python boundary", questions: [], readFiles: [{ id: "root/src/main.py" }] })
    : JSON.stringify({ summary: "add a reviewed Python source note", questions: [], edits: [{ file: "root/src/main.py", operation: "replace",
      reason: "document source boundary", evidence: ["F:root/src/main.py"], search: "return 1", replace: "return 1 # reviewed boundary" }] }));
  assert.equal(result.status, "unverified", result.error); assert.equal(calls, 2);
  assert.equal(result.validation.length, 2); assert.ok(result.validation.every(command => command.status === "tool-unavailable"));
  assert.equal(fs.readFileSync(path.join(cfg.root, "src/main.py"), "utf8"), SOURCES["src/main.py"]);
}));

test("Windows batch validation: available wrapper checks the non-Java snapshot; genuine nonzero exit remains a failure", {
  skip: process.platform !== "win32",
}, async () => fixture(async cfg => {
  const file = path.join(cfg.root, "verify-polyglot.cmd");
  cfg.validation = { root: [{ command: "./verify-polyglot.cmd", args: [], timeoutMs: 10000 }] };
  for (const pass of [true, false]) {
    fs.writeFileSync(file, pass ? `@echo off\r\n"${process.execPath}" -e "require('node:assert/strict').ok(require('node:fs').readFileSync('src/main.py','utf8').includes('# reviewed boundary'))"\r\n`
      : "@exit /b 7\r\n");
    const index = await buildProjectIndex(cfg); let calls = 0;
    const result = await developProject(index, cfg, "add Python boundary note", async () => ++calls === 1 ? JSON.stringify({
      summary: "inspect Python boundary", questions: [], readFiles: [{ id: "root/src/main.py" }] })
      : JSON.stringify({ summary: "reviewed Python boundary", questions: [], edits: [{ file: "root/src/main.py", operation: "replace",
        search: "return 1", replace: "return 1 # reviewed boundary", reason: "document boundary", evidence: ["F:root/src/main.py"] }] }));
    assert.equal(result.status, pass ? "ready-for-review" : "validation-failed", result.error);
    assert.equal(result.validation[0]!.status, pass ? "pass" : "fail");
    assert.equal(calls, 2); assert.equal(fs.readFileSync(path.join(cfg.root, "src/main.py"), "utf8"), SOURCES["src/main.py"]);
  }
}));
