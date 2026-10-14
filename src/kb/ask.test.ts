/**
 * K4' 知识库问答测试。
 *
 * 重点测两类：
 *   1. 检索排序逻辑（纯函数，可精确验证）
 *   2. AI 输出解析（AI 输出不可控，解析器是唯一入口）
 *
 * 运行: node --test dist/kb/ask.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { KbSearch, tokenize } from "./search";
import { parseAskOutput, buildAskPrompt } from "./ask";
import { SwitchGuard, defaultSwitches } from "../switches";
import type { KbCommit } from "./extract";

// ---------------------------------------------------------------- 分词

test("tokenize: 中文 2-gram", () => {
  const t = tokenize("合同列表");
  assert.ok(t.has("合同"), "应含「合同」");
  assert.ok(t.has("同列"), "应含「同列」");
  assert.ok(t.has("列表"), "应含「列表」");
});

test("tokenize: 英文单词", () => {
  const t = tokenize("ConContract getList");
  assert.ok(t.has("concontract"));
  assert.ok(t.has("getlist"));
});

test("tokenize: 中英混合", () => {
  const t = tokenize("合同 ConContract 筛选");
  assert.ok(t.has("合同"));
  assert.ok(t.has("concontract"));
  assert.ok(t.has("筛选"));
});

test("tokenize: 单字不成词（避免噪音）", () => {
  const t = tokenize("甲乙丙");
  assert.ok(!t.has("甲"), "单个汉字不应入索引");
  assert.ok(t.has("甲乙"), "2-gram 应该入索引");
});

// ---------------------------------------------------------------- 检索

function mkCommit(over: Partial<KbCommit>): KbCommit {
  return {
    sha: "abc",
    repo: "pm",
    date: "2026-09-24",
    author: "Example Developer",
    subject: "示例项目 合同列表多条件筛选",
    body: "",
    project: "示例项目",
    requirement: "合同列表多条件筛选",
    files: [{ path: "src/ConContractImpl.java", add: 10, del: 1, domain: "contract", layer: "service" }],
    add: 10,
    del: 1,
    ...over,
  };
}

test("检索：精确匹配排第一", () => {
  const cs: KbCommit[] = [
    mkCommit({}),                                                      // 完全匹配
    mkCommit({ sha: "b", requirement: "合同付款", subject: "示例项目 合同付款" }),      // 部分匹配
    mkCommit({ sha: "c", requirement: "导出Excel", subject: "示例项目 导出Excel" }),  // 不匹配
  ];
  const s = new KbSearch(cs);
  const hits = s.search("合同列表多条件筛选", 3);
  // 不相关的「导出Excel」不应被检索到（检索只返回有共同词的）
  assert.equal(hits.length, 2, "只应返回有共同词的需求");
  assert.equal(hits[0]?.requirement, "合同列表多条件筛选", "完全匹配应排第一");
});

test("检索：时效性影响排序（新的优先）", () => {
  const old = mkCommit({
    sha: "old", requirement: "合同筛选条件调整", subject: "示例项目 合同筛选条件调整",
    date: "2022-01-01",
  });
  const neu = mkCommit({
    sha: "neu", requirement: "合同筛选条件调整", subject: "示例项目 合同筛选条件调整",
    date: "2026-09-24",
  });
  const s = new KbSearch([old, neu]);
  const hits = s.search("合同筛选条件", 2);
  // 两条需求名相同会合并 —— 改成不同名
  const s2 = new KbSearch([
    mkCommit({ sha: "o", requirement: "合同筛选", subject: "示例项目 合同筛选", date: "2022-01-01" }),
    mkCommit({ sha: "n", requirement: "合同筛选优化", subject: "示例项目 合同筛选优化", date: "2026-09-24" }),
  ]);
  const h2 = s2.search("合同筛选", 2);
  assert.equal(h2.length, 2);
  const a = h2[0], b = h2[1];
  assert.ok(a && b && a.lastDate > b.lastDate, "较新的应排前面");
  void hits;
});

test("检索：跨仓库需求合并为一条", () => {
  const cs: KbCommit[] = [
    mkCommit({ sha: "p1", repo: "pm" }),
    mkCommit({ sha: "c1", repo: "common" }),
  ];
  const s = new KbSearch(cs);
  assert.equal(s.size, 1, "同一需求应合并");
  const hits = s.search("合同列表", 5);
  assert.equal(hits[0]?.repos.length, 2);
  assert.deepEqual(hits[0]?.repos, ["common", "pm"]);
});

test("检索：命中文件路径也能找到", () => {
  const s = new KbSearch([
    mkCommit({ requirement: "某个改动", subject: "示例项目 某个改动",
      files: [{ path: "src/main/java/com/xx/ConContractMapper.java", add: 5, del: 0, domain: "contract", layer: "mapper" }] }),
  ]);
  const hits = s.search("ConContractMapper", 3);
  assert.equal(hits.length, 1, "应能通过文件路径命中");
});

test("检索：空查询返回空", () => {
  const s = new KbSearch([mkCommit({})]);
  assert.deepEqual(s.search("", 5), []);
});

test("检索：无匹配返回空", () => {
  const s = new KbSearch([mkCommit({})]);
  assert.deepEqual(s.search("完全不相关的词xyzabc", 5), []);
});

test("检索：命中推翻类词的需求被标记", () => {
  const s = new KbSearch([
    mkCommit({ sha: "a", requirement: "回退合同附件改造", subject: "示例项目 回退合同附件改造" }),
  ]);
  const hits = s.search("合同附件", 3);
  assert.equal(hits[0]?.superseded, true);
});

test("检索：覆盖度反映命中比例", () => {
  const s = new KbSearch([
    mkCommit({ sha: "a", requirement: "合同列表多条件筛选", subject: "x" }),
    mkCommit({ sha: "b", requirement: "合同导出", subject: "x" }),
  ]);
  const hits = s.search("合同列表筛选", 3);
  const full = hits.find((h) => h.requirement === "合同列表多条件筛选");
  const part = hits.find((h) => h.requirement === "合同导出");
  assert.ok(full && part);
  assert.ok(full.coverage > part.coverage, "命中词多的覆盖度应更高");
});

// ---------------------------------------------------------------- AI 输出解析

test("解析：标准格式", () => {
  const raw = `===ANSWER===
合同状态字段是 conState，String 类型。

===CONFIDENCE===
high

===BASED_ON===
依据 ConContract.java`;
  const r = parseAskOutput(raw);
  assert.equal(r.ok, true);
  assert.ok(r.answer?.includes("conState"));
  assert.equal(r.confidence, "high");
  assert.equal(r.basedOn, "依据 ConContract.java");
});

test("解析：缺少 ANSWER 段 → 失败", () => {
  const r = parseAskOutput("===CONFIDENCE===\nhigh");
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /ANSWER/);
});

test("解析：空输出 → 失败", () => {
  assert.equal(parseAskOutput("").ok, false);
});

test("解析：置信度缺失 → null（不猜）", () => {
  const r = parseAskOutput("===ANSWER===\n有内容");
  assert.equal(r.ok, true);
  assert.equal(r.confidence, null);
});

test("解析：多行回答完整保留", () => {
  const raw = `===ANSWER===
第一行
第二行

- 列表项

===CONFIDENCE===
medium`;
  const r = parseAskOutput(raw);
  assert.ok(r.answer?.includes("第一行"));
  assert.ok(r.answer?.includes("列表项"));
});

// ---------------------------------------------------------------- 提示词构造

test("提示词：包含问题与两类材料", () => {
  const hits = new KbSearch([mkCommit({})]).search("合同", 3);
  const p = buildAskPrompt("合同怎么筛", hits, [
    { path: "A.java", content: "class A {}", truncated: false },
  ]);
  assert.ok(p.includes("合同怎么筛"), "应含问题");
  assert.ok(p.includes("知识库"), "应含知识库材料段");
  assert.ok(p.includes("当前代码"), "应含当前代码材料段");
  assert.ok(p.includes("class A {}"), "应含文件内容");
});

test("提示词：材料为空时明确说明（防编造）", () => {
  const p = buildAskPrompt("随便问", [], []);
  assert.ok(p.includes("未检索到相关历史需求"));
  assert.ok(p.includes("未找到可读的相关文件"));
});

test("提示词：标注被推翻的需求", () => {
  const hits = new KbSearch([
    mkCommit({ requirement: "回退合同附件改造", subject: "x" }),
  ]).search("合同附件", 3);
  const p = buildAskPrompt("合同附件", hits, []);
  assert.ok(p.includes("推翻") || p.includes("作废"), "应标注可能已作废");
});

// ---------------------------------------------------------------- 开关

test("开关：canAskKb 需要 kb + resolve.ai", () => {
  const c = defaultSwitches();
  c.master = true;
  const g1 = new SwitchGuard(c);
  assert.equal(g1.canAskKb().allowed, false, "kb 关时应拒绝");

  c.kb = true;
  const g2 = new SwitchGuard(c);
  assert.equal(g2.canAskKb().allowed, false, "ai 关时应拒绝");
  assert.match(g2.canAskKb().reason, /resolve\.ai=false/);

  c.resolve.ai = true;
  const g3 = new SwitchGuard(c);
  assert.equal(g3.canAskKb().allowed, true, "两者都开时应允许");
});

test("开关：canAskKb 不受 resolve.enabled 影响", () => {
  // ★ 这是刻意设计：问答是人工主动发起，与自动消解无关
  const c = defaultSwitches();
  c.master = true;
  c.kb = true;
  c.resolve.ai = true;
  c.resolve.enabled = false; // 消解流程关闭
  const g = new SwitchGuard(c);
  assert.equal(g.canAskKb().allowed, true, "问答不应依赖 resolve.enabled");
});

test("开关：总开关关闭时问答也拒绝", () => {
  const c = defaultSwitches();
  c.master = false;
  c.kb = true;
  c.resolve.ai = true;
  const g = new SwitchGuard(c);
  const d = g.canAskKb();
  assert.equal(d.allowed, false);
  assert.match(d.reason, /master=false/);
});
