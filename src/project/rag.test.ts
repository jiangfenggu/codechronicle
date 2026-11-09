import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { ragContext } from "./rag";
import { embedTexts } from "./embeddings";
import { auditProject, parseAudit } from "./audit";
import { answerProject } from "./model";
import { refreshKnowledgeStatus } from "./knowledge";
import type { ProjectIndex } from "./types";

function fixture(files: Record<string, string> = { "main.js": "export const value = 1;\n" }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "rag-knowledge-"));
  const root = path.join(base, "source"); fs.mkdirSync(root);
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(root, name), text);
  return { base, root, cfg: parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 16000 }), cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("rag-knowledge-"));
    fs.rmSync(base, { recursive: true, force: true });
  } };
}

async function server(handler: http.RequestListener, action: (url: string) => Promise<void>) {
  const service = http.createServer(handler);
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  try { await action(`http://127.0.0.1:${(service.address() as AddressInfo).port}/v1`); }
  finally { service.closeAllConnections(); await new Promise<void>((resolve) => service.close(() => resolve())); }
}

test("BM25召回长文件后部的中英文标识符，准确记录行范围与预算", async () => {
  const lines = Array.from({ length: 750 }, (_, i) => `// unrelated filler row ${i}`);
  lines[680] = "export function refundTransaction() { /* 订单退款约束 */ return false; }";
  const f = fixture({ "long.ts": lines.join("\n"), "other.py": "def unrelated(): pass\n" });
  try {
    f.cfg.maxReadFiles = 1;
    const index = await buildProjectIndex(f.cfg);
    const context = await ragContext(index, "refundTransaction 订单退款", f.cfg);
    assert.ok(context.text.includes(lines[680]!));
    assert.ok(context.spans.some((s) => s.startLine <= 681 && s.endLine >= 681));
    assert.deepEqual(context.files, ["root/long.ts"]);
    assert.equal(context.text.length, context.trace.contextChars);
    assert.ok(context.text.length <= f.cfg.contextChars);
    const read = await ragContext(index, "other", f.cfg, [{ id: "root/long.ts", startLine: 681, endLine: 681 }]);
    assert.ok(read.spans.some((s) => s.startLine === 681 && s.endLine === 681 && s.reason === "explicit-read"));
    assert.ok(!read.evidence.has("F:root/other.py"));
  } finally { f.cleanup(); }
});

test("片段预算、超长行和索引省略均记录，地图不冒充已读证据", async () => {
  const f = fixture({ "a.js": "x".repeat(9000), "b.js": "export const good = true;\n", "c.js": "export const other = false;\n" });
  try {
    f.cfg.maxReadFiles = 1; f.cfg.rag = { maxChunks: 1 };
    const context = await ragContext(await buildProjectIndex(f.cfg), "good", f.cfg);
    assert.equal(context.trace.oversizedLines, 1);
    assert.ok(context.trace.unavailable.some((s) => s.includes("8000")));
    assert.ok(context.trace.unavailable.some((s) => s.includes("candidate limit")));
    assert.ok(!context.evidence.has("F:root/a.js"));
    assert.ok(!context.evidence.has("F:root/c.js"));
  } finally { f.cleanup(); }
});

test("声明服务关系只作一跳补充线索，错误仓库ID拒绝，未宣称运行时调用图", async () => {
  const f = fixture();
  try {
    const original = await buildProjectIndex(f.cfg); const source = original.files[0]!;
    const index: ProjectIndex = { ...original, repositories: ["orders", "payments", "ledger"].map((id) => ({ ...original.repositories[0]!, id })),
      files: ["orders", "payments", "ledger"].map((repo) => ({ ...source, id: `${repo}/main.js`, repo })), history: {} };
    f.cfg.services = [{ from: "orders", to: "payments", reason: "declared payment contract" }, { from: "payments", to: "ledger", reason: "ledger contract" }];
    const context = await ragContext(index, "orders", f.cfg, [], { priorityFiles: ["orders/main.js"] });
    assert.deepEqual(context.trace.serviceHints, [f.cfg.services[0]]);
    assert.ok(context.trace.selected.some((s) => s.file === "payments/main.js"));
    f.cfg.services.push({ from: "orders", to: "missing", reason: "invalid" });
    await assert.rejects(() => ragContext(index, "orders", f.cfg), /未索引的仓库ID/);
  } finally { f.cleanup(); }
});

