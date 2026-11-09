import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { answerProject, checkedEvidence, explainProject } from "./model";
import { ragContext } from "./rag";
import { auditProject, parseAudit } from "./audit";
import { developProject } from "./review";
import { extractKnowledge, reviewKnowledge } from "./domain";
import { loadKnowledgeLedger } from "./domain-store";
import { extractExperiences } from "./experience";
import { loadExperiences } from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { createExternalSession, ExternalKnowledgeSession } from "./external/session";
import { validationEnvironment } from "./validation-env";
import { knowledgeRequest } from "./external/http";
import { hash, isWithin } from "./paths";
import type { KnowledgeRequirement, KnowledgeTask } from "./external/types";

interface State {
  ready: boolean; version: number | string; commit?: string; page: string; code: string;
  tools: string[]; paths: string[]; wrongAsset: boolean; wrongPage: boolean; windowsRefs?: boolean;
  status: number; delay: number; redirect?: string;
  onRequest?: (route: string, body: Record<string, unknown>) => void;
  requests: { route: string; body: Record<string, unknown>; authorization?: string; namespace?: string }[];
}
const wiki = (requirement: KnowledgeRequirement = "optional", task: KnowledgeTask = "ask") => ({ id: "wiki-fixture", kind: "wiki", repositories: ["root"], tasks: { [task]: requirement } });
const code = (requirement: KnowledgeRequirement = "optional", task: KnowledgeTask = "ask") => ({ id: "cg-fixture", kind: "code", repositories: ["root"], tasks: { [task]: requirement } });

