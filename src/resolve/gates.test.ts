/**
 * P3 门禁对抗性测试 —— 测「AI 做坏事时能不能拦住」。
 *
 * ★ 这个测试比"AI 正常时能工作"重要得多。
 *   方案要求：模拟一个「坏 AI」，返回各种恶意/错误结果，验证门禁确实拦截。
 *
 * 运行: node --test dist/resolve/gates.test.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  addedLines,
  classifyConflict,
  fileTypeOf,
  isNeverAuto,
  isSubsetByCount,
  isUnordered,
  looksBinary,
  removedLines,
  sameLineSet,
  unionMerge,
  unionPureAdd,
} from "../resolve/classify";
import {
  gate1NoMarkers,
  gate2BothSidesPresent,
  gate3Structure,
  gate4Confidence,
  runAllGates,
} from "../resolve/gates";
import type { ConflictSides } from "../types";

// ---------------------------------------------------------------- 工具函数

test("addedLines: 基本新增", () => {
  assert.deepEqual(addedLines(["a", "b"], ["a", "b", "c"]), ["c"]);
});

test("addedLines: 无新增", () => {
  assert.deepEqual(addedLines(["a", "b"], ["a", "b"]), []);
});

test("addedLines: 重复行按次数计算", () => {
  // base 有 1 个 x，remote 有 2 个 x → 新增 1 个 x
  assert.deepEqual(addedLines(["x"], ["x", "x"]), ["x"]);
  assert.deepEqual(addedLines(["x", "x"], ["x"]), []);
});

test("addedLines: 忽略空行与首尾空白", () => {
  assert.deepEqual(addedLines(["a"], ["a", "   ", "  b  "]), ["b"]);
});

test("removedLines: 基本删除", () => {
  assert.deepEqual(removedLines(["a", "b", "c"], ["a", "c"]), ["b"]);
});

test("isSubsetByCount: 纯新增判定", () => {
  assert.equal(isSubsetByCount(["a", "b"], ["a", "b", "c"]), true);
  assert.equal(isSubsetByCount(["a", "b"], ["a", "c"]), false);
  assert.equal(isSubsetByCount(["a", "a"], ["a"]), false);
});

test("sameLineSet: 顺序无关的行集合比较", () => {
  assert.equal(sameLineSet(["a", "b"], ["b", "a"]), true);
  assert.equal(sameLineSet(["a", "b"], ["a", "c"]), false);
  assert.equal(sameLineSet(["a", "", "b"], ["b", "a"]), true);
});

// ---------------------------------------------------------------- 文件类型

test("fileTypeOf: 常见类型识别", () => {
  assert.equal(fileTypeOf("a/B.java"), "java");
  assert.equal(fileTypeOf("a/Mapper.xml"), "xml");
  assert.equal(fileTypeOf("pom.xml"), "pom");
  assert.equal(fileTypeOf("src/application.yml"), "yml");
  assert.equal(fileTypeOf(".gitignore"), "gitignore");
  assert.equal(fileTypeOf("db/change.sql"), "sql");
  assert.equal(fileTypeOf("i18n/messages_zh.properties"), "i18n");
  assert.equal(fileTypeOf("conf/app.properties"), "properties");
  assert.equal(fileTypeOf("build.sh"), "script");
});

test("isNeverAuto: pom/yml/sql/script 绝不自动", () => {
  assert.equal(isNeverAuto("pom"), true);
  assert.equal(isNeverAuto("yml"), true);
  assert.equal(isNeverAuto("sql"), true);
  assert.equal(isNeverAuto("script"), true);
  assert.equal(isNeverAuto("java"), false);
  assert.equal(isNeverAuto("xml"), false);
});

test("isUnordered: 只有 gitignore 与 i18n", () => {
  assert.equal(isUnordered("gitignore"), true);
  assert.equal(isUnordered("i18n"), true);
  assert.equal(isUnordered("properties"), false);
  assert.equal(isUnordered("java"), false);
});

test("looksBinary: 检测二进制", () => {
  assert.equal(looksBinary("normal text\n"), false);
  assert.equal(looksBinary("abc\0def"), true);
});

// ---------------------------------------------------------------- 分类

function sides(file: string, base: string, remote: string, local: string): ConflictSides {
  return { file, base, remote, local, source: "index-stage" };
}

test("分类 A-pure-add: 双方纯新增", () => {
  const c = classifyConflict(
    sides("A.java", "a\nb\n", "a\nX\nb\n", "a\nb\nY\n"),
  );
  assert.equal(c.cls, "A-pure-add");
  assert.equal(c.layer, 3);
  assert.equal(c.hasDeletion, false);
  assert.deepEqual(c.remoteAdded, ["X"]);
  assert.deepEqual(c.localAdded, ["Y"]);
});

test("分类 E-has-deletion: 任一方有删除 → 绝不自动", () => {
  const c = classifyConflict(sides("A.java", "a\nb\nc\n", "a\nc\n", "a\nb\n"));
  assert.equal(c.cls, "E-has-deletion");
  assert.equal(c.layer, 5);
  assert.equal(c.hasDeletion, true);
});

test("分类 E: 本地有删除也算", () => {
  const c = classifyConflict(sides("A.java", "a\nb\n", "a\nb\n", "a\n"));
  assert.equal(c.cls, "E-has-deletion");
  assert.equal(c.layer, 5);
});

test("分类 B-unordered: .gitignore 走 union", () => {
  const c = classifyConflict(sides(".gitignore", "a\n", "a\nx\n", "a\ny\n"));
  assert.equal(c.cls, "B-unordered");
  assert.equal(c.layer, 2);
});

test("分类 C-reorder: 行集合相同仅顺序不同", () => {
  const c = classifyConflict(sides("A.java", "a\nb\n", "b\na\n", "a\nb\n"));
  assert.equal(c.cls, "C-reorder");
  assert.equal(c.layer, 3);
});

test("分类 D-semantic: 双方改写同一行 → 交给 AI（修正后的行为）", () => {
  // ★ 这是本次修正的核心：
  //   修正前双方改写同一行被判为 E-has-deletion（人工），
  //   导致 D-semantic 成为死分类、第 4 层 AI 永远不会被调用。
  //   修正后：双方都有删除且删除内容重叠 → D-semantic → AI。
  const c = classifyConflict(sides("A.java", "a\nb\n", "a\nX\n", "a\nY\n"));
  assert.equal(c.cls, "D-semantic", "双方改写同一行应交给 AI");
  assert.equal(c.layer, 4);
  assert.equal(c.hasDeletion, true, "确实有删除行，但性质是改写");
});

test("分类 E-has-deletion: 仅单方删除 → 仍走人工", () => {
  // 一方删除、另一方完全没动 → 意图不明，必须人工确认
  const c = classifyConflict(sides("A.java", "a\nb\nc\n", "a\nc\n", "a\nb\nc\n"));
  assert.equal(c.cls, "E-has-deletion");
  assert.equal(c.layer, 5);
  assert.match(c.reason, /仅远端有删除/);
});

test("分类 E-has-deletion: 双方删不同内容 → 仍走人工", () => {
  const c = classifyConflict(sides("A.java", "a\nb\nc\n", "a\nc\n", "a\nb\n"));
  assert.equal(c.cls, "E-has-deletion");
  assert.equal(c.layer, 5);
  assert.match(c.reason, /不同内容/);
});

test("分类 D-semantic: 双方纯新增且含删除时不算 D", () => {
  // 双方各在某处新增不同内容，且都保留 base → A-pure-add
  const c = classifyConflict(sides("A.java", "a\nb\n", "a\nX\nb\n", "a\nY\nb\n"));
  assert.equal(c.cls, "A-pure-add");
});

test("敏感文件即使双方改写同一行也必须走人工（层5）", () => {
  for (const [file, base, remote, local] of [
    ["pom.xml", "<a>\n<b/>\n</a>\n", "<a>\n<c/>\n</a>\n", "<a>\n<d/>\n</a>\n"],
    ["src/main/resources/application.yml", "a: 1\n", "a: 2\n", "a: 3\n"],
    ["db/change.sql", "select 1\n", "select 2\n", "select 3\n"],
    ["build.sh", "echo 1\n", "echo 2\n", "echo 3\n"],
  ] as const) {
    const c = classifyConflict(sides(file, base, remote, local));
    assert.equal(c.layer, 5, `${file} 必须走人工`);
  }
});

test("分类 pom.xml: 绝不自动，走层5", () => {
  const c = classifyConflict(sides("pom.xml", "<a/>\n", "<a/>\n<x/>\n", "<a/>\n<y/>\n"));
  assert.equal(c.layer, 5);
  assert.equal(c.cls, "D-semantic");
});

test("分类 application.yml: 绝不自动", () => {
  const c = classifyConflict(sides("src/main/resources/application.yml", "a: 1\n", "a: 1\nb: 2\n", "a: 1\nc: 3\n"));
  assert.equal(c.layer, 5);
});

test("分类 F-unparsable: 未知类型", () => {
  const c = classifyConflict(sides("data.bin", "x\n", "x\ny\n", "x\nz\n"));
  assert.equal(c.cls, "F-unparsable");
  assert.equal(c.layer, 5);
});

test("分类 F-unparsable: 二进制内容", () => {
  const c = classifyConflict(sides("a.dat", "x\n", "x\x00y\n", "x\nz\n"));
  assert.equal(c.cls, "F-unparsable");
});

// ---------------------------------------------------------------- 合并函数

test("unionMerge: 去重并保留两边内容", () => {
  const out = unionMerge(sides(".gitignore", "", "a\nb\n", "b\nc\n"));
  assert.ok(out.includes("a"));
  assert.ok(out.includes("b"));
  assert.ok(out.includes("c"));
  assert.equal(out.split("\n").filter((x) => x === "b").length, 1, "重复行应去重");
});

test("unionPureAdd: 双方在不同位置新增", () => {
  const out = unionPureAdd(sides("A.java", "a\nb\nc\n", "a\nX\nb\nc\n", "a\nb\nc\nY\n"));
  assert.ok(out !== null);
  assert.ok(out!.includes("X"));
  assert.ok(out!.includes("Y"));
  assert.ok(out!.includes("a"));
  assert.ok(out!.includes("b"));
  assert.ok(out!.includes("c"));
});

test("unionPureAdd: 同一位置新增两行都能保留", () => {
  const out = unionPureAdd(sides("A.java", "a\nb\n", "a\nX\nb\n", "a\nY\nb\n"));
  assert.ok(out !== null);
  assert.ok(out!.includes("X"), "远端新增应保留");
  assert.ok(out!.includes("Y"), "本地新增应保留");
});

test("unionPureAdd: 有删除时返回 null（不可用）", () => {
  const out = unionPureAdd(sides("A.java", "a\nb\nc\n", "a\nc\n", "a\nb\n"));
  assert.equal(out, null, "有删除时不得产出结果");
});

// ================================================================
//  ★ 门禁对抗性测试 —— 本文件最重要的部分
// ================================================================

const BASE = "line1\nline2\nline3\n";
const REMOTE = "line1\nREMOTE_NEW\nline2\nline3\n"; // 远端新增 REMOTE_NEW
const LOCAL = "line1\nline2\nline3\nLOCAL_NEW\n"; // 本地新增 LOCAL_NEW
const GOOD_MERGE = "line1\nREMOTE_NEW\nline2\nline3\nLOCAL_NEW\n"; // 正确结果

test("【正向】正确合并结果应通过门禁 1", () => {
  assert.equal(gate1NoMarkers(GOOD_MERGE).pass, true);
});

test("【正向】正确合并结果应通过门禁 2", () => {
  const r = gate2BothSidesPresent(BASE, REMOTE, LOCAL, GOOD_MERGE);
  assert.equal(r.pass, true, r.detail);
});

test("【对抗】结果残留冲突标记 → 门禁 1 必须拦住", () => {
  const bad = "line1\n<<<<<<< Updated upstream\nREMOTE_NEW\n=======\nLOCAL_NEW\n>>>>>>> Stashed changes\n";
  const r = gate1NoMarkers(bad);
  assert.equal(r.pass, false);
  assert.match(r.detail, /残留冲突标记/);
});

test("【对抗】AI 悄悄删掉本地新增行 → 门禁 2 必须拦住", () => {
  // 只保留远端，丢弃本地
  const bad = "line1\nREMOTE_NEW\nline2\nline3\n";
  const r = gate2BothSidesPresent(BASE, REMOTE, LOCAL, bad);
  assert.equal(r.pass, false, "必须发现本地内容缺失");
  assert.deepEqual(r.missingLocal, ["LOCAL_NEW"]);
});

test("【对抗】AI 悄悄删掉远端新增行 → 门禁 2 必须拦住", () => {
  const bad = "line1\nline2\nline3\nLOCAL_NEW\n";
  const r = gate2BothSidesPresent(BASE, REMOTE, LOCAL, bad);
  assert.equal(r.pass, false, "必须发现远端内容缺失");
  assert.deepEqual(r.missingRemote, ["REMOTE_NEW"]);
});

test("【对抗】同一新增行出现两次但结果只保留一次 → 门禁 2 必须拦住", () => {
  const base = "a\n";
  const remote = "a\nx\nx\n";
  const local = "a\n";
  const r = gate2BothSidesPresent(base, remote, local, "a\nx\n");
  assert.equal(r.pass, false);
  assert.deepEqual(r.missingRemote, ["x"]);
});

test("【对抗】AI 丢掉了 base 里的原有内容 → 门禁 2 或 3 应拦住", () => {
  // 结果里没有 line2（原有内容被吃掉）
  const bad = "line1\nREMOTE_NEW\nline3\nLOCAL_NEW\n";
  const r2 = gate2BothSidesPresent(BASE, REMOTE, LOCAL, bad);
  // line2 不在"双方新增"里，所以门禁2 可能仍通过 → 依赖门禁3 的长度/结构检查
  const cls = classifyConflict(sides("A.java", BASE, REMOTE, LOCAL));
  const r3 = gate3Structure(cls, REMOTE, LOCAL, bad);
  const caught = !r2.pass || !r3.pass;
  assert.ok(caught, `应有门禁拦截，g2=${JSON.stringify(r2)} g3=${JSON.stringify(r3)}`);
});

test("【对抗】AI 返回空内容 → 门禁 3 必须拦住", () => {
  const cls = classifyConflict(sides("A.java", BASE, REMOTE, LOCAL));
  const r = gate3Structure(cls, REMOTE, LOCAL, "");
  assert.equal(r.pass, false);
  assert.ok(r.checks.some((c) => c.name === "非空" && !c.pass));
});

test("【对抗】AI 返回明显过短的内容 → 门禁 3 应拦住", () => {
  const cls = classifyConflict(sides("A.java", BASE, REMOTE, LOCAL));
  const r = gate3Structure(cls, REMOTE, LOCAL, "x\n");
  assert.equal(r.pass, false);
  assert.ok(r.checks.some((c) => c.name === "长度合理" && !c.pass));
});

test("【对抗】AI 虚报 '我保留了这些行' 但实际没有 → 门禁 2 必须发现", () => {
  const bad = "line1\nREMOTE_NEW\nline2\nline3\n"; // 实际缺 LOCAL_NEW
  const r = gate2BothSidesPresent(BASE, REMOTE, LOCAL, bad, {
    aiClaimedLocal: ["LOCAL_NEW"], // AI 谎称保留了
  });
  assert.equal(r.pass, false);
  assert.match(r.detail, /AI 声称保留但实际缺失/);
});

test("【对抗】AI 返回带冲突标记 + 缺内容 → 双重拦截", () => {
  const bad = "<<<<<<< a\nX\n=======\nY\n>>>>>>> b\n";
  const g1 = gate1NoMarkers(bad);
  const g2 = gate2BothSidesPresent(BASE, REMOTE, LOCAL, bad);
  assert.equal(g1.pass, false, "门禁1应拦");
  assert.equal(g2.pass, false, "门禁2应拦");
});

test("【对抗】括号不配对 → 门禁 3 应拦住", () => {
  const base = "class A {\n  void f() {\n  }\n}\n";
  const remote = "class A {\n  void f() {\n  }\n  void g() {\n  }\n}\n";
  const local = "class A {\n  void f() {\n  }\n}\n";
  // 少一个 } —— 真正不配对
  const bad = "class A {\n  void f() {\n  }\n  void g() {\n\n";
  const cls = classifyConflict(sides("A.java", base, remote, local));
  const r = gate3Structure(cls, remote, local, bad);
  assert.equal(r.pass, false, "未闭合的 { 应被拦住");
  assert.ok(r.checks.some((c) => c.name === "括号配对" && !c.pass), JSON.stringify(r.checks));
});

test("【对抗】多余闭合括号 → 门禁 3 应拦住（计数法发现不了）", () => {
  const base = "class A {\n  void f() {\n  }\n}\n";
  const remote = "class A {\n  void f() {\n  }\n}\n";
  const local = "class A {\n  void f() {\n  }\n}\n";
  // 开头就多一个 } → 计数上可能仍然平衡，但栈式检查能发现
  const bad = "}\nclass A {\n  void f() {\n  }\n}\n";
  const cls = classifyConflict(sides("A.java", base, remote, local));
  const r = gate3Structure(cls, remote, local, bad);
  assert.equal(r.pass, false, "多余的 } 应被拦住");
});

test("【正向】正确缩进的 Java 应通过括号检查", () => {
  const base = "class A {\n  void f() {\n    if (x) {\n    }\n  }\n}\n";
  const cls = classifyConflict(sides("A.java", base, base + "\n", base + "\n"));
  const r = gate3Structure(cls, base, base, base);
  assert.ok(r.checks.some((c) => c.name === "括号配对" && c.pass), JSON.stringify(r.checks));
});

test("【正向】字符串与注释中的括号不应误报", () => {
  const code = 'class A {\n  String s = "{ not a brace }";\n  // } comment\n  /* ( [ */\n}\n';
  const cls = classifyConflict(sides("A.java", code, code, code));
  const r = gate3Structure(cls, code, code, code);
  assert.ok(r.checks.some((c) => c.name === "括号配对" && c.pass), JSON.stringify(r.checks));
});