test("可选向量召回语义相关源码，按index解析乱序响应；同内容复用缓存", async () => {
  const f = fixture({ "a.js": "export const inventory = true;", "z.js": "export function reimburse() { return true; }" });
  let requests = 0;
  try {
    await server((req, res) => {
      let body = ""; req.on("data", (part) => { body += part; }); req.on("end", () => {
        requests++; assert.ok(["/v1/embeddings", "/v2/embeddings"].includes(req.url!));
        const inputs = (JSON.parse(body) as { input: string[] }).input;
        res.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: text.includes("reimburse") || text === "退款" ? [1, 0] : [0, 1] })).reverse() }));
      });
    }, async (baseUrl) => {
      f.cfg.rag = { maxChunks: 20, embedding: { baseUrl, model: "semantic-test", timeoutMs: 2000 } };
      const index = await buildProjectIndex(f.cfg);
      const context = await ragContext(index, "退款", f.cfg);
      assert.equal(context.spans[0]!.file, "root/z.js");
      assert.equal(context.trace.strategy, "bm25+embedding-rrf"); assert.equal(requests, 1);
      const cached = await ragContext(index, "退款", f.cfg);
      assert.equal(requests, 1); assert.equal(cached.trace.embedding!.cacheHits, 3);
      fs.writeFileSync(path.join(f.root, "z.js"), "export function reimburse() { return false; }");
      await ragContext(await buildProjectIndex(f.cfg), "退款", f.cfg); assert.equal(requests, 2);
      f.cfg.rag.embedding!.model = "semantic-test-v2";
      await ragContext(await buildProjectIndex(f.cfg), "退款", f.cfg); assert.equal(requests, 3);
      f.cfg.rag.embedding!.baseUrl = baseUrl.replace("/v1", "/v2");
      await ragContext(index, "退款", f.cfg); assert.equal(requests, 4);
      await assert.rejects(async () => {
        f.cfg.rag!.embedding!.baseUrl = "http://127.0.0.1:1/v1";
        await ragContext(index, "退款", f.cfg);
      }, /向量 API 连接失败/);
      assert.equal(requests, 4);
    });
  } finally { f.cleanup(); }
});

test("向量错误脱敏、不静默降级；重复索引、维度和零向量均拒绝", async () => {
  const f = fixture();
  try {
    for (const data of [
      [{ index: 0, embedding: [1, 0] }, { index: 0, embedding: [1, 0] }],
      [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1, 0, 0] }],
      [{ index: 0, embedding: [0, 0] }, { index: 1, embedding: [1, 0] }],
    ]) await server((_req, res) => res.end(JSON.stringify({ data })), async (baseUrl) => {
      await assert.rejects(() => embedTexts({ baseUrl, model: "invalid-test", timeoutMs: 1000 }, f.cfg.output, ["a", "b"]), /向量/);
    });
    await server((_req, res) => { res.statusCode = 503; res.end("private-response-marker"); }, async (baseUrl) => {
      f.cfg.rag = { maxChunks: 20, embedding: { baseUrl, model: "unavailable-test", timeoutMs: 1000 } };
      await assert.rejects(() => ragContext({ version: 1, root: f.root, generatedAt: "", repositories: [], files: [{ id: "root/main.js", repo: "root", path: "main.js",
        hash: "hash", bytes: 1, language: "JavaScript", kind: "code", text: "const a = 1;", truncated: false, symbols: [], imports: [] }], history: {}, omissions: [], reusedFiles: 0 }, "a", f.cfg),
      (error: Error) => error.message.includes("HTTP 503") && !error.message.includes("private-response-marker"));
    });
  } finally { f.cleanup(); }
});

const finding = { rule: "CORRECTNESS", severity: "medium", title: "Example review hypothesis", trigger: "When a caller requires a different value", impact: "Unexpected output",
  recommendation: "Confirm the requirement", counterevidence: ["The requirement may permit this value"], verification: ["Check contract and add a failing reproduction"],
  citations: [{ file: "root/main.js", startLine: 1, endLine: 1, quote: "export const value = 1;" }], evidence: ["F:root/main.js"], confidence: 100 };

test("审查引用必须匹配已读行范围和原文，不能用历史代替当前源码或自造规则", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg); const context = await ragContext(index, "value", f.cfg); const scope = new Set(["root/main.js"]);
    const wrap = (entry: unknown) => JSON.stringify({ summary: "bounded", findings: [entry], questions: [] });
    const parsed = parseAudit(wrap(finding), index, f.cfg, context, scope);
    assert.equal(parsed.findings[0]!.confidence.reasoning, "needs-verification");
    assert.throws(() => parseAudit(wrap({ ...finding, citations: [{ ...finding.citations[0], quote: "return 2;" }] }), index, f.cfg, context, scope), /原文/);
    assert.throws(() => parseAudit(wrap({ ...finding, citations: [{ ...finding.citations[0], startLine: 20, endLine: 20 }] }), index, f.cfg, context, scope), /未读取/);
    assert.throws(() => parseAudit(wrap({ ...finding, rule: "FAKE" }), index, f.cfg, context, scope), /规则/);
    assert.throws(() => parseAudit(wrap({ ...finding, rule: "CONSISTENCY" }), index, f.cfg, context, scope), /规范/);
    assert.throws(() => parseAudit(wrap(finding), index, f.cfg, { ...context, spans: [] }, scope), /未读取/);
    assert.throws(() => parseAudit(wrap(finding), index, f.cfg, context, new Set(["root/other.js"])), /指定范围/);
  } finally { f.cleanup(); }
});