async function fixture(action: (f: {
  base: string; root: string; output: string; state: State; url: string;
  config: (assets?: unknown[], options?: Record<string, unknown>, project?: Record<string, unknown>) => ReturnType<typeof parseProjectConfig>;
}) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-external-"));
  const root = path.join(base, "source"), output = path.join(base, "out"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "a.js"), "export const payment = 1;\n");
  fs.writeFileSync(path.join(root, "z.js"), "export const value = 2;\n");
  const state: State = { ready: true, version: 1, page: "# payment architecture\nOnly synthetic payment notes. This page is supplementary material.\n",
    code: "`z.js:1` export const REMOTE_FAKE = 999;", tools: ["get_info", "search", "read_page", "explore"], paths: ["wiki/payment.md"],
    wrongAsset: false, wrongPage: false, status: 200, delay: 0, requests: [] };
  const server = createServer(async (request, response) => {
    let raw = ""; for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw || "{}") as Record<string, unknown>;
    const route = request.url ?? "";
    state.requests.push({ route, body, authorization: request.headers.authorization, namespace: request.headers["x-tdai-service-id"] as string | undefined });
    state.onRequest?.(route, body);
    const send = () => {
      if (response.destroyed) return;
      if (state.redirect) { response.writeHead(302, { location: state.redirect }); response.end(); return; }
      response.statusCode = state.status; response.setHeader("content-type", "application/json");
      if (state.status !== 200) { response.end(JSON.stringify({ code: state.status, message: request.headers.authorization })); return; }
      const id = String(body.knowledge_id ?? body.wiki_id ?? ""), isWiki = id.startsWith("wiki-");
      let data: unknown;
      if (route === "/v3/tools/list") data = { knowledge_id: state.wrongAsset ? "wiki-forged" : id, type: isWiki ? "wiki" : "code-graph", status: state.ready ? "ready" : "processing",
        tools: state.tools.map((name) => ({ name })) };
      else if (route === "/v3/tools/call" && body.tool_name === "get_info") data = { [isWiki ? "wiki_id" : "code_graph_id"]: id,
        status: state.ready ? "ready" : "processing", version: state.version, ...(state.commit ? { commit_hash: state.commit } : {}) };
      else if (route === "/v3/tools/call" && ["search", "explore"].includes(body.tool_name as string)) data = { isError: false, text: state.code };
      else if (route === "/v3/wiki/search") data = { results: state.paths.map((location) => ({ path: location, title: "payment", snippet: "synthetic payment", score: 0.99 })), count: state.paths.length };
      else if (route === "/v3/wiki/page/read") data = { items: (body.refs as string[]).map((ref) => ({ ref: state.wrongPage ? "wiki/unrequested.md" : state.windowsRefs ? ref.replace(/\//g, "\\") : ref, content: state.page })) };
      else { response.statusCode = 404; response.end(JSON.stringify({ code: 404 })); return; }
      response.end(JSON.stringify({ code: 0, data }));
    };
    if (state.delay) setTimeout(send, state.delay).unref(); else send();
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const port = (server.address() as { port: number }).port, url = `http://127.0.0.1:${port}/v3`;
  const config = (assets: unknown[] = [wiki()], options: Record<string, unknown> = {}, project: Record<string, unknown> = {}) => parseProjectConfig({ root, output,
    contextChars: 20000, maxReadFiles: 2, graph: { enabled: false }, knowledgeServices: [{ id: "synthetic", type: "tencentdb-agent-memory", enabled: true,
      baseUrl: url, namespace: "synthetic-scope", assets, ...options }], ...project });
  try { await action({ base, root, output, state, url, config }); }
  finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-external-"));
    assert.ok(isWithin(fs.realpathSync(os.tmpdir()), fs.realpathSync(base))); fs.rmSync(base, { recursive: true, force: true });
  }
}

const reference = (prompt: string): string => {
  const ref = /\[(S:[a-f0-9]{32})\]/.exec(prompt)?.[1]; assert.ok(ref, "Expected a read external page in the model context"); return ref;
};
const nativeAnswer = () => { let calls = 0; return async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "synthetic native answer", evidence: ["F:root/a.js"], uncertainties: [] }); };
const sourcedAnswer = (change?: () => void) => { let calls = 0; return async (prompt: string) => {
  if (++calls === 1) return JSON.stringify({ readFiles: [] });
  const ref = reference(prompt); change?.(); return JSON.stringify({ answer: "synthetic external answer", evidence: [ref], uncertainties: [] });
}; };
function manifests(output: string) { return fs.readdirSync(path.join(output, "runs")).map((id) => JSON.parse(fs.readFileSync(path.join(output, "runs", id, "manifest.json"), "utf8"))); }

test("未安装、未配置和禁用外部服务时原生检索零请求且不初始化客户端或凭证", async () => fixture(async (f) => {
  const cfg = f.config([], { enabled: false, baseUrl: undefined, namespace: undefined, apiKeyEnv: "CC_UNUSED_ACCESS" });
  const index = await buildProjectIndex(cfg); assert.equal(f.state.requests.length, 0);
  assert.equal(createExternalSession(index, cfg, "ask"), undefined);
  const bundle = await ragContext(index, "payment", cfg); assert.equal(bundle.trace.external, undefined);
  await answerProject(index, cfg, "payment", nativeAnswer()); assert.equal(f.state.requests.length, 0);
  const native = parseProjectConfig({ root: f.root, output: f.output, contextChars: 20000 });
  await answerProject(index, native, "payment", nativeAnswer()); assert.equal(f.state.requests.length, 0);
  let created = 0;
  const session = new ExternalKnowledgeSession(index, cfg, "ask", () => { created++; throw new Error("must not initialize"); });
  await session.collect("payment", new Set(["root"]), 2000); assert.equal(created, 0);
}));

test("Wiki材料使用独立S引用，实际节选、来源、版本和摘要进入轨迹及任务快照", async () => fixture(async (f) => {
  const cfg = f.config([wiki("required")]); const index = await buildProjectIndex(cfg);
  assert.equal(f.state.requests.length, 0, "Indexing must not probe an enabled optional knowledge service");
  const bundle = await ragContext(index, "payment", cfg);
  const source = bundle.trace.external!.sources[0]!;
  assert.match(source.reference, /^S:[a-f0-9]{32}$/); assert.equal(source.asset, "wiki-fixture"); assert.equal(source.version, "1");
  assert.equal(source.provider, "tencentdb-agent-memory"); assert.equal(source.contentHash, hash(f.state.page));
  assert.ok(Date.parse(source.retrievedAt)); assert.ok(bundle.trace.contextChars <= cfg.contextChars);
  assert.deepEqual(checkedEvidence([source.reference], bundle.evidence), [source.reference]);
  assert.throws(() => checkedEvidence(["S:" + "0".repeat(32)], bundle.evidence), /未读取|不存在/);
  assert.throws(() => checkedEvidence(["K:" + "0".repeat(24) + ":1"], bundle.evidence), /未读取|不存在/);
  const answer = await answerProject(index, cfg, "payment", sourcedAnswer()); assert.match(answer, /S:/);
  const manifest = manifests(f.output).find((run) => run.status === "completed")!;
  assert.ok(manifest.external.verifiedAt); assert.equal(manifest.external.coverage[0].status, "available");
  const saved = JSON.parse(fs.readFileSync(path.join(f.output, "runs", manifest.id, "external.json"), "utf8"));
  assert.equal(saved.sources[0].excerptHash, hash(saved.sources[0].text));
  assert.equal(saved.sources[0].kind, "wiki-page"); assert.equal(saved.sources[0].contentHash, hash(f.state.page));
  assert.equal(loadKnowledgeLedger(cfg).revisions.length, 0); assert.equal(loadExperiences(cfg).revisions.length, 0);
  assert.ok(f.state.requests.every((request) => request.namespace === "synthetic-scope" && !/write|create|ingest|sync|health/.test(request.route)));
  const search = f.state.requests.find((request) => request.route.endsWith("/wiki/search"))!;
  assert.equal(search.body.hop, 0); assert.equal(search.body.minScore, 0);
  assert.ok(!JSON.stringify(f.state.requests.map((request) => request.body)).includes("export const payment"));
}));

test("腾讯Windows页面路径规范化后仍拒绝穿越、盘符和网络绝对路径", async () => fixture(async (f) => {
  f.state.paths = [String.raw`wiki\concepts\payment.md`]; f.state.windowsRefs = true;
  const cfg = f.config([wiki("required")]); const index = await buildProjectIndex(cfg);
  const bundle = await ragContext(index, "payment", cfg);
  assert.equal(bundle.trace.external!.sources[0]!.location, "wiki/concepts/payment.md");
  assert.ok(f.state.requests.some((request) => request.route.endsWith("/wiki/page/read") && (request.body.refs as string[])[0] === "wiki/concepts/payment.md"));
  for (const unsafe of [String.raw`..\payment.md`, String.raw`wiki\..\payment.md`, String.raw`C:\wiki\payment.md`, String.raw`\\host\wiki\payment.md`]) {
    f.state.paths = [unsafe]; f.state.requests = [];
    await assert.rejects(ragContext(index, "payment", cfg), /不安全的相对来源路径/);
    assert.ok(!f.state.requests.some((request) => request.route.endsWith("/wiki/page/read")));
  }
}));

test("长外部页面按预算读取相关节选，未读内容不会假装全文证据", async () => fixture(async (f) => {
  f.state.page = "irrelevant\n".repeat(5000) + "payment boundary matters\n" + "tail\n".repeat(1000);
  const cfg = f.config([wiki()], { maxContextChars: 2000 }); const index = await buildProjectIndex(cfg);
  const bundle = await ragContext(index, "payment", cfg); const source = bundle.trace.external!.sources[0]!;
  assert.equal(source.truncated, true); assert.ok(source.excerptChars < 2000); assert.ok(bundle.text.includes("payment boundary matters"));
  assert.equal(source.contentHash, hash(f.state.page)); assert.ok(bundle.trace.contextChars <= cfg.contextChars);
  assert.equal(source.excerptHash, hash(f.state.page.slice(source.startChar, source.endChar)));
}));

test("可选服务离线、超时或缺凭证时继续原生问答，覆盖缺口确定性写入结果", async () => fixture(async (f) => {
  const cfg = f.config(); const index = await buildProjectIndex(cfg);
  for (const mode of ["offline", "timeout", "credentials"]) {
    f.state.status = mode === "offline" ? 503 : 200; f.state.delay = mode === "timeout" ? 300 : 0;
    const service = cfg.knowledgeServices![0]!; service.timeoutMs = mode === "timeout" ? 100 : 5000;
    service.apiKeyEnv = mode === "credentials" ? "CC_UNSET_KNOWLEDGE_ACCESS" : undefined;
    const answer = await answerProject(index, cfg, "payment", nativeAnswer()); assert.match(answer, /外部知识覆盖缺口/);
    const latest = JSON.parse(fs.readFileSync(path.join(f.output, "latest-ask.json"), "utf8"));
    const manifest = JSON.parse(fs.readFileSync(path.join(f.output, latest.file.replace(/answer\.md$/, "manifest.json")), "utf8"));
    assert.equal(manifest.status, "completed"); assert.equal(manifest.external.coverage[0].status, "unavailable");
  }
}));

test("必需外部能力失败不调用模型、不发布结果且不覆盖已有成功答案", async () => fixture(async (f) => {
  const native = f.config([], { enabled: false }); const index = await buildProjectIndex(native);
  await answerProject(index, native, "payment", nativeAnswer()); const latest = fs.readFileSync(path.join(f.output, "latest-ask.json"), "utf8");
  const cfg = f.config([wiki("required")]); f.state.status = 503; let calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "payment", async () => { calls++; return "{}"; }), /必需外部/);
  assert.equal(calls, 0); assert.equal(fs.readFileSync(path.join(f.output, "latest-ask.json"), "utf8"), latest);
  const failed = manifests(f.output).find((run) => run.status === "failed")!;
  assert.equal(failed.external.coverage[0].requirement, "required"); assert.ok(failed.external.coverage[0].gaps.length);
}));