test("【对抗】XML 标签不配对 → 门禁 3 应拦住", () => {
  const base = "<root>\n<a/>\n</root>\n";
  const remote = "<root>\n<a/>\n<b/>\n</root>\n";
  const local = "<root>\n<a/>\n</root>\n";
  const bad = "<root>\n<a/>\n<b/>\n</root>\n</extra>\n";
  const cls = classifyConflict(sides("m.xml", base, remote, local));
  const r = gate3Structure(cls, remote, local, bad);
  assert.equal(r.pass, false);
  assert.ok(r.checks.some((c) => c.name === "XML 标签配对" && !c.pass));
});

test("【对抗】置信度不是 high → 门禁 4 必须拦住", () => {
  assert.equal(gate4Confidence("medium").pass, false);
  assert.equal(gate4Confidence("low").pass, false);
  assert.equal(gate4Confidence(null).pass, false);
  assert.equal(gate4Confidence("high").pass, true);
});

test("【汇总】四道门禁全过才算通过", () => {
  const cls = classifyConflict(sides("A.java", BASE, REMOTE, LOCAL));
  const ok = runAllGates(cls, { base: BASE, remote: REMOTE, local: LOCAL }, GOOD_MERGE, "high");
  assert.equal(ok.pass, true, JSON.stringify(ok));

  // 置信度降一级 → 整体不过
  const no = runAllGates(cls, { base: BASE, remote: REMOTE, local: LOCAL }, GOOD_MERGE, "medium");
  assert.equal(no.pass, false);
  assert.equal(no.g4Confidence.pass, false);
});

