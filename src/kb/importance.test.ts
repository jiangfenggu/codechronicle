/**
 * A3：需求重要度测试。
 *
 * ★ 核心用例直接对应你的要求：
 *   「有时候需求就是加查询字段，这种没必要进行加」→ 必须判成低重要度、不单独建档。
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { importanceLabel, scoreRequirement } from "./importance";
import type { KbCommit } from "./extract";

function commit(
  repo: string,
  subject: string,
  files: { path: string; domain?: string; layer?: string }[],
  add = 10,
  del = 2,
): KbCommit {
  return {
    sha: Math.random().toString(16).slice(2, 10),
    repo,
    date: "2026-09-01",
    author: "tester",
    subject,
    body: "",
    project: repo,
    requirement: subject,
    files: files.map((f) => ({
      path: f.path,
      add,
      del,
      domain: f.domain ?? "contract",
      layer: f.layer ?? "controller",
    })),
    add,
    del,
  };
}

test("列表加查询字段 → 低重要度，不单独建档", () => {
  const r = scoreRequirement("合同列表增加按状态筛选", [
    commit("pm", "合同列表增加按状态筛选", [
      { path: "common/src/main/java/com/example/common/pojo/dto/ContractQueryDTO.java", layer: "dto" },
      { path: "pm/projectProducer/src/main/resources/mappers/contract/ConContractMapper.xml", layer: "mapper" },
    ], 12, 1),
  ]);
  assert.ok(r.score <= 25, `score=${r.score}`);
  assert.equal(r.archiveDoc, false);
  assert.equal(r.extractKnowledge, false);
  assert.ok(r.kind === "query-filter" || r.kind === "simple-field", r.kind);
  assert.ok(r.reason.some((x) => x.includes("低重要度")), r.reason.join("；"));
  assert.equal(importanceLabel(r.score), r.score >= 20 ? "🟡 低" : "⚪ 微");
});

test("跨仓库 + 数据库脚本 → 高重要度，进完整档案与知识抽取", () => {
  const r = scoreRequirement("合同多条件筛选", [
    commit("pm", "合同多条件筛选", [
      { path: "pm/sql/2026-09-01__合同多条件筛选.sql", layer: "-" },
      { path: "pm/projectProducer/src/main/java/com/example/controller/v1/contract/ConContractController.java" },
      { path: "pm/projectProducer/src/main/java/com/example/service/contract/impl/ConContractImpl.java", domain: "contract", layer: "service" },
    ]),
    commit("common", "合同多条件筛选", [
      { path: "common/src/main/java/com/example/common/feign/ContractFeign.java", layer: "feign" },
      { path: "common/src/main/java/com/example/common/pojo/entity/contract/ConContract.java", layer: "entity" },
    ]),
  ]);
  assert.ok(r.score >= 70, `score=${r.score}，依据=${r.reason.join("；")}`);
  assert.equal(r.archiveDoc, true);
  assert.equal(r.extractKnowledge, true);
  assert.ok(r.reason.some((x) => x.includes("跨")), r.reason.join("；"));
});

test("履约评价类需求强制高重要度", () => {
  const r = scoreRequirement("履约评价月度调整分刷新", [
    commit("jp-intelligent-evaluate", "履约评价月度调整分刷新", [
      { path: "jp-intelligent-evaluate/src/main/java/EvaluateAdjustServiceImpl.java", domain: "evaluate", layer: "service" },
    ]),
  ]);
  assert.equal(r.kind, "evaluation");
  assert.ok(r.score >= 60, `score=${r.score}`);
  assert.ok(r.reason.some((x) => x.includes("高风险管理域")), r.reason.join("；"));
});

test("人工标记可覆盖自动判定", () => {
  const trivial = scoreRequirement("[!trivial] 合同列表增加按状态筛选", [
    commit("pm", "x", [
      { path: "pm/projectProducer/src/main/java/com/example/controller/v1/contract/ConContractController.java" },
      { path: "pm/sql/2026-09-01__x.sql", layer: "-" },
    ]),
  ]);
  assert.equal(trivial.tagged, "trivial");
  assert.ok(trivial.score <= 20, `score=${trivial.score}`);

  const important = scoreRequirement("[!important] 只改一个 DTO", [
    commit("pm", "x", [
      { path: "common/src/main/java/com/example/common/pojo/dto/ContractQueryDTO.java", layer: "dto" },
    ], 3, 1),
  ]);
  assert.equal(important.tagged, "important");
  assert.ok(important.score >= 70, `score=${important.score}`);
  assert.equal(important.archiveDoc, true);
});

test("涉及流程文件/附件识别为 flow-file", () => {
  const r = scoreRequirement("项目申报流程文件字段调整", [
    commit("pm", "项目申报流程文件字段调整", [
      { path: "pm/projectProducer/src/main/java/com/example/service/other/impl/SysFileIpml.java", domain: "other", layer: "service" },
      { path: "pm/projectProducer/src/main/java/com/example/service/other/impl/SysFileAnnexImpl.java", domain: "other", layer: "service" },
    ]),
  ]);
  assert.equal(r.kind, "flow-file");
  assert.ok(r.score >= 40, `score=${r.score}；${r.reason.join("；")}`);
});