test("未进入上下文的可选外部材料明确记录预算缺口，服务随后离线仍能发布原生结果", async () => fixture(async (f) => {
  const cfg = f.config([wiki()], { maxContextChars: 100 }); const index = await buildProjectIndex(cfg); let calls = 0;
  const answer = await answerProject(index, cfg, "payment", async () => {
    if (++calls === 1) return JSON.stringify({ readFiles: [] }); f.state.status = 503;
    return JSON.stringify({ answer: "native evidence", evidence: ["F:root/a.js"], uncertainties: [] });
  });
  assert.match(answer, /外部材料未进入实际上下文/);
  assert.equal(manifests(f.output)[0]!.external.coverage[0].status, "budget-exceeded");
}));

test("正文里的伪造引用不能通过真实evidence数组绕过校验", async () => fixture(async (f) => {
  const cfg = f.config(); const index = await buildProjectIndex(cfg);
  for (const forged of ["F:root/forged.js", "S:" + "0".repeat(32), "X:" + "0".repeat(24) + ":1"]) {
    let calls = 0;
    await assert.rejects(() => answerProject(index, cfg, "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({
      answer: `unsupported [${forged}]`, evidence: [reference(prompt)], uncertainties: [],
    })), /正文引用/);
  }
  assert.equal(fs.existsSync(path.join(f.output, "latest-ask.json")), false);
}));

