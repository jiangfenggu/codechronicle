/**
 * 检索热路径优化的行为等价测试：分块复用、倒排统计、提交排名复用和会话索引快照。
 * 每个测试都用“未走缓存的独立计算”或“显式改动后的再次检查”作对照，防止缓存返回过期结果。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { lexicalChunks, sourceChunks, terms } from "./chunks";
import { parseProjectConfig } from "./config";
import { projectContext } from "./context";
import { buildProjectIndex } from "./index";
import { hash } from "./paths";
import { createScenarioSession } from "./scenario-session";
import type { ProjectConfig, ProjectIndex } from "./types";

/** 临时工程只放在系统临时目录的固定前缀下，清理前重新确认归属。 */
async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex) => Promise<void> | void): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-retrieval-cache-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "payment.js"),
      Array.from({ length: 200 }, (_, i) => `// 支付 payment boundary ${i}`).join("\n") + "\nexport const paymentTotal = 1;\n");
    fs.writeFileSync(path.join(root, "src", "refundService.js"), "export function refundOrder(order) { return order.total; }\n");
    fs.writeFileSync(path.join(root, "README.md"), "# 订单服务\n\n退款 refund 与支付 payment 的入口说明。\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "retrieval-cache-fixture", contextChars: 22000 });
    await action(cfg, await buildProjectIndex(cfg));
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-retrieval-cache-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

/** 与优化前逐片段统计完全相同的参照实现；测试用它核对倒排路径的得分与排序。 */
function referenceRanking(chunks: readonly ReturnType<typeof sourceChunks>["chunks"][number][], query: string) {
  const words = new Set(terms(query));
  const docs = chunks.map((chunk) => {
    const tokens = terms(chunk.text); const counts = new Map<string, number>();
    for (const word of tokens) if (words.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    return { chunk, counts, length: tokens.length, pathWords: new Set(terms(chunk.file.id)) };
  });
  const average = docs.reduce((sum, d) => sum + d.length, 0) / Math.max(1, docs.length) || 1;
  const df = new Map<string, number>();
  for (const doc of docs) for (const word of doc.counts.keys()) df.set(word, (df.get(word) ?? 0) + 1);
  return docs.map(({ chunk, counts, length, pathWords }) => {
    let score = 0;
    for (const word of words) {
      const frequency = counts.get(word) ?? 0;
      const idf = Math.log(1 + (docs.length - (df.get(word) ?? 0) + 0.5) / ((df.get(word) ?? 0) + 0.5));
      score += idf * frequency * 2.2 / (frequency + 1.2 * (0.25 + 0.75 * length / average));
      if (pathWords.has(word)) score += 2 * idf;
    }
    return { chunk, score, reason: score > 0 ? "bm25" : "fallback" };
  }).sort((a, b) => b.score - a.score || a.chunk.file.id.localeCompare(b.chunk.file.id) || a.chunk.startLine - b.chunk.startLine);
}

const flat = (rows: { chunk: { id: string }; score: number; reason: string }[]) => rows.map((row) => [row.chunk.id, row.score, row.reason]);

test("倒排统计与逐片段BM25在共享数组、普通数组和子集上得分排序逐位一致", async () => fixture((_cfg, index) => {
  const { chunks } = sourceChunks(index);
  assert.ok(Object.isFrozen(chunks)); assert.ok(chunks.length > 3);
  for (const query of ["支付 payment boundary", "refundOrder 退款", "refund service", "不存在的词 zzzqqq", "", "paymentTotal README"]) {
    const expected = flat(referenceRanking(chunks, query));
    assert.deepEqual(flat(lexicalChunks(chunks, query)), expected, `shared: ${query}`);
    // 第二次查询走已建立的完整倒排表，仍须与参照一致。
    assert.deepEqual(flat(lexicalChunks(chunks, query)), expected, `shared-hot: ${query}`);
    assert.deepEqual(flat(lexicalChunks([...chunks], query)), expected, `copy: ${query}`);
    const subset = chunks.filter((_, i) => i % 2 === 0);
    assert.deepEqual(flat(lexicalChunks(subset, query)), flat(referenceRanking(subset, query)), `subset: ${query}`);
  }
}));

test("分块按索引对象复用，原地改正文、换文件对象或增删文件后重新分块", async () => fixture((_cfg, index) => {
  const first = sourceChunks(index);
  assert.equal(sourceChunks(index).chunks, first.chunks);
  assert.throws(() => { first.chunks.push(first.chunks[0]!); }, TypeError);
  assert.throws(() => { first.chunks.sort(); }, TypeError);
  // 浅拷贝的索引是另一个对象，不共享缓存，但内容相同。
  assert.deepEqual(sourceChunks({ ...index }).chunks.map((c) => c.id), first.chunks.map((c) => c.id));

  const target = index.files.find((file) => file.path === "src/refundService.js")!;
  const original = target.text;
  target.text = "export function cancelOrder(order) { return order.id; }\n"; target.hash = hash(target.text);
  const changed = sourceChunks(index);
  assert.notEqual(changed.chunks, first.chunks);
  assert.ok(changed.chunks.some((c) => c.text.includes("cancelOrder")));
  assert.ok(!changed.chunks.some((c) => c.text.includes("refundOrder")));
  // 新倒排表来自新分块，旧词不再命中。
  assert.equal(lexicalChunks(changed.chunks, "refundOrder").filter((r) => r.chunk.file.path === "src/refundService.js" && r.chunk.text.includes("refundOrder")).length, 0);
  assert.equal(lexicalChunks(changed.chunks, "cancelOrder")[0]!.chunk.file.path, "src/refundService.js");
  target.text = original; target.hash = hash(original);
  assert.deepEqual(sourceChunks(index).chunks.map((c) => c.id), first.chunks.map((c) => c.id));

  const removed = index.files.pop()!;
  assert.equal(sourceChunks(index).chunks.some((c) => c.file === removed), false);
  index.files.push(removed);
  index.files[0] = { ...index.files[0]! };
  const replaced = sourceChunks(index);
  assert.ok(replaced.chunks.every((c) => index.files.includes(c.file)));

  // 只改文件 ID 也必须重新分块：片段 ID 由文件 ID、摘要、行号和正文共同决定。
  const renamed = index.files[1]!, oldId = renamed.id, beforeRename = sourceChunks(index);
  renamed.id = "root/src/renamed.js";
  const afterRename = sourceChunks(index);
  assert.notEqual(afterRename.chunks, beforeRename.chunks);
  assert.notDeepEqual(afterRename.chunks.map((c) => c.id), beforeRename.chunks.map((c) => c.id));
  renamed.id = oldId;
  assert.deepEqual(sourceChunks(index).chunks.map((c) => c.id), beforeRename.chunks.map((c) => c.id));
  // 共享的片段对象本身不可改写；需要调整时必须复制。
  const shared = sourceChunks(index).chunks[0]!;
  assert.throws(() => { shared.text = "tampered"; }, TypeError);
  assert.throws(() => { shared.startLine = 99; }, TypeError);
  assert.equal({ ...shared, startLine: 99 }.startLine, 99);
}));

test("提交排名按history对象和查询复用，历史变化后不返回旧提交", async () => fixture((cfg, index) => {
  const entry = (sha: string, subject: string, diff: string) => ({ sha: sha.repeat(40), parents: [], date: "2026-01-01T00:00:00+00:00",
    subject, body: "", files: [{ status: "M", path: "src/payment.js" }], diff, truncated: false });
  index.history.root = { head: null, complete: true, shallow: false, added: 0, reset: false,
    entries: [entry("a", "调整 refundOrder 退款规则", "+ refundOrder")] } as ProjectIndex["history"][string];
  const options = { lexicalOnly: true } as const;
  const first = projectContext(index, "refundOrder 退款", cfg, [], options);
  assert.ok(first.evidence.has(`C:root:${"a".repeat(40)}`));
  // 同一历史再次装配得到相同文本。
  assert.equal(projectContext(index, "refundOrder 退款", cfg, [], options).text, first.text);
  // 原数组追加：条目数变化必须使缓存失效。
  index.history.root!.entries.push(entry("b", "refundOrder 退款 refundOrder 新增审计", "+ refundOrder 退款 audit"));
  const appended = projectContext(index, "refundOrder 退款", cfg, [], options);
  assert.ok(appended.evidence.has(`C:root:${"b".repeat(40)}`));
  // 整个条目数组被替换：旧提交不能再出现。
  index.history.root!.entries = [entry("c", "refundOrder 退款回滚", "- refundOrder")];
  const replaced = projectContext(index, "refundOrder 退款", cfg, [], options);
  assert.ok(replaced.evidence.has(`C:root:${"c".repeat(40)}`));
  assert.ok(!replaced.evidence.has(`C:root:${"a".repeat(40)}`)); assert.ok(!replaced.evidence.has(`C:root:${"b".repeat(40)}`));
  // 原地改写同一条提交的标题、diff 和文件路径：排名输入变了，不能返回旧排名。
  const rewritten = index.history.root!.entries[0]!;
  rewritten.subject = "无关提交"; rewritten.diff = "- nothing"; rewritten.files = [{ status: "M", path: "docs/notes.md" }];
  assert.ok(!projectContext(index, "refundOrder 退款", cfg, [], options).evidence.has(`C:root:${"c".repeat(40)}`));
  // 只恢复文件路径（数组对象换新、内容命中查询词）同样被检出。
  rewritten.files = [{ status: "M", path: "src/refundOrder.js" }];
  assert.ok(projectContext(index, "refundOrder 退款", cfg, [], options).evidence.has(`C:root:${"c".repeat(40)}`));
}));

test("场景会话的索引快照检出正文、diff、元数据、顺序和增删变化，复原后恢复通过", async () => fixture((cfg, index) => {
  index.history.root = { head: null, complete: true, shallow: false, added: 0, reset: false, entries: [{ sha: "d".repeat(40), parents: [],
    date: "2026-01-01T00:00:00+00:00", subject: "init", body: "", files: [], diff: "+ line", truncated: false }] } as ProjectIndex["history"][string];
  const session = createScenarioSession(index, cfg, "ask", "payment");
  session.assertCurrent(index, cfg, "payment");
  // 内容相同的另一份对象（例如重新反序列化）仍被接受。
  session.assertCurrent(JSON.parse(JSON.stringify(index)) as ProjectIndex, cfg, "payment");

  const file = index.files[0]!, commit = index.history.root!.entries[0]!;
  const mutations: [string, () => () => void][] = [
    ["text", () => { const old = file.text; file.text = old + "\n// changed"; return () => { file.text = old; }; }],
    ["language", () => { const old = file.language; file.language = "Other"; return () => { file.language = old; }; }],
    ["hash", () => { const old = file.hash; file.hash = "0".repeat(64); return () => { file.hash = old; }; }],
    ["symbols", () => { file.symbols.push({ name: "injected", line: 1 }); return () => { file.symbols.pop(); }; }],
    ["diff", () => { const old = commit.diff; commit.diff = old + "\n+ extra"; return () => { commit.diff = old; }; }],
    ["subject", () => { const old = commit.subject; commit.subject = "rewritten"; return () => { commit.subject = old; }; }],
    ["order", () => { index.files.reverse(); return () => { index.files.reverse(); }; }],
    ["removed", () => { const last = index.files.pop()!; return () => { index.files.push(last); }; }],
    ["added", () => { index.files.push({ ...file, id: "root/extra.js", path: "extra.js" }); return () => { index.files.pop(); }; }],
    ["omissions", () => { index.omissions.push({ path: "root/x.bin", reason: "binary" }); return () => { index.omissions.pop(); }; }],
    ["generatedAt", () => { const old = index.generatedAt; index.generatedAt = "2020-01-01T00:00:00.000Z"; return () => { index.generatedAt = old; }; }],
    ["history-entry", () => { index.history.root!.entries.push({ ...commit, sha: "e".repeat(40) }); return () => { index.history.root!.entries.pop(); }; }],
  ];
  for (const [name, mutate] of mutations) {
    const restore = mutate();
    assert.throws(() => session.assertCurrent(), /任务期间变化/, name);
    restore();
    session.assertCurrent(index, cfg, "payment");
  }
  // 与会话不同的另一份索引：内容不同必须拒绝。
  const other = JSON.parse(JSON.stringify(index)) as ProjectIndex; other.files[0]!.text += "x";
  assert.throws(() => session.assertCurrent(other, cfg, "payment"), /不符/);
}));
