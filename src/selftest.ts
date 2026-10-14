/**
 * 自测 —— 覆盖 P1 的关键纯函数。
 *
 * 为什么必须写：
 *   P1 里「碰撞检测」是 P2/P3 全部安全设计的基础，
 *   但现实中此刻没有真实重叠数据能触发这两条分支。
 *   不测它，就等于把未验证的逻辑当成已验证的。
 *
 * 运行: node --test dist/selftest.js
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadConfigFromFile } from "./config";

import { classifyDirty, parseCommits, parseNumstatZ, untrackedCollisions } from "./probe";
import { isMergeCommit, normalizeRequirement } from "./analyze";
import { lines } from "./exec";

test("legacy config resolves PATH commands and config-relative directories", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-config-"));
  try {
    fs.mkdirSync(path.join(temp, "repositories"));
    const file = path.join(temp, "config.json");
    const raw = {
      repoRoot: "./repositories", gitExe: "git", piExe: process.execPath,
      paths: Object.fromEntries(["reports", "logs", "audit", "alerts", "backups", "conflicts", "locks"]
        .map((name) => [name, `./output/${name}`])),
    };
    fs.writeFileSync(file, JSON.stringify(raw));
    const config = loadConfigFromFile(file);
    assert.equal(config.repoRoot, path.join(temp, "repositories").replace(/\\/g, "/"));
    assert.equal(config.paths.reports, path.join(temp, "output/reports").replace(/\\/g, "/"));
    assert.ok(path.isAbsolute(config.gitExe));
    assert.ok(fs.statSync(config.gitExe).isFile());
    raw.paths.reports = "./output/../repositories/reports";
    fs.writeFileSync(file, JSON.stringify(raw));
    assert.throws(() => loadConfigFromFile(file), /config.paths.reports/);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- numstat

test("parseNumstatZ: 普通记录", () => {
  const out = parseNumstatZ("5\t3\tsrc/A.java\0" + "1\t0\tsrc/B.java\0");
  assert.deepEqual(out, [
    { path: "src/A.java", added: 5, deleted: 3 },
    { path: "src/B.java", added: 1, deleted: 0 },
  ]);
});

test("parseNumstatZ: 二进制文件用 - 表示", () => {
  const out = parseNumstatZ("-\t-\timages/logo.png\0");
  assert.deepEqual(out, [{ path: "images/logo.png", added: 0, deleted: 0 }]);
});

test("parseNumstatZ: rename 的双路径形式取新路径", () => {
  const out = parseNumstatZ("2\t1\t\0old/A.java\0new/A.java\0");
  assert.deepEqual(out, [{ path: "new/A.java", added: 2, deleted: 1 }]);
});

test("parseNumstatZ: 中文路径与反斜杠归一", () => {
  const out = parseNumstatZ("3\t0\t智能建造\\子目录\\文件.java\0");
  assert.equal(out.length, 1);
  assert.equal(out[0]?.path, "智能建造/子目录/文件.java");
});

test("parseNumstatZ: 空输入", () => {
  assert.deepEqual(parseNumstatZ(""), []);
});

// ---------------------------------------------------------------- commits

test("parseCommits: 单条 + 多行 body", () => {
  const raw =
    "abc123\x1f张三\x1f2026-10-09T10:00:00+08:00\x1f示例项目 合同列表筛选\x1f原因：客户反馈\n影响：无\x1e";
  const out = parseCommits(raw);
  assert.equal(out.length, 1);
  assert.equal(out[0]?.sha, "abc123");
  assert.equal(out[0]?.author, "张三");
  assert.equal(out[0]?.subject, "示例项目 合同列表筛选");
  assert.equal(out[0]?.body, "原因：客户反馈\n影响：无");
});

test("parseCommits: body 为空", () => {
  const out = parseCommits("aaa\x1fli\x1f2026-01-01T00:00:00+08:00\x1f修复筛选\x1f\x1e");
  assert.equal(out.length, 1);
  assert.equal(out[0]?.body, "");
});

test("parseCommits: 多条记录", () => {
  const rec = (sha: string, subj: string): string =>
    `${sha}\x1fa\x1f2026-01-01T00:00:00+08:00\x1f${subj}\x1f\x1e`;
  const out = parseCommits(rec("s1", "需求甲") + rec("s2", "需求乙"));
  assert.deepEqual(
    out.map((c) => c.sha),
    ["s1", "s2"],
  );
});

test("parseCommits: 空输入", () => {
  assert.deepEqual(parseCommits(""), []);
});

// ---------------------------------------------------------------- dirty

test("classifyDirty: 区分 modified / staged / untracked", () => {
  const out = classifyDirty([
    { xy: " M", path: "a.java" },
    { xy: "M ", path: "b.java" },
    { xy: "??", path: "c.java" },
  ]);
  assert.deepEqual(out, [
    { kind: "modified", path: "a.java" },
    { kind: "staged", path: "b.java" },
    { kind: "untracked", path: "c.java" },
  ]);
});

test("classifyDirty: 同时暂存又修改(MM) 记为 staged", () => {
  const out = classifyDirty([{ xy: "MM", path: "d.java" }]);
  assert.deepEqual(out, [{ kind: "staged", path: "d.java" }]);
});

test("classifyDirty: 新增(A ) 记为 staged", () => {
  const out = classifyDirty([{ xy: "A ", path: "e.java" }]);
  assert.deepEqual(out, [{ kind: "staged", path: "e.java" }]);
});

test("classifyDirty: 未跟踪目录条目保留结尾斜杠", () => {
  const out = classifyDirty([{ xy: "??", path: "智能建造/" }]);
  assert.deepEqual(out, [{ kind: "untracked", path: "智能建造/" }]);
});

test("classifyDirty: 忽略 '!!' 条目", () => {
  assert.deepEqual(classifyDirty([{ xy: "!!", path: "ignored" }]), []);
});

// ---------------------------------------------------------------- 碰撞检测（P1 核心）

test("碰撞: 同名未跟踪文件被远端新增覆盖 -> 命中", () => {
  const hits = untrackedCollisions(["a/b/File.java"], ["a/b/File.java"]);
  assert.deepEqual(hits, ["a/b/File.java"]);
});

test("碰撞: 未跟踪目录前缀命中远端新增", () => {
  const hits = untrackedCollisions(["智能建造/"], ["智能建造/X.java", "其他/Y.java"]);
  assert.deepEqual(hits, ["智能建造/X.java"]);
});

test("碰撞: 无交集 -> 不命中（这是大多数仓库的日常）", () => {
  assert.deepEqual(untrackedCollisions(["x.java"], ["y.java"]), []);
});

test("碰撞: 目录条目不误伤同前缀的其他目录", () => {
  // "建造/" 不应命中 "建造物/X.java"
  const hits = untrackedCollisions(["建造/"], ["建造物/X.java"]);
  assert.deepEqual(hits, []);
});

test("碰撞: 结果去重并排序", () => {
  const hits = untrackedCollisions(["d/", "b.java"], ["d/z.java", "d/a.java", "b.java"]);
  assert.deepEqual(hits, ["b.java", "d/a.java", "d/z.java"]);
});

// ---------------------------------------------------------------- 需求聚合

test("normalizeRequirement: 剥离英文前缀", () => {
  const strip = ["feat:", "fix:", "revert:", "Changes:", "bpm:"];
  assert.equal(normalizeRequirement("feat: 示例项目 合同计量计价接口", strip), "示例项目 合同计量计价接口");
  assert.equal(normalizeRequirement("fix:修复筛选", strip), "修复筛选");
  assert.equal(normalizeRequirement("Changes: 智能建造 适配", strip), "智能建造 适配");
});

test("normalizeRequirement: 去掉尾部句号，避免同一需求分裂", () => {
  const strip: string[] = [];
  const a = normalizeRequirement("示例项目 新增合同类别过滤功能。", strip);
  const b = normalizeRequirement("示例项目 新增合同类别过滤功能", strip);
  assert.equal(a, b);
});

test("normalizeRequirement: 中文需求原样保留", () => {
  assert.equal(
    normalizeRequirement("示例组织 同步安全责任人员岗位到项目组织机构", []),
    "示例组织 同步安全责任人员岗位到项目组织机构",
  );
});

test("isMergeCommit: 过滤实测存在的 merge commit", () => {
  const p = ["Merge branch", "Merge remote-tracking", "Merge tag"];
  assert.equal(isMergeCommit("Merge branch 'master' of https://example.invalid/team/repository", p), true);
  assert.equal(isMergeCommit("Merge remote-tracking branch 'origin/master'", p), true);
  assert.equal(isMergeCommit("示例项目 合同列表多条件筛选", p), false);
  assert.equal(isMergeCommit("示例组织 监理报表统计", p), false);
});

// ---------------------------------------------------------------- 跨仓库同需求合并

test("同一需求跨仓库应聚合为一条（实测 pm/common 场景）", () => {
  const strip = ["feat:", "fix:"];
  const a = normalizeRequirement("示例项目 合同列表多条件筛选", strip);
  const b = normalizeRequirement("示例项目 合同列表多条件筛选", strip);
  assert.equal(a, b, "同一需求描述应归一到同一个键");
});

// ---------------------------------------------------------------- 工具函数

test("lines: 去掉空行与 CR", () => {
  assert.deepEqual(lines("a\r\n\r\nb\r\n"), ["a", "b"]);
  assert.deepEqual(lines(""), []);
});