test("开发分析中的伪造引用不能出现在待澄清的已发布审查文档", async () => fixture(async (f) => {
  const cfg = f.config([wiki("optional", "develop")]); const index = await buildProjectIndex(cfg);
  const forged = "S:" + "0".repeat(32);
  const developed = await developProject(index, cfg, "payment", async () => JSON.stringify({ summary: `synthetic [${forged}]`, readFiles: [], questions: ["review needed"] }));
  assert.equal(developed.status, "failed"); assert.match(developed.error!, /正文引用了未读取/);
  assert.ok(!fs.readFileSync(path.join(developed.directory, "review.md"), "utf8").includes(forged));
}));

test("资产未ready和服务能力不支持不能用空成功响应代替检查", async () => fixture(async (f) => {
  const cfg = f.config([wiki("required")]); const index = await buildProjectIndex(cfg);
  f.state.ready = false;
  await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /未就绪/);
  assert.ok(f.state.requests.every((request) => request.route.endsWith("/tools/list") || request.body.tool_name === "get_info"));
  f.state.requests.length = 0; f.state.ready = true; f.state.tools = ["get_info", "search"];
  await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /未被服务支持/);
  assert.ok(f.state.requests.every((request) => request.route.endsWith("/tools/list") || request.body.tool_name === "get_info"));
  cfg.knowledgeServices![0]!.assets[0]!.tasks.ask = "optional";
  const answer = await answerProject(index, cfg, "payment", nativeAnswer()); assert.match(answer, /未加入可引用材料/);
}));