test("只读审查保存轨迹、覆盖和可验证发现，忽略模型自评分，不编辑源码", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    const result = await auditProject(index, f.cfg, "root/main.js", "value", async (prompt) => {
      assert.ok(prompt.includes("Code review policy")); assert.ok(prompt.includes("Retrieval policy"));
      return JSON.stringify(++calls === 1 ? { readFiles: [] } : { summary: "Bounded review", findings: [finding], questions: [] });
    });
    assert.equal(result.status, "review-required"); assert.equal(result.findings, 1);
    const report = JSON.parse(fs.readFileSync(path.join(result.directory, "audit.json"), "utf8"));
    assert.equal(report.coverage.testsExecuted, false); assert.equal(report.coverage.wholeProjectCertified, false);
    assert.equal(report.findings[0].confidence.source, "quote-matched"); assert.notEqual(report.findings[0].confidence, 100);
    assert.equal(JSON.parse(fs.readFileSync(path.join(result.directory, "retrieval.json"), "utf8")).length, 2);
    assert.equal(fs.readFileSync(path.join(f.root, "main.js"), "utf8"), "export const value = 1;\n");
  } finally { f.cleanup(); }
});

test("没有发现仍是待审查状态，明确暴露未读取范围", async () => {
  const f = fixture({ "main.js": "export const value = 1;\n", "other.js": "export const other = 2;\n" });
  try {
    f.cfg.maxReadFiles = 1; let calls = 0;
    const result = await auditProject(await buildProjectIndex(f.cfg), f.cfg, "root", "value", async () =>
      JSON.stringify(++calls === 1 ? { readFiles: [] } : { summary: "No supported findings", findings: [], questions: [] }));
    const report = JSON.parse(fs.readFileSync(path.join(result.directory, "audit.json"), "utf8"));
    assert.equal(report.coverage.readFiles, 1); assert.equal(report.coverage.scopeFiles, 2);
    assert.equal(result.status, "review-required");
  } finally { f.cleanup(); }
});

test("审查中源码或规范变化拒绝发布，规范也使问答旧结果失效", async () => {
  const f = fixture();
  try {
    const policyFile = path.join(f.base, "review-policy.md"); fs.writeFileSync(policyFile, "Review policy custom v1");
    f.cfg.policies = { review: policyFile };
    const index = await buildProjectIndex(f.cfg); let calls = 0;
    await assert.rejects(() => auditProject(index, f.cfg, "root", "value", async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      fs.writeFileSync(policyFile, "Review policy custom v2");
      return JSON.stringify({ summary: "No supported findings", findings: [], questions: [] });
    }), /规范/);
    const audits = fs.readdirSync(path.join(f.cfg.output, "audits"));
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.cfg.output, "audits", audits[0]!, "manifest.json"), "utf8")).status, "stale");
    assert.ok(!fs.existsSync(path.join(f.cfg.output, "audits", audits[0]!, "audit.json")));
    calls = 0;
    await assert.rejects(() => auditProject(index, f.cfg, "root", "value", async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      fs.writeFileSync(path.join(f.root, "main.js"), "export const value = 2;\n");
      return JSON.stringify({ summary: "No supported findings", findings: [], questions: [] });
    }), /源码已变化/);
    const fresh = await buildProjectIndex(f.cfg); const retrieval = path.join(f.base, "retrieval.md");
    fs.writeFileSync(retrieval, "Retrieval policy custom v1"); f.cfg.policies.retrieval = retrieval; calls = 0;
    await answerProject(fresh, f.cfg, "value", async () => JSON.stringify(++calls === 1 ? { readFiles: [] } :
      { answer: "value", evidence: ["F:root/main.js"], uncertainties: [] }));
    fs.writeFileSync(retrieval, "Retrieval policy custom v2"); refreshKnowledgeStatus(fresh, f.cfg);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.cfg.output, "knowledge-status.json"), "utf8")).ask.status, "stale");
  } finally { f.cleanup(); }
});

test("向量配置拒绝配置文件明文密钥和不安全端点", () => {
  const f = fixture();
  try {
    for (const embedding of [
      { baseUrl: "https://example.invalid/v1", model: "example", apiKey: "synthetic" },
      { baseUrl: "http://example.invalid/v1", model: "example" },
      { baseUrl: "https://example.invalid/v1?key=synthetic", model: "example" },
    ]) assert.throws(() => parseProjectConfig({ root: f.root, output: f.cfg.output, rag: { embedding } }));
  } finally { f.cleanup(); }
});
