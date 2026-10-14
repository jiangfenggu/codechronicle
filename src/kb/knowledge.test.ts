/**
 * A2：数据表 / 接口知识抽取测试（含取舍）。
 *
 * ★ 两个必须守住的点：
 *   1. 低重要度需求（如加查询字段）不得进入表/接口知识；
 *   2. 表名与接口路径只能来自字面量，不允许从类名或路径猜。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { apisInJava, extractKnowledge, tableInEntity, tablesInSql } from "./knowledge";
import type { KbCommit, KbEntry } from "./extract";

test("tablesInSql：create / alter table 字面量", () => {
  const sql = `
-- ===== MySQL =====
CREATE TABLE con_contract (
  id varchar(32) PRIMARY KEY
);
alter table con_contract add column con_state varchar(8);
CREATE TABLE IF NOT EXISTS \`con_contract_item\` (id varchar(32));
-- ===== 达梦 =====
CREATE TABLE "DM_TABLE_X" (id varchar(32));
`;
  const names = tablesInSql(sql);
  assert.ok(names.includes("con_contract"));
  assert.ok(names.includes("con_contract_item"));
  assert.ok(names.includes("dm_table_x"));
});

test("tableInEntity：只认 @TableName 字面量，不从类名猜", () => {
  assert.equal(tableInEntity('@TableName("con_contract")\npublic class ConContract {}'), "con_contract");
  assert.equal(tableInEntity("public class ConContract {}"), null);
});

test("apisInJava：类级前缀 + 方法级路径", () => {
  const java = `
@RestController
@RequestMapping("/contract")
public class ConContractController {
    @GetMapping("/list")
    public Object list() { return null; }

    @PostMapping(value = "/save")
    public Object save() { return null; }

    @DeleteMapping("/{id}")
    public Object remove() { return null; }

    @GetMapping("/export/\${type}")
    public Object export() { return null; }
}
`;
  const apis = apisInJava(java);
  const keys = apis.map((a) => `${a.method} ${a.path}`);
  assert.ok(keys.includes("GET /contract/list"), keys.join(","));
  assert.ok(keys.includes("POST /contract/save"));
  assert.ok(keys.includes("DELETE /contract/{id}"));
  // 含变量的路径必须标记为不确定，且不被替换成猜测值
  const variablePath = apis.find((a) => a.uncertain);
  assert.ok(variablePath, keys.join(","));
  assert.match(variablePath.path, /\$\{type\}/);
});

// ---------------------------------------------------------------- 取舍

function tempRepoRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-kb-")).replace(/\\/g, "/");
}

function write(repoRoot: string, rel: string, content: string): void {
  const file = path.join(repoRoot, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, "utf8");
}

function entry(
  repo: string,
  requirement: string,
  files: { path: string; domain?: string; layer?: string }[],
  add = 40,
  project = "示例项目",
): KbCommit {
  return {
    sha: Math.random().toString(16).slice(2, 10),
    repo,
    date: "2026-09-02",
    author: "tester",
    subject: requirement,
    body: "",
    project,
    requirement,
    files: files.map((f) => ({
      path: f.path,
      add,
      del: 3,
      domain: f.domain ?? "contract",
      layer: f.layer ?? "controller",
    })),
    add,
    del: 3,
  };
}

test("取舍：高重要度需求的表与接口被抽取，低重要度被略过", () => {
  const repoRoot = tempRepoRoot();
  // 高价值需求：跨仓库 + SQL + Controller
  write(repoRoot, "pm/sql/2026-09-02__合同改造.sql", "CREATE TABLE con_contract (id varchar(32) PRIMARY KEY);\n");
  write(
    repoRoot,
    "pm/src/main/java/com/example/controller/v1/contract/ConContractController.java",
    `@RestController
@RequestMapping("/contract")
public class ConContractController {
    @GetMapping("/list")
    public Object list() { return null; }
}
`,
  );
  // 低价值需求：只有 DTO 与 mapper xml，且是"加查询字段"
  write(repoRoot, "common/src/main/java/com/example/common/pojo/dto/ContractQueryDTO.java", "public class ContractQueryDTO {}\n");

  const entries: KbEntry[] = [
    {
      ...entry("pm", "合同改造", [
        { path: "sql/2026-09-02__合同改造.sql", layer: "-" },
        { path: "src/main/java/com/example/controller/v1/contract/ConContractController.java" },
      ]),
      validity: "active",
      confidence: 0.9,
      validityReason: "",
      laterTouches: 0,
    },
    {
      ...entry("common", "合同改造", [
        { path: "src/main/java/com/example/common/feign/ContractFeign.java", layer: "feign" },
      ]),
      validity: "active",
      confidence: 0.9,
      validityReason: "",
      laterTouches: 0,
    },
    {
      ...entry("pm", "合同列表增加按状态查询字段", [
        { path: "src/main/java/com/example/common/pojo/dto/ContractQueryDTO.java", layer: "dto" },
      ], 6),
      validity: "active",
      confidence: 0.9,
      validityReason: "",
      laterTouches: 0,
    },
  ];

  const data = extractKnowledge(entries, { repoRoot });
  assert.equal(data.tables.length, 1, JSON.stringify(data.tables));
  assert.equal(data.tables[0]?.name, "con_contract");
  assert.deepEqual(data.apis.map((a) => `${a.method} ${a.path}`), ["GET /contract/list"]);
  assert.ok(data.skippedRequirements >= 1, "低重要度需求应被略过");
  assert.ok(data.scannedFiles <= 300);
});

test("取舍：上限截断生效", () => {
  const repoRoot = tempRepoRoot();
  for (let i = 0; i < 5; i++) {
    write(repoRoot, `pm/sql/t${i}.sql`, `CREATE TABLE t_${i} (id varchar(32) PRIMARY KEY);\n`);
  }
  const entries: KbEntry[] = [0, 1, 2, 3, 4].map((i) => ({
    ...entry("pm", `需求${i}`, [
      { path: `sql/t${i}.sql`, layer: "-" },
      { path: `src/main/java/com/example/controller/v1/contract/C${i}Controller.java` },
    ]),
    validity: "active" as const,
    confidence: 0.9,
    validityReason: "",
    laterTouches: 0,
  }));
  // 跨仓库/契约信号不足时用显式低上限验证截断逻辑
  const data = extractKnowledge(entries, { repoRoot, maxTables: 2, minImportance: 0 });
  assert.ok(data.tables.length <= 2);
});