test("错误仓库、外部来源ID和未请求页面映射拒绝接纳", async () => fixture(async (f) => {
  const cfg = f.config(); const index = await buildProjectIndex(cfg);
  cfg.knowledgeServices![0]!.assets[0]!.repositories = ["unmapped"];
  const bundle = await ragContext(index, "payment", cfg); assert.equal(f.state.requests.length, 0);
  assert.equal(bundle.trace.external!.coverage[0]!.status, "mapping-rejected"); assert.equal(bundle.trace.external!.sources.length, 0);
  cfg.knowledgeServices![0]!.assets[0]!.repositories = ["root"]; cfg.knowledgeServices![0]!.assets[0]!.tasks.ask = "required";
  f.state.wrongAsset = true; await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /来源ID不匹配/);
  f.state.wrongAsset = false; f.state.wrongPage = true; await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /未请求/);
  f.state.wrongPage = false; f.state.paths = ["../escape.md"]; await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /不安全/);
}));

test("代码图增强在相同预算下补读本地源码，远程伪造内容不能成为F原文", async () => fixture(async (f) => {
  const cfg = f.config([code("required")], {}, { maxReadFiles: 1 }); const index = await buildProjectIndex(cfg);
  const baseline = await ragContext(index, "payment", { ...cfg, knowledgeServices: [] }); assert.ok(!baseline.evidence.has("F:root/z.js"));
  const enhanced = await ragContext(index, "payment", cfg);
  assert.ok(enhanced.evidence.has("F:root/z.js")); assert.ok(!enhanced.text.includes("REMOTE_FAKE"));
  assert.ok(enhanced.spans.some((span) => span.file === "root/z.js" && span.reason === "external-code-hint-local-read" && span.text.includes("export const value = 2")));
  assert.equal(enhanced.trace.external!.sources.length, 0); assert.ok(enhanced.trace.contextChars <= baseline.trace.budget);
  const finding = { rule: "CORRECTNESS", severity: "low", title: "test", trigger: "test", impact: "test", recommendation: "test", counterevidence: [], verification: ["check"],
    citations: [{ file: "root/z.js", startLine: 1, endLine: 1, quote: "REMOTE_FAKE" }], evidence: ["F:root/z.js"] };
  assert.throws(() => parseAudit(JSON.stringify({ summary: "test", findings: [finding], questions: [] }), index, cfg, enhanced, new Set(["root/z.js"])), /原文/);
  assert.throws(() => checkedEvidence(["F:root/forged.js"], enhanced.evidence), /未读取|不存在/);
  f.state.code = "../z.js /other/z.js C:/unmapped/z.js";
  await assert.rejects(() => ragContext(index, "payment", cfg), /缺少可核验材料/);
}));

test("代码路径前缀按显式映射补读，错误提交版本拒绝并保留同HEAD下WIP校验", async () => fixture(async (f) => {
  const git = async (...args: string[]) => { const result = await run("git", ["-C", f.root, ...args]); assert.equal(result.code, 0, result.stderr); return result.stdout.trim(); };
  await git("init", "--quiet"); await git("config", "user.name", "Fixture"); await git("config", "user.email", "fixture@example.invalid");
  await git("add", "."); await git("commit", "--quiet", "-m", "synthetic snapshot");
  const cfg = f.config([{ ...code("required"), pathPrefix: "services/payment" }]); const index = await buildProjectIndex(cfg);
  f.state.commit = "0".repeat(12); f.state.code = "`services/payment/z.js:1`";
  await assert.rejects(() => ragContext(index, "payment", cfg), /完整HEAD不匹配/);
  f.state.commit = index.repositories[0]!.head!.slice(0, 12);
  const bundle = await ragContext(index, "payment", cfg); assert.ok(bundle.evidence.has("F:root/z.js"));
  let calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "payment", async () => {
    if (++calls === 1) return JSON.stringify({ readFiles: [] });
    fs.appendFileSync(path.join(f.root, "z.js"), "// synthetic uncommitted change\n");
    return JSON.stringify({ answer: "stale", evidence: ["F:root/z.js"], uncertainties: [] });
  }), /源码已变化/);
  assert.equal(await git("rev-parse", "HEAD"), index.repositories[0]!.head);
  assert.equal(fs.existsSync(path.join(f.output, "latest-ask.json")), false);
}));

test("必需外部内容被字符或本地文件预算排除时明确失败", async () => fixture(async (f) => {
  const cfg = f.config([wiki("required")], { maxContextChars: 100 }); const index = await buildProjectIndex(cfg);
  await assert.rejects(() => answerProject(index, cfg, "payment", sourcedAnswer()), /预算不足/);
  const graph = f.config([code("required", "audit")], {}, { maxReadFiles: 1 });
  await assert.rejects(() => auditProject(index, graph, "root/a.js", "payment", async () => "{}"), /预算不足/);
  assert.equal(fs.existsSync(path.join(f.output, "latest-ask.json")), false);
}));

