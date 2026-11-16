/**
 * 模型输出校验、带意见重试、补读计划容错和关键词排序的行为测试。
 * 模型一律用本地函数替身；每个测试都检查“放宽的只是格式与线索，证据边界没有放宽”。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ModelError } from "../ai/model-error";
import { boostExactTerms, lexicalChunks, sourceChunks } from "./chunks";
import { parseProjectConfig } from "./config";
import { assembleContext, lexicalQuery, projectContext, rankSourceChunks } from "./context";
import { buildProjectIndex } from "./index";
import { answerProject, checkedEvidence, checkedText, ModelOutputError, parseKeywords, parseReads, requestReadPlan, validatedModelOutput } from "./model";
import { developProject } from "./review";
import type { ProjectConfig, ProjectIndex } from "./types";

async function fixture(action: (cfg: ProjectConfig, index: ProjectIndex) => Promise<void> | void): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-model-output-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(path.join(root, "src"), { recursive: true });
    fs.writeFileSync(path.join(root, "src", "payment.js"),
      Array.from({ length: 120 }, (_, i) => `// 支付 payment boundary ${i}`).join("\n") + "\nexport const paymentTotal = 1;\n");
    fs.writeFileSync(path.join(root, "src", "refundService.js"), "export function refundOrder(order) { return order.total; }\n");
    fs.writeFileSync(path.join(root, "src", "notes.js"), Array.from({ length: 40 }, (_, i) => `// 退款 说明 第 ${i} 行`).join("\n") + "\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "model-output-fixture", contextChars: 22000 });
    await action(cfg, await buildProjectIndex(cfg));
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-model-output-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const cfgWith = (maxFormatRetries?: number) => ({ maxFormatRetries } as ProjectConfig);

test("校验失败带意见重试一次：材料不变、不回传上次正文，通过后返回结果", async () => {
  const prompts: string[] = [];
  const result = await validatedModelOutput(async (prompt) => { prompts.push(prompt); return prompts.length === 1 ? "private-first-output" : '{"ok":true}'; },
    cfgWith(), "ORIGINAL-PROMPT", (raw) => { if (raw !== '{"ok":true}') throw new ModelOutputError("固定提示", "具体意见-A"); return raw; });
  assert.equal(result, '{"ok":true}'); assert.equal(prompts.length, 2);
  assert.equal(prompts[0], "ORIGINAL-PROMPT");
  assert.ok(prompts[1]!.startsWith("ORIGINAL-PROMPT")); assert.match(prompts[1]!, /输出校验/); assert.match(prompts[1]!, /具体意见-A/);
  assert.ok(!prompts[1]!.includes("private-first-output"));
});

test("重试次数受 maxFormatRetries 约束；用尽后抛最后一次校验错误，传输类错误不重试", async () => {
  for (const [limit, expected] of [[undefined, 2], [0, 1], [1, 2], [2, 3]] as const) {
    let calls = 0;
    await assert.rejects(() => validatedModelOutput(async () => { calls++; return "bad"; }, cfgWith(limit), "p", () => { throw new Error(`invalid-${calls}`); }),
      new RegExp(`invalid-${expected}`));
    assert.equal(calls, expected);
  }
  for (const bad of [-1, 3, 1.5]) await assert.rejects(() => validatedModelOutput(async () => "x", cfgWith(bad), "p", (raw) => raw), /maxFormatRetries/);
  let calls = 0;
  await assert.rejects(() => validatedModelOutput(async () => { calls++; throw new ModelError("模型 API 调用超时"); }, cfgWith(2), "p", (raw) => raw), /超时/);
  assert.equal(calls, 1);
  // 校验函数里抛出的 ModelError 同样不触发重试，避免把服务端问题当成格式问题反复请求。
  calls = 0;
  await assert.rejects(() => validatedModelOutput(async () => { calls++; return "x"; }, cfgWith(2), "p", () => { throw new ModelError("任务已取消"); }), /取消/);
  assert.equal(calls, 1);
});

test("正文引用允许把行号写进方括号，但文件必须已读，发布时行号移到括号外；错误消息不含引用正文，意见里才点名", () => {
  const allowed = new Set(["F:root/src/a.ts", "C:root:" + "a".repeat(40)]);
  // 方括号里只留程序核对过的引用；模型写进去的行号是它自己的陈述，移到括号外。
  for (const [text, published] of [
    ["见 [F:root/src/a.ts]", "见 [F:root/src/a.ts]"],
    ["见 [F:root/src/a.ts L10-L20]", "见 [F:root/src/a.ts] L10-L20"],
    ["见 [F:root/src/a.ts L10]。", "见 [F:root/src/a.ts] L10。"],
    ["见 [F:root/src/a.ts:L3-L9] 和 [F:root/src/a.ts, L12-30]", "见 [F:root/src/a.ts] L3-L9 和 [F:root/src/a.ts] L12-30"],
    [`见 [C:root:${"a".repeat(40)}]`, `见 [C:root:${"a".repeat(40)}]`],
    ["数组 items[0] 与 [普通方括号] 不受影响", "数组 items[0] 与 [普通方括号] 不受影响"],
  ] as const) {
    assert.equal(checkedText(text, "answer", allowed), published);
    // 已规范化的文本再次核对保持不变。
    assert.equal(checkedText(published, "answer", allowed), published);
  }
  // 不带 L 前缀的结尾数字不当作行号：它可能是另一个（未读）文件名的一部分。
  for (const text of ["见 [F:root/src/b.ts]", "见 [F:root/src/b.ts L1-L2]", "见 [F:root/src/a.ts 以及其他]", "见 [K:abc:1]", `见 [C:root:${"a".repeat(40)} L1-L2]`,
    "见 [F:root/src/a.ts 12]", "见 [F:root/src/a.ts, 12-30]"]) {
    assert.throws(() => checkedText(text, "answer", allowed), (error: Error) => error instanceof ModelOutputError &&
      error.message === "模型正文引用了未读取或不存在的证据" && error.feedback.includes("answer"), text);
  }
  assert.throws(() => checkedText("见 [F:secret/path.ts]", "answer", allowed), (error: Error) => !error.message.includes("secret/path.ts") && (error as ModelOutputError).feedback.includes("secret/path.ts"));
  assert.deepEqual(checkedEvidence(["F:root/src/a.ts"], allowed), ["F:root/src/a.ts"]);
  // evidence 列表不做行号归一：这里必须是引用本身。
  assert.throws(() => checkedEvidence(["F:root/src/a.ts L1-L2"], allowed), ModelOutputError);
  assert.throws(() => checkedEvidence([], allowed), (error: Error) => (error as ModelOutputError).feedback.includes("不能为空"));
  assert.throws(() => checkedEvidence(["F:root/src/b.ts"], allowed), (error: Error) => !error.message.includes("b.ts") && (error as ModelOutputError).feedback.includes("F:root/src/b.ts"));
});

test("补读计划：未索引文件只在提供收集器时跳过，结构/数量/行号错误始终拒绝；关键词宽松过滤", async () => fixture((cfg, index) => {
  const real = { id: "root/src/payment.js", startLine: 1, endLine: 5 };
  assert.throws(() => parseReads([real, { id: "root/src/missing.js" }], index, 5), /不在索引中/);
  const dropped: string[] = [];
  assert.deepEqual(parseReads([real, { id: "root/src/missing.js" }, { id: "root/../outside.js" }], index, 5, dropped), [real]);
  assert.deepEqual(dropped, ["root/src/missing.js", "root/../outside.js"]);
  for (const bad of [null, "x", [1], [{ id: "" }], [{ id: "root/src/payment.js", startLine: 0 }], [{ id: "root/src/payment.js", endLine: 1.5 }], Array.from({ length: 6 }, () => real)]) {
    assert.throws(() => parseReads(bad, index, 5, []), Error);
  }
  assert.deepEqual(parseKeywords(["refundOrder", "config-check", "a", "git log", "x".repeat(65), 5, "refundOrder", "退款", "$scope.id"]), ["refundOrder", "config-check", "退款", "$scope.id"]);
  assert.deepEqual(parseKeywords(undefined), []); assert.deepEqual(parseKeywords("refund"), []);
  assert.equal(parseKeywords(Array.from({ length: 30 }, (_, i) => `word${i}`)).length, 12);
  assert.equal(cfg.maxFormatRetries, undefined);
}));

test("补读文件全部不存在时请模型重选一次，仍不存在则不补读继续；部分存在不重试", async () => fixture(async (cfg, index) => {
  const prompts: string[] = [];
  const missing = JSON.stringify({ readFiles: [{ id: "root/src/guess.js" }], keywords: ["refundOrder"] });
  const fallback = await requestReadPlan(async (prompt) => { prompts.push(prompt); return missing; }, cfg, index, "PLAN");
  assert.equal(prompts.length, 2); assert.match(prompts[1]!, /root\/src\/guess\.js/); assert.match(prompts[1]!, /文件地图/);
  assert.deepEqual(fallback.reads, []); assert.deepEqual(fallback.dropped, ["root/src/guess.js"]); assert.deepEqual(fallback.keywords, ["refundOrder"]);

  let calls = 0;
  const corrected = await requestReadPlan(async () => ++calls === 1 ? missing : JSON.stringify({ readFiles: [{ id: "root/src/refundService.js" }] }), cfg, index, "PLAN");
  assert.equal(calls, 2); assert.deepEqual(corrected.reads, [{ id: "root/src/refundService.js" }]); assert.deepEqual(corrected.dropped, []);

  calls = 0;
  const partial = await requestReadPlan(async () => { calls++; return JSON.stringify({ readFiles: [{ id: "root/src/guess.js" }, { id: "root/src/payment.js" }] }); }, cfg, index, "PLAN");
  assert.equal(calls, 1); assert.deepEqual(partial.reads, [{ id: "root/src/payment.js" }]); assert.deepEqual(partial.dropped, ["root/src/guess.js"]);

  // 附加校验失败不是“文件不存在”，重试用尽后必须抛错，不能当成空计划放行。
  calls = 0;
  await assert.rejects(() => requestReadPlan(async () => { calls++; return missing; }, cfg, index, "PLAN", () => { throw new Error("summary-invalid"); }), /summary-invalid/);
  assert.equal(calls, 2);
  // 关闭重试时全部不存在直接按不补读继续。
  calls = 0;
  const single = await requestReadPlan(async () => { calls++; return missing; }, { ...cfg, maxFormatRetries: 0 }, index, "PLAN");
  assert.equal(calls, 1); assert.deepEqual(single.reads, []);
}));

test("关键词只调整源码排序：原文命中加分、无关键词结果不变、固定边界拒绝、不改动输入", async () => fixture((cfg, index) => {
  const { chunks } = sourceChunks(index), query = "退款 说明";
  const plain = lexicalChunks(chunks, query);
  assert.notEqual(plain[0]!.chunk.file.path, "src/refundService.js");
  assert.deepEqual(rankSourceChunks(chunks, query).map((r) => [r.chunk.id, r.score, r.reason]), plain.map((r) => [r.chunk.id, r.score, r.reason]));
  assert.equal(boostExactTerms(plain, []), plain); assert.equal(boostExactTerms(plain, ["ab", "zz"]), plain);
  const snapshot = plain.map((r) => [r.chunk.id, r.score, r.reason]);
  const boosted = rankSourceChunks(chunks, query, { searchTerms: ["refundOrder"] });
  assert.equal(boosted[0]!.chunk.file.path, "src/refundService.js"); assert.equal(boosted[0]!.reason, "bm25+keyword");
  assert.deepEqual(plain.map((r) => [r.chunk.id, r.score, r.reason]), snapshot);
  assert.equal(boosted.length, plain.length);
  // 大小写不敏感，且只认完整关键词：refundOrders 不是原文子串。只加分不改其他片段。
  const upper = boostExactTerms(plain, ["REFUNDORDER"]), hit = (rows: typeof plain) => rows.find((r) => r.chunk.file.path === "src/refundService.js")!;
  assert.ok(hit(upper).score > hit(plain).score); assert.equal(hit(upper).reason, "bm25+keyword");
  assert.ok(upper.filter((r) => r.chunk.file.path !== "src/refundService.js").every((r) => r.score === plain.find((p) => p.chunk.id === r.chunk.id)!.score));
  assert.deepEqual(boostExactTerms(plain, ["refundOrders"]).map((r) => r.chunk.id), plain.map((r) => r.chunk.id));

  assert.equal(lexicalQuery(query), query); assert.equal(lexicalQuery(query, { searchTerms: [] }), query);
  assert.equal(lexicalQuery(query, { searchTerms: ["a1", "b2"] }), `${query}\na1 b2`);
  const boundary = { repositories: ["root"], files: index.files.map((f) => f.id), memoryReferences: [] };
  assert.throws(() => lexicalQuery(query, { searchTerms: ["refundOrder"], boundary }), /受限检索/);
  // 绕过 lexicalQuery、直接带着已排序片段装配时，固定边界同样拒绝关键词。
  assert.throws(() => assembleContext(index, query, cfg, [], plain, chunks.length, 0, { lexicalOnly: true, boundary, searchTerms: ["refundOrder"] }), /受限检索不接受模型提供的检索关键词/);

  const without = projectContext(index, query, cfg, [], { lexicalOnly: true });
  const withTerms = projectContext(index, query, cfg, [], { lexicalOnly: true, searchTerms: ["refundOrder"] });
  assert.equal(without.trace.searchTerms, undefined); assert.deepEqual(withTerms.trace.searchTerms, ["refundOrder"]);
  // 场景输入摘要仍是原问题，关键词没有混进任务输入。
  assert.equal(withTerms.trace.queryHash, without.trace.queryHash);
  assert.equal(withTerms.trace.selected[0]!.file, "root/src/refundService.js");
}));

test("模型选对文件但行号没选中时，文件内关键词原文所在片段优先入选；已被补读范围覆盖或无关键词时不重复", async () => fixture((cfg, index) => {
  const query = "退款 说明", lexicalOnly = true, id = "root/src/payment.js";
  const reasons = (reads: { id: string; startLine?: number; endLine?: number }[], searchTerms?: string[]) =>
    projectContext(index, query, cfg, reads, { lexicalOnly, ...(searchTerms ? { searchTerms } : {}) }).trace.selected.filter((span) => span.file === id);
  // paymentTotal 只出现在文件末尾；模型只要了前 5 行。
  const hit = reasons([{ id, startLine: 1, endLine: 5 }], ["paymentTotal"]);
  assert.equal(hit[0]!.reason, "keyword-in-requested-file"); assert.ok(hit[0]!.endLine >= 121);
  assert.ok(hit.some((span) => span.reason === "explicit-read" && span.startLine === 1 && span.endLine === 5));
  // 没有关键词、关键词不在该文件、或补读范围已覆盖命中片段时，不产生这类片段。
  for (const spans of [reasons([{ id, startLine: 1, endLine: 5 }]), reasons([{ id, startLine: 1, endLine: 5 }], ["refundOrder"]), reasons([{ id }], ["paymentTotal"]),
    reasons([], ["paymentTotal"])]) assert.ok(!spans.some((span) => span.reason === "keyword-in-requested-file"));
  // 关键词命中的是别的文件：不因为它被点名补读而越过文件边界。
  const other = projectContext(index, query, cfg, [{ id, startLine: 1, endLine: 5 }], { lexicalOnly, searchTerms: ["refundOrder"] }).trace.selected;
  assert.ok(!other.some((span) => span.reason === "keyword-in-requested-file"));
}));

test("ask 全流程：计划里不存在的文件被跳过并记入轨迹，回答格式错误后带意见重试成功", async () => fixture(async (cfg, index) => {
  const prompts: string[] = [];
  const answer = await answerProject(index, cfg, "退款 说明", async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return JSON.stringify({ readFiles: [{ id: "root/src/refundService.js" }, { id: "root/src/guess.js" }], keywords: ["refundOrder"] });
    if (prompts.length === 2) return '{"answer":"private-draft-marker"}\n{"evidence":["F:root/src/refundService.js"],"uncertainties":[]}';
    return JSON.stringify({ answer: "退款由 refundOrder 处理 [F:root/src/refundService.js L1-L1]。", evidence: ["F:root/src/refundService.js"], uncertainties: [] });
  });
  assert.equal(prompts.length, 3);
  assert.match(prompts[0]!, /keywords/);
  assert.match(prompts[2]!, /输出校验/); assert.ok(!prompts[2]!.includes("private-draft-marker"));
  assert.match(answer, /refundOrder 处理 \[F:root\/src\/refundService\.js\] L1-L1。/);
  const latest = JSON.parse(fs.readFileSync(path.join(cfg.output, "latest-ask.json"), "utf8")) as { file: string };
  const traces = JSON.parse(fs.readFileSync(path.join(cfg.output, path.dirname(latest.file), "retrieval.json"), "utf8")) as { searchTerms?: string[]; unavailable: string[] }[];
  assert.equal(traces.length, 2); assert.equal(traces[0]!.searchTerms, undefined); assert.deepEqual(traces[1]!.searchTerms, ["refundOrder"]);
  assert.ok(traces[1]!.unavailable.some((note) => note.includes("root/src/guess.js")));

  // 两次都引用没读过的文件：重试用尽后失败，不发布，旧成功结果保持。
  const before = fs.readFileSync(path.join(cfg.output, "latest-ask.json"), "utf8"); let calls = 0;
  await assert.rejects(() => answerProject(index, cfg, "退款 说明", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] })
    : JSON.stringify({ answer: "x [F:root/src/never-read.js]", evidence: ["F:root/src/refundService.js"], uncertainties: [] })), /未读取或不存在/);
  assert.equal(calls, 3); assert.equal(fs.readFileSync(path.join(cfg.output, "latest-ask.json"), "utf8"), before);
}));

test("develop：计划有疑问但选了补读文件时先补读；search 不匹配按具体意见重试后产出补丁", async () => fixture(async (cfg, index) => {
  const prompts: string[] = [];
  const edit = (search: string) => JSON.stringify({ summary: "返回值加一", questions: [], edits: [{ file: "root/src/refundService.js", operation: "replace",
    search, replace: "return order.total + 1;", reason: "需求", evidence: ["F:root/src/refundService.js"] }] });
  const result = await developProject(index, cfg, "refundOrder 返回值加一", async (prompt) => {
    prompts.push(prompt);
    if (prompts.length === 1) return JSON.stringify({ summary: "修改退款返回值", readFiles: [{ id: "root/src/refundService.js" }], keywords: ["refundOrder"], questions: ["需要确认当前返回表达式"] });
    return edit(prompts.length === 2 ? "return order.totals;" : "return order.total;");
  });
  assert.equal(result.status, "unverified", result.error); assert.equal(prompts.length, 3);
  assert.deepEqual(result.changedFiles, ["root/src/refundService.js"]); assert.deepEqual(result.questions, []);
  assert.match(prompts[2]!, /找不到/); assert.ok(!prompts[2]!.includes("order.totals"));
  assert.match(fs.readFileSync(path.join(result.directory, "patches", "root.patch"), "utf8"), /\+export function refundOrder\(order\) \{ return order\.total \+ 1; \}/);
  assert.equal(fs.readFileSync(path.join(cfg.root, "src", "refundService.js"), "utf8"), "export function refundOrder(order) { return order.total; }\n");

  // 没有任何补读可做的疑问仍然停在澄清，不调用第二次模型。
  let calls = 0;
  const unclear = await developProject(index, cfg, "含糊需求", async () => { calls++; return JSON.stringify({ summary: "需要确认", readFiles: [], questions: ["范围是什么？"] }); });
  assert.equal(unclear.status, "needs-clarification"); assert.equal(calls, 1); assert.deepEqual(unclear.questions, ["范围是什么？"]);

  // 关闭重试后，第一次不匹配就失败且不产生补丁。
  calls = 0;
  const strict = await developProject(index, { ...cfg, maxFormatRetries: 0 }, "refundOrder 返回值加一", async () => ++calls === 1
    ? JSON.stringify({ summary: "修改", readFiles: [], questions: [] }) : edit("return order.totals;"));
  assert.equal(strict.status, "failed"); assert.equal(calls, 2); assert.equal(strict.changedFiles.length, 0);
}));
