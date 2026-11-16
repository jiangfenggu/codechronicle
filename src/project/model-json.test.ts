/** 模型 JSON 解析的容错边界：只接受唯一、完整的顶层对象，不修补也不替模型挑选。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { jsonObject } from "./model";

test("严格JSON与单层围栏保持原行为", () => {
  assert.deepEqual(jsonObject('{"a":1}'), { a: 1 });
  assert.deepEqual(jsonObject('  {"a":{"b":[1,2]}}\n'), { a: { b: [1, 2] } });
  assert.deepEqual(jsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(jsonObject('```\n{"a":1}\n```'), { a: 1 });
  assert.throws(() => jsonObject("[1,2]"), /必须是 JSON 对象/);
  assert.throws(() => jsonObject('"text"'), /必须是 JSON 对象/);
  assert.throws(() => jsonObject("null"), /必须是 JSON 对象/);
});

test("JSON前后带说明、思考段或围栏后缀时取用唯一的顶层对象", () => {
  assert.deepEqual(jsonObject('好的，结果如下：\n{"answer":"x","evidence":["F:root/a.ts"]}\n以上。'), { answer: "x", evidence: ["F:root/a.ts"] });
  assert.deepEqual(jsonObject('```json\n{"readFiles":[]}\n```\n如需更多文件请告知。'), { readFiles: [] });
  assert.deepEqual(jsonObject('<think>先看入口</think>\n{"readFiles":[{"id":"root/a.ts"}]}'), { readFiles: [{ id: "root/a.ts" }] });
  // 字符串里的花括号、引号转义和反斜杠不影响边界定位。
  const tricky = { search: 'if (a) { return "}"; }', replace: 'x = "\\\\{";', note: "a\\" };
  assert.deepEqual(jsonObject(`说明文字\n${JSON.stringify(tricky)}\n结束`), tricky);
  // 说明文字里不是 JSON 的花括号片段被整体跳过。
  assert.deepEqual(jsonObject('调用 foo() { bar } 之后：{"a":1}'), { a: 1 });
});

test("多个候选、截断、损坏或只有内层对象时拒绝，错误不回显响应正文", () => {
  const rejected = [
    'private-response-marker is not JSON',
    '{"a":1}\n{"b":2}',
    '方案一 {"a":1} 方案二 {"a":2}',
    'private-response-marker {"edits":[{"file":"root/a.ts","search":"x"}',
    'private-response-marker {"edits":[{"file":"root/a.ts"},],}',
    'private-response-marker {"a":1,}',
    "private-response-marker {'a':1}",
    'private-response-marker [{"a":1}]x',
    "",
  ];
  for (const raw of rejected) {
    assert.throws(() => jsonObject(raw), (error: Error) => /不是有效 JSON/.test(error.message) && !error.message.includes("private-response-marker"), raw);
  }
});
