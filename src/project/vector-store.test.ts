import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { parseProjectConfig } from "./config";
import { hash } from "./paths";
import { sourceChunks } from "./chunks";
import { searchVectors } from "./vector-store";
import { ragContext } from "./rag";
import { projectMain } from "./cli";
import type { ProjectIndex } from "./types";

async function fixture(action: (f: {
  cfg: ReturnType<typeof parseProjectConfig>;
  index: (files: Record<string, string>) => ProjectIndex;
  rows: () => Record<string, unknown>[];
  state: { requests: number; dimensions: number; fail: boolean };
}) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "vector-store-"));
  const root = path.join(base, "source"); fs.mkdirSync(root);
  const state = { requests: 0, dimensions: 2, fail: false };
  const server = http.createServer((req, res) => {
    let body = ""; req.on("data", (part) => { body += part; }); req.on("end", () => {
      state.requests++;
      if (state.fail) { res.statusCode = 503; res.end("private-provider-marker"); return; }
      const inputs = (JSON.parse(body) as { input: string[] }).input;
      res.end(JSON.stringify({ data: inputs.map((text, index) => ({ index,
        embedding: [...(text.includes("reimburse") || text.startsWith("refund") ? [1, 0] : [0, 1]), ...Array(state.dimensions - 2).fill(0)] })) }));
    });
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const cfg = parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 16000, graph: { enabled: false },
      rag: { maxChunks: 1, embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "test-vector-model", timeoutMs: 2000 } } });
    // 模拟扫描器必须保留文件所属仓库；空仓库表与 root/... 文件相矛盾，不能作为可信场景输入。
    const index = (files: Record<string, string>): ProjectIndex => ({ version: 1, root, generatedAt: "", repositories: [{ id: "root", root, git: false, head: null }],
      files: Object.entries(files).map(([name, text]) => ({ id: `root/${name}`, repo: "root", path: name, hash: hash(text), bytes: Buffer.byteLength(text),
        text, kind: "code", language: "JavaScript", truncated: false, symbols: [], imports: [] })), history: {}, omissions: [], reusedFiles: 0 });
    const rows = () => {
      const db = new DatabaseSync(path.join(cfg.output, "rag", "vectors.sqlite"));
      try { return db.prepare("SELECT namespace,id,file,file_hash,dimensions,hex(vector) AS vector FROM vectors ORDER BY namespace,id").all(); }
      finally { db.close(); }
    };
    await action({ cfg, index, rows, state });
  } finally {
    server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("vector-store-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test("全库向量召回词法top1以外的源码，RRF与上下文预算仍生效", async () => {
  await fixture(async ({ cfg, index }) => {
    const source = index({ "z.js": "// refund refund refund\nexport const unrelated = 1;", "a.js": "export function reimburse() { return true; }" });
    const result = await ragContext(source, "refund", cfg);
    assert.equal(result.trace.embedding!.store!.indexedChunks, 2);
    assert.equal(result.trace.embedding!.store!.search, "exact-cosine");
    assert.equal(result.spans[0]!.file, "root/a.js");
    assert.ok(result.text.length <= cfg.contextChars);
  });
});

test("删除、重命名、修改后同步当前片段，重复查询直接复用SQLite向量", async () => {
  await fixture(async ({ cfg, index, rows, state }) => {
    let chunks = sourceChunks(index({ "a.js": "const first = 1;", "b.js": "const second = 2;" })).chunks;
    const first = await searchVectors(cfg, chunks, "refund", 10);
    assert.equal(first.stats.upserted, 2); assert.equal(rows().length, 2);
    const repeat = await searchVectors(cfg, chunks, "refund", 10);
    assert.equal(state.requests, 1); assert.equal(repeat.stats.upserted, 0); assert.equal(repeat.stats.cacheHits, 3);
    chunks = sourceChunks(index({ "renamed.js": "const second = 3;" })).chunks;
    const next = await searchVectors(cfg, chunks, "refund", 10);
    assert.equal(next.stats.removed, 2); assert.equal(next.stats.upserted, 1);
    assert.deepEqual(rows().map((r) => r.file), ["root/renamed.js"]);
    assert.deepEqual(next.hits.map((h) => h.id), chunks.map((c) => c.id));
    const empty = await searchVectors(cfg, [], "refund", 10);
    assert.equal(empty.stats.removed, 1); assert.equal(rows().length, 0);
  });
});

test("模型与端点命名空间隔离，不复用其他配置的向量", async () => {
  await fixture(async ({ cfg, index, rows, state }) => {
    const chunks = sourceChunks(index({ "a.js": "const value = 1;" })).chunks;
    await searchVectors(cfg, chunks, "refund", 1);
    cfg.rag!.embedding!.model = "test-vector-v2";
    await searchVectors(cfg, chunks, "refund", 1);
    cfg.rag!.embedding!.baseUrl = cfg.rag!.embedding!.baseUrl.replace("/v1", "/v2");
    await searchVectors(cfg, chunks, "refund", 1);
    assert.equal(state.requests, 3); assert.equal(new Set(rows().map((r) => r.namespace)).size, 3);
  });
});

