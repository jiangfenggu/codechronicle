/**
 * K5 / K6 测试（输出解析 + 开关）。
 *
 * ★ 重点：AI 输出不可控，解析器是唯一入口。
 *   解析失败必须走"失败"分支，绝不产出半成品。
 *
 * 运行: node --test dist/kb/audit.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAuditOutput, buildAuditPrompt } from "./audit";
import { parseGenOutput, buildGenPrompt } from "./gen";
import { SwitchGuard, defaultSwitches } from "../switches";

// ================================================================
//  K5 审计解析
// ================================================================

const AUDIT_OK = `===SUMMARY===
向 ConContract 添加三个字段支持补充合同更改乙方单位。

===FINDINGS===
high | 空指针 | ConContractImpl.java:120 | 未判空直接调用 getConName()

===COMPLETENESS===
未发现明显遗漏

===CONFIDENCE===
high`;

test("审计解析：标准格式", () => {
  const r = parseAuditOutput(AUDIT_OK);
  assert.equal(r.ok, true, r.error);
  assert.ok(r.summary?.includes("三个字段"));
  assert.equal(r.findings.length, 1);
  assert.equal(r.findings[0]?.level, "high");
  assert.equal(r.findings[0]?.kind, "空指针");
  assert.equal(r.findings[0]?.evidence, "ConContractImpl.java:120");
  assert.equal(r.completeness, "未发现明显遗漏");
  assert.equal(r.confidence, "high");
});

test("审计解析：FINDINGS 为 NONE → 空数组", () => {
  const raw = `===SUMMARY===
小改动

===FINDINGS===
NONE

===CONFIDENCE===
high`;
  const r = parseAuditOutput(raw);
  assert.equal(r.ok, true);
  assert.deepEqual(r.findings, []);
});

test("审计解析：多条 findings", () => {
  const raw = `===SUMMARY===
x

===FINDINGS===
high | SQL | A.java:10 | 拼接 SQL
medium | 事务 | B.java:20 | 多表写入无事务
low | 规范 | C.java:30 | 魔法值
info | 补充 | D.java:40 | 可读性

===CONFIDENCE===
medium`;
  const r = parseAuditOutput(raw);
  assert.equal(r.findings.length, 4);
  assert.deepEqual(
    r.findings.map((f) => f.level),
    ["high", "medium", "low", "info"],
  );
});

test("审计解析：等级识别容错（大小写/中文）", () => {
  const raw = `===SUMMARY===
x
===FINDINGS===
HIGH | SQL | A:1 | 问题
Medium | 事务 | B:2 | 问题
===CONFIDENCE===
high`;
  const r = parseAuditOutput(raw);
  assert.equal(r.findings[0]?.level, "high");
  assert.equal(r.findings[1]?.level, "medium");
});

test("审计解析：缺 SUMMARY → 失败", () => {
  const r = parseAuditOutput("===FINDINGS===\nNONE");
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /SUMMARY/);
});

test("审计解析：空输出 → 失败", () => {
  assert.equal(parseAuditOutput("").ok, false);
});

test("审计解析：findings 格式不对的行被忽略（不崩）", () => {
  const raw = `===SUMMARY===
x
===FINDINGS===
这一行没有分隔符
high | SQL | A:1 | 正常行

===CONFIDENCE===
high`;
  const r = parseAuditOutput(raw);
  assert.equal(r.ok, true);
  assert.equal(r.findings.length, 1, "只保留格式正确的行");
});

test("审计提示词：包含元信息与 diff", () => {
  const p = buildAuditPrompt(
    { repo: "pm", sha: "abc", author: "张三", date: "2026-01-01",
      subject: "示例项目 测试", body: "", fileCount: 2, add: 10, del: 3 },
    "+ new line",
  );
  assert.ok(p.includes("pm"));
  assert.ok(p.includes("张三"));
  assert.ok(p.includes("+ new line"));
  assert.ok(p.includes("43%") || p.includes("只改一层"), "应含防误判提示");
});

// ================================================================
//  K6 生成解析
// ================================================================

const GEN_OK = `===REQTYPE===
已有接口增加筛选条件

===CHANGES===
common/src/.../ConContractRequest.java | 修改 | 新增 includeConTypeStr 字段 | 历史同类需求也改此文件 | ConContractRequest.java:50
projectProducer/.../ConContractMapper.xml | 修改 | WHERE 增加 con_type 条件 | 现有 XML 已有同类 if | NONE

===SNIPPET===
---FILE: common/src/.../ConContractRequest.java
---NOTE: 加在类末尾
---CODE:
private String includeConTypeStr;
---END

===QUESTIONS===
- 筛选是单选还是多选？
- 是否需要新增 DTO？

===RISK===
涉及表结构变更，需确认数据库脚本

===CONFIDENCE===
medium`;

test("生成解析：标准格式", () => {
  const r = parseGenOutput(GEN_OK);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.reqType, "已有接口增加筛选条件");
  assert.equal(r.changes.length, 2);
  assert.equal(r.changes[0]?.action, "修改");
  assert.equal(r.changes[0]?.path, "common/src/.../ConContractRequest.java");
  assert.equal(r.snippets.length, 1);
  assert.ok(r.snippets[0]?.code.includes("includeConTypeStr"));
  assert.equal(r.questions.length, 2);
  assert.ok(r.riskNotes?.includes("表结构"));
  assert.equal(r.confidence, "medium");
});

test("生成解析：动作识别（新增/修改/可能需改）", () => {
  const raw = `===REQTYPE===
x
===CHANGES===
A.java | 新增 | 建新类 | 需要 | NONE
B.java | 修改 | 改方法 | 需要 | NONE
C.java | 可能需改 | 待确认 | 不确定 | NONE
===CONFIDENCE===
low`;
  const r = parseGenOutput(raw);
  assert.deepEqual(
    r.changes.map((c) => c.action),
    ["新增", "修改", "可能需改"],
  );
});

test("生成解析：多个代码片段", () => {
  const raw = `===REQTYPE===
x
===CHANGES===
A.java | 修改 | y | z | NONE
===SNIPPET===
---FILE: A.java
---NOTE: 位置一
---CODE:
int a = 1;
---END
---FILE: B.java
---NOTE: 位置二
---CODE:
int b = 2;
---END
===CONFIDENCE===
high`;
  const r = parseGenOutput(raw);
  assert.equal(r.snippets.length, 2);
  assert.equal(r.snippets[0]?.path, "A.java");
  assert.ok(r.snippets[0]?.code.includes("int a = 1"));
  assert.equal(r.snippets[1]?.path, "B.java");
});

test("生成解析：QUESTIONS 为 NONE → 空数组", () => {
  const raw = `===REQTYPE===
x
===CHANGES===
A.java | 修改 | y | z | NONE
===QUESTIONS===
NONE
===CONFIDENCE===
high`;
  const r = parseGenOutput(raw);
  assert.deepEqual(r.questions, []);
});

test("生成解析：无 snippets 段也不崩", () => {
  const raw = `===REQTYPE===
x
===CHANGES===
A.java | 修改 | y | z | NONE
===CONFIDENCE===
high`;
  const r = parseGenOutput(raw);
  assert.equal(r.ok, true);
  assert.deepEqual(r.snippets, []);
});

test("生成解析：完全无格式 → 失败", () => {
  const r = parseGenOutput("这是一段随便的文字");
  assert.equal(r.ok, false);
});

test("生成解析：空输出 → 失败", () => {
  assert.equal(parseGenOutput("").ok, false);
});

test("生成解析：CHANGES 列数不足的行被忽略", () => {
  const raw = `===REQTYPE===
x
===CHANGES===
A.java | 修改
B.java | 修改 | 改什么 | 为什么 | NONE
===CONFIDENCE===
high`;
  const r = parseGenOutput(raw);
  assert.equal(r.changes.length, 1, "列数不足的行应被跳过");
  assert.equal(r.changes[0]?.path, "B.java");
});

test("生成提示词：含需求、历史、代码、规范", () => {
  const p = buildGenPrompt("合同增加筛选", [], [], {});
  assert.ok(p.includes("合同增加筛选"));
  assert.ok(p.includes("未找到相似的历史需求"));
  assert.ok(p.includes("未找到可参考的当前代码"));
  assert.ok(p.includes("Java") || p.includes("分层"), "应含项目规范");
});

test("生成提示词：强调「不是完整代码」", () => {
  const p = buildGenPrompt("x", [], [], {});
  assert.ok(
    p.includes("不可能产出") || p.includes("不是可运行的完整代码") || p.includes("片段"),
    "提示词应明确产出定位",
  );
});

// ================================================================
//  开关：canUseAiTools
// ================================================================

test("开关：canUseAiTools 不依赖 resolve.enabled", () => {
  // ★ 关键设计：审计/生成/问答是人工主动发起的只读功能，
  //   不应因为"没开自动消解"而不可用
  const c = defaultSwitches();
  c.master = true;
  c.resolve.ai = true;
  c.resolve.enabled = false; // 自动消解关闭
  const g = new SwitchGuard(c);
  assert.equal(g.canUseAiTools().allowed, true, "应允许 AI 辅助工具");
  assert.equal(g.canUseAi().allowed, false, "但自动消解仍不允许");
});

test("开关：canUseAiTools 需要 resolve.ai", () => {
  const c = defaultSwitches();
  c.master = true;
  c.resolve.ai = false;
  const g = new SwitchGuard(c);
  assert.equal(g.canUseAiTools().allowed, false);
  assert.match(g.canUseAiTools().reason, /resolve\.ai=false/);
});

test("开关：canUseAiTools 受总开关约束", () => {
  const c = defaultSwitches();
  c.master = false;
  c.resolve.ai = true;
  const g = new SwitchGuard(c);
  assert.equal(g.canUseAiTools().allowed, false);
  assert.match(g.canUseAiTools().reason, /master=false/);
});

test("开关：canAskKb 需要 kb + ai", () => {
  const c = defaultSwitches();
  c.master = true;
  c.resolve.ai = true;
  c.kb = false;
  const g1 = new SwitchGuard(c);
  assert.equal(g1.canAskKb().allowed, false, "kb 关时应拒绝");

  c.kb = true;
  const g2 = new SwitchGuard(c);
  assert.equal(g2.canAskKb().allowed, true);
});