test("【汇总】即使内容正确，置信度非 high 也不通过（严）", () => {
  const cls = classifyConflict(sides("A.java", BASE, REMOTE, LOCAL));
  const r = runAllGates(cls, { base: BASE, remote: REMOTE, local: LOCAL }, GOOD_MERGE, "low");
  assert.equal(r.pass, false);
});

// ---------------------------------------------------------------- 端到端：确定性层产物必须过门禁

test("【端到端】第3层对纯新增的产物应能通过门禁", () => {
  const s = sides("A.java", BASE, REMOTE, LOCAL);
  const cls = classifyConflict(s);
  assert.equal(cls.cls, "A-pure-add");
  const merged = unionPureAdd(s);
  assert.ok(merged !== null);
  const gates = runAllGates(cls, s, merged!, "high");
  assert.equal(gates.pass, true, `门禁应通过：${JSON.stringify(gates)}`);
});

test("【端到端】第2层 union 对 .gitignore 的产物应能通过门禁", () => {
  const s = sides(".gitignore", "*.log\n", "*.log\ntarget/\n", "*.log\n.idea/\n");
  const cls = classifyConflict(s);
  assert.equal(cls.cls, "B-unordered");
  const merged = unionMerge(s);
  const gates = runAllGates(cls, s, merged, "high");
  assert.equal(gates.pass, true, `门禁应通过：${JSON.stringify(gates)}`);
});