test("外部页面内容、版本和ready状态在任务期间变化均拒绝发布旧回答", async () => fixture(async (f) => {
  const cfg = f.config([wiki("required")]); const index = await buildProjectIndex(cfg);
  for (const change of [() => { f.state.page += "changed\n"; }, () => { f.state.version = 2; }, () => { f.state.ready = false; }]) {
    f.state.ready = true; f.state.version = 1;
    await assert.rejects(() => answerProject(index, cfg, "payment", sourcedAnswer(change)), /外部材料已变化|无法复核/);
    assert.equal(fs.existsSync(path.join(f.output, "latest-ask.json")), false);
  }
  assert.ok(manifests(f.output).every((run) => run.status === "stale"));
}));

test("代码关系结果变化及运行中移除外部配置拒绝旧结果", async () => fixture(async (f) => {
  const cfg = f.config([code("required")]); const index = await buildProjectIndex(cfg); let calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "payment", async () => {
    if (++calls === 1) return JSON.stringify({ readFiles: [] }); f.state.code += "changed";
    return JSON.stringify({ answer: "stale", evidence: ["F:root/z.js"], uncertainties: [] });
  }), /外部材料已变化|无法复核/);
  cfg.knowledgeServices![0]!.assets = f.config([wiki("required")]).knowledgeServices![0]!.assets;
  await assert.rejects(() => answerProject(index, cfg, "payment", sourcedAnswer(() => { cfg.knowledgeServices![0]!.enabled = false; })), /配置在任务期间变化/);
  assert.equal(fs.existsSync(path.join(f.output, "latest-ask.json")), false);
}));

test("每类任务的required和disabled策略独立；审查、解释和生成保存外部快照", async () => fixture(async (f) => {
  const cfg = f.config([{ ...wiki(), tasks: { ask: "disabled", audit: "required", explain: "optional", develop: "optional" } }]);
  const index = await buildProjectIndex(cfg); await answerProject(index, cfg, "payment", nativeAnswer()); assert.equal(f.state.requests.length, 0);
  const explanation = await explainProject(index, cfg, async (prompt) => JSON.stringify({ summary: "synthetic", sections: [{ title: "context", text: "synthetic", evidence: [reference(prompt)], inferred: true }], questions: [] }));
  assert.ok(fs.existsSync(path.join(path.dirname(explanation), "external.json")));
  let calls = 0;
  const audit = await auditProject(index, cfg, "root", "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ summary: "synthetic", findings: [{
    rule: "CORRECTNESS", severity: "low", title: "synthetic", trigger: "synthetic", impact: "synthetic", recommendation: "synthetic", counterevidence: [], verification: ["verify conditions"],
    citations: [{ file: "root/a.js", startLine: 1, endLine: 1, quote: "export const payment = 1;" }], evidence: ["F:root/a.js", reference(prompt)],
  }], questions: [] }));
  assert.ok(JSON.parse(fs.readFileSync(path.join(audit.directory, "manifest.json"), "utf8")).external.verifiedAt);
  calls = 0;
  const developed = await developProject(index, cfg, "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ summary: "synthetic", readFiles: [], questions: [] }) : JSON.stringify({ summary: "synthetic", questions: [], edits: [{
    file: "root/a.js", operation: "replace", search: "payment = 1", replace: "payment = 2", reason: "synthetic", evidence: ["F:root/a.js", reference(prompt)],
  }] }));
  assert.equal(developed.status, "unverified", developed.error); assert.ok(fs.existsSync(path.join(developed.directory, "external.json")));
  assert.equal(fs.readFileSync(path.join(f.root, "a.js"), "utf8"), "export const payment = 1;\n");
}));

