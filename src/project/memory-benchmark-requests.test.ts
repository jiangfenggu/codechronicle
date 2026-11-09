/** R2 请求协议边界验收；只使用本机可控 HTTP，所有文本是合成测试输入。 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import { hash } from "./paths";
import { embedTexts } from "./embeddings";
import { BenchmarkRequestJournal } from "./memory-benchmark-requests";
import type { BenchmarkProvider } from "./memory-benchmark-types";

async function temporary(action: (directory: string) => Promise<void>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "memory-e4b-requests-"));
  try { await action(directory); }
  finally { assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith("memory-e4b-requests-")); fs.rmSync(directory, { recursive: true, force: true }); }
}
interface Local { provider: BenchmarkProvider; bodies: string[]; mode: "ok" | "fail" | "usage-invalid" | "dimensions" }
async function local(action: (service: Local) => Promise<void>) {
  const service: Local = { provider: { version: 1, kind: "embedding-preparation", scope: "local-only", embedding: null,
    budget: { repetitions: 1, maxRequests: 100, maxInputBytes: 1000000, maxRequestBodyBytes: 1000000 } }, bodies: [], mode: "ok" };
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = []; for await (const part of req) parts.push(Buffer.from(part));
    const text = Buffer.concat(parts).toString("utf8"), body = JSON.parse(text) as { input: string[] }; service.bodies.push(text);
    if (service.mode === "fail") { res.statusCode = 429; res.end("provider-private-failure"); return; }
    const dimensions = service.mode === "dimensions" && service.bodies.length > 1 ? 3 : 2;
    res.end(JSON.stringify({ data: body.input.map((_, index) => ({ index, embedding: Array.from({ length: dimensions }, () => 1) })),
      usage: service.mode === "usage-invalid" ? { prompt_tokens: -1, total_tokens: 3.5 } : { prompt_tokens: 4, total_tokens: 4 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  service.provider.embedding = { baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, model: "请求模型\"", timeoutMs: 1500 };
  try { await action(service); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
function inputs(texts: string[]) {
  return texts.map((text, i) => ({ text, input: { kind: i === 0 ? "query" as const : "memory" as const,
    reference: i === 0 ? "query" : `K:${String(i).padStart(24, "0")}:1`, sha256: hash(text), inputBytes: Buffer.byteLength(text) } }));
}

test("R2 actual UTF-8 and escaped JSON body budgets accept exact boundary and reject one-byte deficit", async () => temporary(directory => local(async service => {
  const texts = ["问题中文😀\"\\\n", "rule\n中文正文\t\"\\"];
  const exactBody = JSON.stringify({ model: service.provider.embedding!.model, input: texts, encoding_format: "float" });
  const bodyBytes = Buffer.byteLength(exactBody), inputBytes = texts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  for (const deficit of ["body", "input", "none"] as const) {
    const output = path.join(directory, deficit); fs.mkdirSync(output);
    const provider = structuredClone(service.provider); provider.budget.maxRequests = 1;
    provider.budget.maxRequestBodyBytes = bodyBytes - (deficit === "body" ? 1 : 0);
    provider.budget.maxInputBytes = inputBytes - (deficit === "input" ? 1 : 0);
    const journal = new BenchmarkRequestJournal(output, provider), control = journal.control("test", inputs(texts), async () => {});
    const operation = () => embedTexts(provider.embedding!, path.join(output, "cache"), texts, "test", undefined, control);
    if (deficit !== "none") { await assert.rejects(operation, /budget-exhausted/); assert.equal(journal.attempts.length, 0); }
    else { await operation(); assert.equal(journal.attempts[0]!.bodyBytes, bodyBytes); assert.equal(journal.attempts[0]!.inputBytes, inputBytes); assert.equal(journal.attempts[0]!.bodyHash, hash(exactBody)); }
  }
  assert.equal(service.bodies.length, 1); assert.equal(service.bodies[0], exactBody);
})));

test("R2 partial cache hits regroup batches by actual positions, preserve duplicates and only charge sent bytes", async () => temporary(directory => local(async service => {
  const texts = Array.from({ length: 36 }, (_, i) => `输入-${i}-\"\\\n${"汉".repeat(i)}`);
  texts[30] = texts[31]!;
  const cache = path.join(directory, "cache");
  await embedTexts(service.provider.embedding!, cache, texts.filter((_, i) => i % 3 === 1), "test");
  service.bodies.length = 0;
  const journal = new BenchmarkRequestJournal(directory, service.provider);
  const result = await embedTexts(service.provider.embedding!, cache, texts, "test", undefined, journal.control("regroup", inputs(texts), async () => {}));
  assert.equal(result.cacheHits, 13); assert.equal(journal.attempts.length, 2);
  assert.equal(journal.attempts[0]!.positions.length, 16); assert.equal(journal.attempts[1]!.positions.length, 7);
  const sent = service.bodies.flatMap(body => (JSON.parse(body) as { input: string[] }).input);
  assert.deepEqual(sent, texts.filter((_, i) => i % 3 !== 1 && i !== 30));
  assert.equal(journal.attempts.reduce((sum, attempt) => sum + attempt.inputBytes, 0), sent.reduce((sum, text) => sum + Buffer.byteLength(text), 0));
  const fresh = new BenchmarkRequestJournal(path.join(directory, "fresh"), service.provider); fs.mkdirSync(fresh.directory);
  await embedTexts(service.provider.embedding!, path.join(directory, "new-cache"), ["同文", "同文"], "test", undefined, fresh.control("duplicate", inputs(["同文", "同文"]), async () => {}));
  assert.equal(fresh.attempts[0]!.inputs.length, 2); assert.equal(fresh.attempts[0]!.inputBytes, Buffer.byteLength("同文") * 2);
})));

test("R2 failed requests consume whole-run budget and never retry or return reserved bytes", async () => temporary(directory => local(async service => {
  const texts = ["query", "memory"], provider = structuredClone(service.provider); provider.budget.maxRequests = 1;
  const journal = new BenchmarkRequestJournal(directory, provider); service.mode = "fail";
  await assert.rejects(() => embedTexts(provider.embedding!, path.join(directory, "one"), texts, "test", undefined, journal.control("failed", inputs(texts), async () => {})), /429/);
  service.mode = "ok";
  await assert.rejects(() => embedTexts(provider.embedding!, path.join(directory, "two"), texts, "test", undefined, journal.control("blocked", inputs(texts), async () => {})), /budget-exhausted/);
  assert.equal(service.bodies.length, 1); assert.equal(journal.attempts.length, 1); assert.equal(journal.receipts[0]!.status, "failed");
})));

test("R2 per-batch request cap stops after first successful batch and retains attempts on cancellation", async () => temporary(directory => local(async service => {
  const texts = Array.from({ length: 18 }, (_, i) => `input-${i}`); service.provider.budget.maxRequests = 1;
  const journal = new BenchmarkRequestJournal(directory, service.provider);
  await assert.rejects(() => embedTexts(service.provider.embedding!, path.join(directory, "cache"), texts, "test", undefined,
    journal.control("case", inputs(texts), async () => {})), /budget-exhausted/);
  assert.equal(service.bodies.length, 1); assert.equal(journal.receipts.length, 1); assert.equal(journal.attempts[0]!.inputs.length, 16);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(() => embedTexts(service.provider.embedding!, path.join(directory, "cancelled"), texts, "test", undefined,
    journal.control("cancel", inputs(texts), async () => {}, controller.signal)));
  assert.equal(service.bodies.length, 1);
})));

test("R2 request gate rejects unlisted text, duplicate positions, changed serialization and failed verification", async () => temporary(directory => local(async service => {
  const texts = ["query", "allowed"], journal = new BenchmarkRequestJournal(directory, service.provider);
  const control = journal.control("case", inputs(texts), async () => {});
  const body = (values: string[]) => JSON.stringify({ model: service.provider.embedding!.model, input: values, encoding_format: "float" });
  for (const attempt of [
    { inputs: ["GOLD_SECRET"], positions: [1], body: body(["GOLD_SECRET"]) },
    { inputs: ["allowed", "allowed"], positions: [1, 1], body: body(["allowed", "allowed"]) },
    { inputs: ["allowed"], positions: [1], body: body(["allowed"]) + " " },
  ]) await assert.rejects(() => control.beforeRequest(attempt), /input-invalid/);
  const denied = journal.control("denied", inputs(texts), async () => { throw new Error("binding changed"); });
  await assert.rejects(() => embedTexts(service.provider.embedding!, path.join(directory, "cache"), texts, "test", undefined, denied), /binding changed/);
  assert.equal(journal.attempts.length, 0); assert.equal(service.bodies.length, 0);
  const id = await control.beforeRequest({ inputs: ["allowed"], positions: [1], body: body(["allowed"]) });
  assert.equal(id, "000001");
  // 只预留未发送的模拟中断；没有回执，也不得重放相同位置。
  assert.equal(journal.receipts.length, 0);
  await assert.rejects(() => control.beforeRequest({ inputs: ["allowed"], positions: [1], body: body(["allowed"]) }), /input-invalid/);
})));

test("R2 invalid usage remains unknown; cross-batch vector dimension changes fail without silent fallback", async () => temporary(directory => local(async service => {
  const journal = new BenchmarkRequestJournal(directory, service.provider), texts = ["query", "memory"];
  service.mode = "usage-invalid";
  await embedTexts(service.provider.embedding!, path.join(directory, "cache"), texts, "test", undefined, journal.control("usage", inputs(texts), async () => {}));
  assert.equal(journal.receipts[0]!.usage, null);
  service.mode = "dimensions"; service.bodies.length = 0;
  const many = Array.from({ length: 18 }, (_, i) => `dimension-${i}`);
  await assert.rejects(() => embedTexts(service.provider.embedding!, path.join(directory, "new"), many, "test", undefined,
    journal.control("dimensions", inputs(many), async () => {})), /维度/);
  assert.equal(service.bodies.length, 2); assert.equal(journal.attempts.length, 3);
})));

test("R2 request journal failure prevents HTTP, missing credential never appears in logs", async () => temporary(directory => local(async service => {
  const texts = ["query", "memory"], journal = new BenchmarkRequestJournal(directory, service.provider);
  fs.mkdirSync(path.join(directory, "requests")); fs.writeFileSync(path.join(directory, "requests/000001-attempt.json"), "conflict");
  await assert.rejects(() => embedTexts(service.provider.embedding!, path.join(directory, "cache"), texts, "test", undefined,
    journal.control("storage", inputs(texts), async () => {})), /storage-invalid/);
  const provider = structuredClone(service.provider); provider.embedding!.apiKeyEnv = "E4B_R2_TEST_MISSING_CREDENTIAL";
  assert.equal(process.env.E4B_R2_TEST_MISSING_CREDENTIAL, undefined);
  await assert.rejects(() => embedTexts(provider.embedding!, path.join(directory, "cache"), texts, "test", undefined,
    journal.control("auth", inputs(texts), async () => {})), /密钥环境变量/);
  assert.equal(service.bodies.length, 0); assert.equal(fs.readFileSync(path.join(directory, "requests/000001-attempt.json"), "utf8"), "conflict");
})));
