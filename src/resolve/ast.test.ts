/**
 * 门禁 5（Java 声明级）测试。
 *
 * ★ 重点测「AI/规则把声明吃掉」的场景：
 *   行集合门禁能过，但方法整体消失 —— 必须被声明门禁拦住。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { gateAstDeclarations, javaDeclarations, stripJavaNoise } from "../resolve/ast";

const BASE = `package com.example;
public class ConContractController {
    private String conState;
    public Object getList(String name, int page) {
        return null;
    }
    public Object getById(String id) {
        return null;
    }
}
`;

const REMOTE = `package com.example;
public class ConContractController {
    private String conState;
    public Object getList(String name, int page) {
        return null;
    }
    public Object getById(String id) {
        return null;
    }
    public Object exportExcel(String name) {
        return null;
    }
}
`;

const LOCAL = `package com.example;
public class ConContractController {
    private String conState;
    private String conName;
    public Object getList(String name, int page) {
        if (name != null) { }
        return null;
    }
    public Object getById(String id) {
        return null;
    }
}
`;

test("声明提取：类型/方法/字段", () => {
  const d = javaDeclarations(BASE);
  assert.equal(d.trustworthy, true);
  assert.ok(d.counts.has("type:ConContractController"));
  assert.ok(d.counts.has("method:getList/2"));
  assert.ok(d.counts.has("method:getById/1"));
  assert.ok(d.counts.has("field:conState"));
});

test("声明提取：忽略注释与字符串里的括号", () => {
  const text = `class A {
    // void fake( {
    String s = "}}}{{{";
    /* void fake2( ) { */
    void real() { }
}`;
  const d = javaDeclarations(text);
  assert.equal(d.trustworthy, true);
  assert.ok(d.counts.has("method:real/0"));
  assert.equal(d.counts.get("method:fake/0"), undefined);
  assert.equal(d.counts.get("method:fake2/0"), undefined);
});

test("stripJavaNoise：括号不平衡时标记不可信", () => {
  assert.equal(stripJavaNoise("class A { void f() { }").balanced, false);
  assert.equal(stripJavaNoise("class A { void f() { } }").balanced, true);
});

test("【正向】双方各自新增声明，合并结果完整 → 通过", () => {
  const merged = `package com.example;
public class ConContractController {
    private String conState;
    private String conName;
    public Object getList(String name, int page) {
        return null;
    }
    public Object getById(String id) {
        return null;
    }
    public Object exportExcel(String name) {
        return null;
    }
}
`;
  const r = gateAstDeclarations(BASE, REMOTE, LOCAL, merged);
  assert.equal(r.pass, true, r.detail);
});

test("【对抗】结果丢掉远端新增的方法 → 必须拦住", () => {
  const merged = LOCAL; // 只有本地新增，远端新增的 exportExcel 没了
  const r = gateAstDeclarations(BASE, REMOTE, LOCAL, merged);
  assert.equal(r.pass, false);
  assert.ok(r.missing.includes("method:exportExcel/1"), r.detail);
});

test("【对抗】结果丢掉本地新增的方法/字段 → 必须拦住", () => {
  const merged = REMOTE; // 本地新增的 conName 没了
  const r = gateAstDeclarations(BASE, REMOTE, LOCAL, merged);
  assert.equal(r.pass, false);
  assert.ok(r.missing.includes("field:conName"), r.detail);
});

test("【对抗】并集凭空多出同行声明（重复字段） → 必须拦住", () => {
  // 隔离合并基线落后于某一侧时，双方把同一行改成不同值会表现成「双方纯新增」，
  // 并集会把同一字段写两遍 —— Java 里是编译错误。
  const base = `package demo;
public class DemoService {
    public String methodA() {
        return "A";
    }
}
`;
  const remote = `package demo;
public class DemoService {
    private String state = "2";
    public String methodA() {
        return "A";
    }
}
`;
  const local = `package demo;
public class DemoService {
    private String state = "3";
    public String methodA() {
        return "A";
    }
}
`;
  const union = `package demo;
public class DemoService {
    private String state = "2";
    private String state = "3";
    public String methodA() {
        return "A";
    }
}
`;
  const r = gateAstDeclarations(base, remote, local, union);
  assert.equal(r.pass, false, "重复字段不得通过声明门禁");
  assert.ok(r.duplicated.some((d) => d.startsWith("field:state")), r.detail);
});

test("【正向】并集只出现一份字段（不同名） → 通过", () => {
  const base = `package demo;
public class D {
    public String a() { return "A"; }
}
`;
  const remote = `package demo;
public class D {
    private String r = "1";
    public String a() { return "A"; }
}
`;
  const local = `package demo;
public class D {
    private String l = "2";
    public String a() { return "A"; }
}
`;
  const union = `package demo;
public class D {
    private String r = "1";
    private String l = "2";
    public String a() { return "A"; }
}
`;
  const r = gateAstDeclarations(base, remote, local, union);
  assert.equal(r.pass, true, r.detail);
  assert.deepEqual(r.duplicated, []);
});

test("【对抗】结果整体丢掉了 base 的公共声明 → 必须拦住", () => {
  const merged = `package com.example;
public class ConContractController {
    private String conState;
    public Object getList(String name, int page) {
        return null;
    }
}
`;
  const r = gateAstDeclarations(BASE, REMOTE, LOCAL, merged);
  assert.equal(r.pass, false);
  assert.ok(r.missing.includes("method:getById/1"), r.detail);
});

test("【对抗】缩进/换行变化不应造成误报（排版无关）", () => {
  const merged = BASE.replace(/\n\s+/g, "\n").replace(" {", "\n{");
  const r = gateAstDeclarations(BASE, BASE, BASE, merged);
  assert.equal(r.pass, true, r.detail);
});

test("【对抗】括号不平衡 → 直接判不可信，不落盘", () => {
  const broken = BASE + "    void half() {\n";
  const r = gateAstDeclarations(BASE, REMOTE, LOCAL, broken);
  assert.equal(r.pass, false);
  assert.match(r.detail, /不可信/);
});
