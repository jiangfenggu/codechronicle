/**
 * P3b AI 输出解析测试。
 *
 * ★ 为什么这组测试重要：
 *   AI 的输出是不可控的（可能加 markdown 代码块、可能漏字段、可能编造）。
 *   解析器是唯一入口，它出错就意味着错的内容进入门禁流程。
 *   任何解析失败都必须走 uncertain 降级，绝不"猜一下"。
 *
 * 运行: node --test dist/resolve/ai.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAiOutput } from "../resolve/ai";

// 一个"标准格式"的 AI 输出
const GOOD = `===DECISION===
auto-merge

===MERGED===
class A {
    void f() {
    }

    void remoteNew() {
    }

    void localNew() {
    }
}

===KEPT_REMOTE===
void remoteNew() {

===KEPT_LOCAL===
void localNew() {

===CONFIDENCE===
high

===RATIONALE===
双方新增不同方法，可共存`;

test("解析：标准格式", () => {
  const r = parseAiOutput(GOOD);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.decision, "auto-merge");
  assert.ok(r.merged?.includes("remoteNew"));
  assert.ok(r.merged?.includes("localNew"));
  assert.equal(r.confidence, "high");
  assert.deepEqual(r.keptRemote, ["void remoteNew() {"]);
  assert.deepEqual(r.keptLocal, ["void localNew() {"]);
  assert.equal(r.rationale, "双方新增不同方法，可共存");
});

test("解析：suggest-only 时 MERGED 为 NONE", () => {
  const raw = `===DECISION===
suggest-only

===MERGED===
NONE

===CONFIDENCE===
low

===RATIONALE===
涉及删除，需人工`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, true);
  assert.equal(r.decision, "suggest-only");
  assert.equal(r.merged, null);
  assert.equal(r.confidence, "low");
});

test("解析：uncertain", () => {
  const raw = `===DECISION===
uncertain

===MERGED===
NONE

===CONFIDENCE===
low

===RATIONALE===
无法判断语义`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, true);
  assert.equal(r.decision, "uncertain");
});

test("【对抗】auto-merge 但 MERGED 为空 → 必须判失败", () => {
  const raw = `===DECISION===
auto-merge

===MERGED===
NONE

===CONFIDENCE===
high`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /auto-merge 但未给出/);
});

test("【对抗】缺少 DECISION 段 → 失败，不猜", () => {
  const raw = `===MERGED===
class A {}

===CONFIDENCE===
high`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /DECISION/);
});

test("【对抗】无法识别的 DECISION 值 → 失败", () => {
  const raw = `===DECISION===
yes please merge it

===MERGED===
class A {}`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, false);
  assert.match(r.error ?? "", /无法识别/);
});

test("【对抗】空输出 → 失败", () => {
  assert.equal(parseAiOutput("").ok, false);
  assert.equal(parseAiOutput("   \n  ").ok, false);
});

test("容错：AI 用 markdown 代码块包裹 MERGED → 应自动剥离", () => {
  const raw = `===DECISION===
auto-merge

===MERGED===
\`\`\`java
class A {
}
\`\`\`

===CONFIDENCE===
high

===RATIONALE===
ok`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, true);
  assert.equal(r.merged, "class A {\n}");
});

test("容错：KEPT_* 写成带 - 的列表 → 应剥离前缀", () => {
  const raw = `===DECISION===
auto-merge

===MERGED===
a
b

===KEPT_REMOTE===
- line one
- line two

===KEPT_LOCAL===
* local one

===CONFIDENCE===
high`;
  const r = parseAiOutput(raw);
  assert.deepEqual(r.keptRemote, ["line one", "line two"]);
  assert.deepEqual(r.keptLocal, ["local one"]);
});

test("容错：KEPT_* 为 NONE / 空 → 空数组", () => {
  const raw = `===DECISION===
auto-merge

===MERGED===
x

===KEPT_REMOTE===
NONE

===KEPT_LOCAL===

===CONFIDENCE===
high`;
  const r = parseAiOutput(raw);
  assert.deepEqual(r.keptRemote, []);
  assert.deepEqual(r.keptLocal, []);
});

test("容错：小写/大写 DECISION 均可识别", () => {
  for (const v of ["auto-merge", "AUTO-MERGE", "Auto-Merge", "auto_merge"]) {
    const raw = `===DECISION===\n${v}\n\n===MERGED===\nx\n\n===CONFIDENCE===\nhigh`;
    const r = parseAiOutput(raw);
    assert.equal(r.decision, "auto-merge", `应识别 ${v}`);
  }
});

test("容错：置信度缺失 → confidence 为 null（门禁 4 会拦住）", () => {
  const raw = `===DECISION===
auto-merge

===MERGED===
x`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, true);
  assert.equal(r.confidence, null);
});

test("【重要】AI 输出含冲突标记 → 解析器不拦，交给门禁 1", () => {
  // 解析器只负责解析，安全问题由门禁负责（职责分离）
  const raw = `===DECISION===
auto-merge

===MERGED===
<<<<<<< Updated upstream
X
=======
Y
>>>>>>> Stashed changes

===CONFIDENCE===
high`;
  const r = parseAiOutput(raw);
  assert.equal(r.ok, true, "解析应成功");
  assert.ok(r.merged?.includes("<<<<<<<"), "内容原样保留，由门禁 1 拦截");
});