test("最终外部复核期间源码变化不能发布已经验证的开发结果", async () => fixture(async (f) => {
  const marker = path.join(f.base, "validation-finished"); let changed = false;
  const cfg = f.config([wiki("required", "develop")], {}, { validation: { root: [{ command: process.execPath,
    args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'done')`] }] } });
  const index = await buildProjectIndex(cfg);
  f.state.onRequest = (route) => {
    if (route.endsWith("/wiki/page/read") && fs.existsSync(marker) && !changed) {
      changed = true; fs.appendFileSync(path.join(f.root, "a.js"), "// synthetic concurrent source change\n");
    }
  };
  let calls = 0;
  const developed = await developProject(index, cfg, "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ summary: "synthetic", readFiles: [], questions: [] }) : JSON.stringify({ summary: "synthetic", questions: [], edits: [{
    file: "root/a.js", operation: "replace", search: "payment = 1", replace: "payment = 2", reason: "synthetic", evidence: ["F:root/a.js", reference(prompt)],
  }] }));
  assert.ok(changed); assert.ok(developed.validation.some((result) => result.status === "pass"));
  assert.equal(developed.status, "failed"); assert.match(developed.error!, /源码已变化/);
}));

test("知识和经验提取在外部复核期间源码变化时不部分写入原生记录", async () => {
  for (const task of ["knowledge-extract", "experience-extract"] as const) await fixture(async (f) => {
    const cfg = f.config([wiki("required", task)]); const index = await buildProjectIndex(cfg);
    const artifact = path.join(f.output, "event.json"); fs.writeFileSync(artifact, "{}");
    recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "payment", outcome: "needs-verification", evidence: ["F:root/a.js"] }]);
    const event = loadEvents(cfg)[0]!; let draftReady = false, changed = false, calls = 0;
    f.state.onRequest = (route) => {
      if (route.endsWith("/wiki/page/read") && draftReady && !changed) {
        changed = true; fs.appendFileSync(path.join(f.root, "a.js"), "// synthetic concurrent source change\n");
      }
    };
    const model = async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      draftReady = true;
      return JSON.stringify({ entries: task === "knowledge-extract" ? [{ kind: "rule", title: "payment", statement: "synthetic", evidence: ["F:root/a.js"], uncertainties: [] }] : [{
        title: "payment", problem: "synthetic", conditions: ["synthetic"], solution: "synthetic", contraindications: [], repositories: ["root"], sourceEvents: [event.id], evidence: ["F:root/a.js"],
      }] });
    };
    await assert.rejects(task === "knowledge-extract" ? extractKnowledge(index, cfg, "payment", model) : extractExperiences(index, cfg, "root", "payment", model), /源码已变化/);
    assert.ok(changed); assert.equal(loadKnowledgeLedger(cfg).revisions.length, 0); assert.equal(loadExperiences(cfg).revisions.length, 0);
  });
});

test("外部材料不能直接导入为K知识或X经验，原生审核记录不被覆盖", async () => fixture(async (f) => {
  const cfg = f.config([{ ...wiki(), tasks: { "knowledge-extract": "optional", "experience-extract": "optional" } }]); const index = await buildProjectIndex(cfg);
  let calls = 0;
  await assert.rejects(() => extractKnowledge(index, cfg, "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [{
    kind: "rule", title: "external rule", statement: "must not be promoted", evidence: [reference(prompt)], uncertainties: [], decision: "accepted",
  }] })), /未读取|源码或提交/);
  const artifact = path.join(f.output, "event.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "synthetic", summary: "payment", outcome: "needs-verification", evidence: ["F:root/a.js"] }]);
  const event = loadEvents(cfg)[0]!; calls = 0;
  await assert.rejects(() => extractExperiences(index, cfg, "root", "payment", async (prompt) => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [{
    title: "external lesson", problem: "synthetic", conditions: ["synthetic"], solution: "synthetic", contraindications: [], repositories: ["root"], sourceEvents: [event.id], evidence: [reference(prompt)], decision: "accepted",
  }] })), /F\/C证据/);
  assert.equal(loadKnowledgeLedger(cfg).revisions.length, 0); assert.equal(loadExperiences(cfg).revisions.length, 0);
}));

test("开启再关闭增强保留原生知识，禁用后不再请求服务", async () => fixture(async (f) => {
  const cfg = f.config([], { enabled: false }); const index = await buildProjectIndex(cfg); let calls = 0;
  const id = (await extractKnowledge(index, cfg, "payment", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [{ kind: "rule", title: "payment boundary", statement: "synthetic boundary", evidence: ["F:root/a.js"], uncertainties: [] }] }))).created[0]!;
  await reviewKnowledge(index, cfg, { id, revision: 1, decision: "accept", note: "checked source" });
  const ledgerPath = path.join(f.output, "knowledge/domain.json"), before = fs.readFileSync(ledgerPath, "utf8");
  const enabled = f.config(); await answerProject(index, enabled, "payment", sourcedAnswer());
  const requestCount = f.state.requests.length; enabled.knowledgeServices![0]!.enabled = false; calls = 0;
  const answer = await answerProject(index, enabled, "payment", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ answer: "native lesson", evidence: [`K:${id}:2`], uncertainties: [] }));
  assert.ok(answer.includes(`K:${id}:2`)); assert.equal(f.state.requests.length, requestCount); assert.equal(fs.readFileSync(ledgerPath, "utf8"), before);
}));

test("认证仅从环境读取且不会出现在快照、错误或生成代码的验证环境中", async () => fixture(async (f) => {
  const name = "CC_SYNTHETIC_ACCESS", secret = "synthetic-secret-for-external-test", previous = process.env[name]; process.env[name] = secret;
  try {
    const cfg = f.config([wiki("required")], { apiKeyEnv: name }); const index = await buildProjectIndex(cfg);
    f.state.version = secret; f.state.page = `payment ${secret}\nBearer ${secret}\nhttps://user:password@invalid.example/page\n`;
    await answerProject(index, cfg, "payment", sourcedAnswer()); assert.ok(f.state.requests.every((request) => request.authorization === `Bearer ${secret}`));
    const manifest = manifests(f.output)[0]!, saved = fs.readFileSync(path.join(f.output, "runs", manifest.id, "external.json"), "utf8");
    assert.ok(!JSON.stringify(manifest).includes(secret)); assert.ok(!saved.includes(secret)); assert.ok(!saved.includes("user:password@"));
    assert.equal(validationEnvironment(cfg, [], { PATH: "test", [name]: secret })[name], undefined);
    assert.throws(() => validationEnvironment(cfg, [name]), /凭证/);
    f.state.status = 503;
    await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), (error: Error) => !error.message.includes(secret) && /HTTP 503/.test(error.message));
    f.state.status = 200; f.state.paths = [`wiki/${secret}.md`];
    const reads = f.state.requests.filter((request) => request.route.endsWith("/wiki/page/read")).length;
    await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), (error: Error) => !error.message.includes(secret) && /不安全的相对来源路径/.test(error.message));
    assert.equal(f.state.requests.filter((request) => request.route.endsWith("/wiki/page/read")).length, reads);
    for (const run of manifests(f.output)) {
      assert.ok(!JSON.stringify(run).includes(secret));
      assert.ok(!fs.readFileSync(path.join(f.output, "runs", run.id, "external.json"), "utf8").includes(secret));
    }
  } finally { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; }
}));