test("远程失败或向量维度变化不发布半更新的数据库", async () => {
  await fixture(async ({ cfg, index, rows, state }) => {
    const old = sourceChunks(index({ "a.js": "const old = 1;", "keep.js": "const keep = 1;" })).chunks;
    await searchVectors(cfg, old, "refund", 2); const before = rows();
    state.fail = true;
    const changed = sourceChunks(index({ "new.js": "const fresh = 2;", "keep.js": "const keep = 1;" })).chunks;
    await assert.rejects(() => searchVectors(cfg, changed, "new query", 2), (e: Error) => e.message.includes("HTTP 503") && !e.message.includes("private-provider-marker"));
    assert.deepEqual(rows(), before);
    state.fail = false; state.dimensions = 3;
    await assert.rejects(() => searchVectors(cfg, changed, "fresh dimension query", 2), /维度/);
    assert.deepEqual(rows(), before);
    // A new query only is re-embedded; existing corpus dimensions must also agree.
    await assert.rejects(() => searchVectors(cfg, old, "another dimension query", 2), /维度/);
    assert.deepEqual(rows(), before);
  });
});

test("超出索引上限在网络请求前拒绝，损坏数据库错误脱敏", async () => {
  await fixture(async ({ cfg, index, state }) => {
    const chunks = sourceChunks(index({ "a.js": "const first = 1;", "b.js": "const other = 2;" })).chunks;
    cfg.rag!.maxIndexChunks = 1;
    await assert.rejects(() => searchVectors(cfg, chunks, "refund", 1), /maxIndexChunks/);
    assert.equal(state.requests, 0);
    cfg.rag!.maxIndexChunks = 20;
    fs.mkdirSync(path.join(cfg.output, "rag"), { recursive: true });
    fs.writeFileSync(path.join(cfg.output, "rag", "vectors.sqlite"), "private-database-marker");
    await assert.rejects(() => searchVectors(cfg, chunks, "refund", 1), (e: Error) => e.message.includes("数据库") && !e.message.includes("private-database-marker"));
    assert.equal(state.requests, 0);
  });
});

test("无效BLOB长度重新派生；数据库内非有限数值停止检索且不泄漏内容", async () => {
  await fixture(async ({ cfg, index, rows }) => {
    const chunks = sourceChunks(index({ "a.js": "const first = 1;" })).chunks;
    await searchVectors(cfg, chunks, "refund", 1);
    const edit = (value: Buffer) => {
      const db = new DatabaseSync(path.join(cfg.output, "rag", "vectors.sqlite"));
      try { db.prepare("UPDATE vectors SET vector=?").run(value); } finally { db.close(); }
    };
    edit(Buffer.alloc(1));
    const rebuilt = await searchVectors(cfg, chunks, "refund", 1);
    assert.equal(rebuilt.stats.upserted, 1); assert.equal(rows().length, 1);
    const invalid = Buffer.alloc(8); invalid.writeFloatLE(NaN, 0); edit(invalid);
    await assert.rejects(() => searchVectors(cfg, chunks, "refund", 1), /本地向量索引/);
  });
});

test("CLI无需对话模型即可导出图与同步向量，错误scope拒绝，重复同步无远程调用", async () => {
  await fixture(async ({ cfg, state }) => {
    fs.writeFileSync(path.join(cfg.root, "main.js"), "function entry() { return 1; }\nentry();");
    cfg.graph!.enabled = true;
    const config = path.join(path.dirname(cfg.output), "test-config.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    assert.equal(await projectMain(["graph", "--config", config, "--scope", "root/main.js"]), 0);
    assert.equal(state.requests, 0);
    const graphFile = path.join(cfg.output, "graph", `view-${hash("root/main.js").slice(0, 12)}.json`);
    const graph = JSON.parse(fs.readFileSync(graphFile, "utf8"));
    assert.equal(graph.edges.length, 1); assert.equal(graph.truncated, false);
    await assert.rejects(() => projectMain(["graph", "--config", config, "--scope", "root/missing"]), /scope/);
    assert.equal(await projectMain(["vector-index", "--config", config]), 0);
    assert.equal(state.requests, 1);
    const stats = JSON.parse(fs.readFileSync(path.join(cfg.output, "rag", "vector-index.json"), "utf8"));
    assert.equal(stats.indexedChunks, 1); assert.equal(stats.backend, "sqlite");
    assert.equal(await projectMain(["vector-index", "--config", config]), 0);
    assert.equal(state.requests, 1);
  });
});
