/**
 * 需求推理测试：相似历史需求不足时的演进推理。
 *
 * ★ 对应你的补充要求：
 *   「相似的历史需求可能很少，需要根据演进的知识库自动推理」
 *   因此命中不足时必须给出可回溯的推理，而不是只回一句"未找到"。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { inferRequirementPlan, renderInference } from "./reason";
import { KbSearch } from "./search";
import type { KbCommit } from "./extract";

function commit(
  repo: string,
  date: string,
  subject: string,
  files: { path: string; domain: string; layer?: string }[],
): KbCommit {
  return {
    sha: `${repo}-${date}-${subject}`.slice(0, 12),
    repo,
    date,
    author: "tester",
    subject,
    body: "",
    project: repo,
    requirement: subject,
    files: files.map((f) => ({
      path: f.path,
      add: 20,
      del: 3,
      domain: f.domain,
      layer: f.layer ?? "service",
    })),
    add: 20,
    del: 3,
  };
}

const ALL: KbCommit[] = [
  commit("pm", "2026-01-10", "合同列表增加筛选", [
    { path: "src/main/java/com/example/controller/v1/contract/ConContractController.java", domain: "contract", layer: "controller" },
    { path: "src/main/java/com/example/service/contract/impl/ConContractImpl.java", domain: "contract" },
  ]),
  commit("pm", "2026-03-11", "合同状态字段调整", [
    { path: "src/main/java/com/example/service/contract/impl/ConContractImpl.java", domain: "contract" },
    { path: "src/main/java/com/example/mapper/contract/ConContractMapper.java", domain: "contract", layer: "mapper" },
  ]),
  commit("common", "2026-04-02", "合同查询 DTO 增加字段", [
    { path: "src/main/java/com/example/common/pojo/dto/ContractQueryDTO.java", domain: "contract", layer: "dto" },
  ]),
  commit("pm", "2026-05-06", "履约评价月度调整分刷新", [
    { path: "src/main/java/com/example/service/evaluate/AjustScoreImpl.java", domain: "evaluate" },
  ]),
];

function search(commits: KbCommit[]): KbSearch {
  return new KbSearch(commits);
}

test("命中充足时不启用兜底推理，候选来自历史事实", () => {
  const hits = search(ALL).search("合同", 8);
  assert.ok(hits.length >= 3, `实际命中 ${hits.length}`);
  const inf = inferRequirementPlan("合同", hits, ALL, ".");
  assert.equal(inf.usedFallback, false);
  assert.equal(inf.confidence, "high");
  assert.ok(inf.candidates.every((c) => c.confidence === "high"));
  assert.ok(inf.candidates.some((c) => c.path.includes("ConContractImpl")));
});

test("零命中时启用演进推理：按共变域给出候选并标注 [推理]", () => {
  const hits = search(ALL).search("供应商资质到期提醒", 8);
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-reason-")).replace(/\\/g, "/");
  // 造一个真实存在的文件，验证"现存代码定位"能提升候选质量
  fs.mkdirSync(path.join(repoRoot, "pm/src/main/java/com/example/service/contract"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, "pm/src/main/java/com/example/service/contract/ContractSupplierServiceImpl.java"),
    "class ContractSupplierServiceImpl {}",
    "utf8",
  );

  const inf = inferRequirementPlan("供应商资质到期提醒", hits, ALL, repoRoot);
  assert.equal(inf.usedFallback, true);
  assert.ok(inf.basis.length > 0);
  assert.ok(
    inf.basis.some((b) => b.includes("未命中") || b.includes("推理")),
    inf.basis.join("；"),
  );
  // 共变统计必须给出结果（合同域出现 3 次）
  const contract = inf.coChange.find((c) => c.domain === "contract");
  assert.ok(contract, JSON.stringify(inf.coChange));
  assert.equal(contract.count, 3);
  // 候选里必须有推理级证据（不是冒充历史事实）
  assert.ok(
    inf.candidates.some((c) => c.reason.includes("[推理]")) ||
      inf.candidates.some((c) => c.reason.includes("现存文件")),
    JSON.stringify(inf.candidates.slice(0, 5)),
  );
  assert.equal(inf.confidence, "low");
});

test("中文业务域名命中时置信度提升到 medium", () => {
  const all: KbCommit[] = [
    commit("pm", "2026-02-02", "供应商资质录入", [
      { path: "src/main/java/com/example/service/供应商/SupplierImpl.java", domain: "供应商" },
    ]),
  ];
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-reason2-")).replace(/\\/g, "/");
  const inf = inferRequirementPlan("供应商资质到期提醒", [], all, repoRoot);
  assert.equal(inf.usedFallback, true);
  assert.ok(inf.coChange.some((c) => c.domain === "供应商"));
  assert.equal(inf.confidence, "medium", JSON.stringify(inf.basis));
});

test("无任何可用数据时必须诚实说明，不编造候选", () => {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-reason3-")).replace(/\\/g, "/");
  const inf = inferRequirementPlan("完全陌生的需求", [], [], repoRoot);
  assert.equal(inf.candidates.length, 0);
  assert.ok(inf.basis.some((b) => b.includes("必须由用户补充")), inf.basis.join("；"));
  assert.equal(inf.confidence, "low");
});

test("渲染结果包含推理模式、依据、共变表与候选", () => {
  const hits = search(ALL).search("合同", 8);
  const inf = inferRequirementPlan("合同", hits, ALL, ".");
  const text = renderInference(inf);
  assert.match(text, /推理模式/);
  assert.match(text, /推理依据/);
  assert.match(text, /候选落地面|候选/);
});