test("凭证地址、明文密钥、越界资产和无效能力配置被拒绝，响应限额和重定向不被绕过", async () => fixture(async (f) => {
  for (const options of [{ baseUrl: "https://user:password@example.invalid/v3" }, { baseUrl: "https://example.invalid/v3?token=secret" }, { apiKey: "secret" }, { headers: { Authorization: "secret" } }]) assert.throws(() => f.config([wiki()], options));
  assert.throws(() => f.config([{ ...wiki(), repositories: ["../escape"] }]));
  assert.throws(() => f.config([{ ...wiki(), capabilities: ["read"] }]));
  assert.throws(() => f.config([{ ...wiki(), tasks: { unknown: "required" } }]));
  const cfg = f.config([wiki("required")], { maxResponseBytes: 1024 }); const index = await buildProjectIndex(cfg);
  await assert.rejects(() => knowledgeRequest(cfg.knowledgeServices![0]!, "/tools/call", { knowledge_id: "wiki-unconfigured", tool_name: "search", params: { query: "payment" } }), /白名单/);
  assert.equal(f.state.requests.length, 0);
  f.state.page = "payment\n".repeat(1000);
  await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /字节预算/);
  const count = f.state.requests.length; f.state.redirect = "http://127.0.0.1:9/unconfigured";
  await assert.rejects(() => answerProject(index, cfg, "payment", nativeAnswer()), /连接失败|HTTP 302/);
  assert.equal(f.state.requests.length, count + 1);
}));
