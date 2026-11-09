import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { extractKnowledge, listKnowledge, reviewKnowledge } from "./domain";
import { acceptedKnowledgeContext, latestKnowledge, loadKnowledgeLedger, saveKnowledgeLedger, type KnowledgeDraft } from "./domain-store";
import { answerProject } from "./model";
import type { Model } from "./types";
import { developProject } from "./review";

function fixture() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "domain-knowledge-"));
  const root = path.join(base, "source"); fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "rules.js"), "export const minimum = 1;\n");
  return { base, root, cfg: parseProjectConfig({ root, output: path.join(base, "out") }), cleanup: () => {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("domain-knowledge-"));
    fs.rmSync(base, { recursive: true, force: true });
  } };
}
const draft: KnowledgeDraft = { kind: "rule", title: "最低数量", statement: "最低数量为1。", evidence: ["F:root/rules.js"], uncertainties: [] };

test("人工接受的替代/冲突控制默认上下文，候选不改变已有规则且拒绝循环", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const ids = (await extractKnowledge(index, f.cfg, "规则", model([draft, { ...draft, title: "新版数量规则" }]))).created;
    const first = ids[0]!, second = ids[1]!;
    await reviewKnowledge(index, f.cfg, { id: first, revision: 1, decision: "accept", note: "初版有效" });
    await reviewKnowledge(index, f.cfg, { id: second, revision: 1, decision: "revise", note: "替代初版", draft: { ...draft, title: "新版数量规则", supersedes: [first] } });
    assert.deepEqual(acceptedKnowledgeContext(index, f.cfg, "数量", 6000).evidence, [`K:${first}:2`]);
    await reviewKnowledge(index, f.cfg, { id: second, revision: 2, decision: "accept", note: "确认替代" });
    assert.deepEqual(acceptedKnowledgeContext(index, f.cfg, "数量", 6000).evidence, [`K:${second}:3`]);
    await reviewKnowledge(index, f.cfg, { id: first, revision: 2, decision: "revise", note: "尝试循环", draft: { ...draft, supersedes: [second] } });
    await assert.rejects(() => reviewKnowledge(index, f.cfg, { id: first, revision: 3, decision: "accept", note: "循环" }), /循环/);
    await reviewKnowledge(index, f.cfg, { id: first, revision: 3, decision: "revise", note: "记录冲突", draft: { ...draft, conflicts: [second] } });
    await reviewKnowledge(index, f.cfg, { id: first, revision: 4, decision: "accept", note: "待解决冲突" });
    assert.equal(acceptedKnowledgeContext(index, f.cfg, "数量", 6000).evidence.length, 0);
  } finally { f.cleanup(); }
});
function model(entries: unknown[], effect?: () => void): Model {
  let calls = 0;
  return async () => {
    if (++calls === 1) return JSON.stringify({ readFiles: [{ id: "root/rules.js" }] });
    effect?.(); return JSON.stringify({ entries });
  };
}

test("候选须经指定修订审核才可检索，模型不能自行确认，重复提取不覆盖人工决定", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const result = await extractKnowledge(index, f.cfg, "最低数量", model([{ ...draft, decision: "accepted" }]));
    const id = result.created[0]!;
    assert.equal(latestKnowledge(loadKnowledgeLedger(f.cfg))[0]!.decision, "candidate");
    assert.equal(acceptedKnowledgeContext(index, f.cfg, "最低数量", 4000).evidence.length, 0);
    const accepted = await reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "accept", note: "已核对规则与源码" });
    assert.equal(accepted.revision, 2); assert.equal(accepted.origin, "human");
    assert.deepEqual(acceptedKnowledgeContext(index, f.cfg, "最低数量", 4000).evidence, [`K:${id}:2`]);
    const duplicate = await extractKnowledge(index, f.cfg, "最低数量", model([{ ...draft, statement: "错误覆盖" }]));
    assert.equal(duplicate.skipped, 1);
    assert.equal(latestKnowledge(loadKnowledgeLedger(f.cfg))[0]!.statement, draft.statement);
    let calls = 0;
    const answer = await answerProject(index, f.cfg, "最低数量是什么", async (prompt) => {
      assert.ok(prompt.includes(`K:${id}:2`));
      return ++calls === 1 ? JSON.stringify({ readFiles: [] }) :
        JSON.stringify({ answer: "最低数量为1", evidence: [`K:${id}:2`], uncertainties: [] });
    });
    assert.ok(answer.includes(`K:${id}:2`));
    await assert.rejects(() => reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "reject", note: "旧版本" }), /修订版本/);
    await reviewKnowledge(index, f.cfg, { id, revision: 2, decision: "reject", note: "撤销" });
    assert.equal(acceptedKnowledgeContext(index, f.cfg, "最低数量", 4000).evidence.length, 0);
    const status = JSON.parse(fs.readFileSync(path.join(f.cfg.output, "knowledge-status.json"), "utf8"));
    assert.equal(status.ask.status, "stale");
    assert.equal(status.businessKnowledge.rejected, 1);
    assert.equal((await listKnowledge(index, f.cfg, id) as unknown[]).length, 3);
  } finally { f.cleanup(); }
});

test("证据变化使已确认知识退出上下文，修订重新绑定证据但必须再次确认", async () => {
  const f = fixture();
  try {
    let index = await buildProjectIndex(f.cfg);
    const id = (await extractKnowledge(index, f.cfg, "规则", model([draft]))).created[0]!;
    await reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "accept", note: "已验证" });
    fs.writeFileSync(path.join(f.root, "rules.js"), "export const minimum = 2;\n");
    index = await buildProjectIndex(f.cfg);
    assert.equal(acceptedKnowledgeContext(index, f.cfg, "规则", 4000).evidence.length, 0);
    await assert.rejects(() => reviewKnowledge(index, f.cfg, { id, revision: 2, decision: "accept", note: "再确认" }), /过期/);
    const revised = await reviewKnowledge(index, f.cfg, { id, revision: 2, decision: "revise", note: "规则更新",
      draft: { ...draft, title: "更新后的最低数量", statement: "最低数量为2。" } });
    assert.equal(revised.decision, "candidate"); assert.equal(revised.revision, 3);
    await reviewKnowledge(index, f.cfg, { id, revision: 3, decision: "accept", note: "已核对新证据" });
    assert.ok(acceptedKnowledgeContext(index, f.cfg, "规则", 4000).text.includes("最低数量为2"));
    const duplicate = await extractKnowledge(index, f.cfg, "规则", model([{ ...draft, title: "更新后的最低数量" }]));
    assert.equal(duplicate.created.length, 0);
  } finally { f.cleanup(); }
});

test("候选批次非法证据或源码变化时不部分写入", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    await assert.rejects(() => extractKnowledge(index, f.cfg, "规则", model([draft,
      { ...draft, title: "无证据", evidence: ["F:missing"] }])), /未读取/);
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
    await assert.rejects(() => extractKnowledge(index, f.cfg, "规则", model([draft], () => {
      fs.writeFileSync(path.join(f.root, "rules.js"), "export const minimum = 3;");
    })), /源码已变化/);
    assert.equal(loadKnowledgeLedger(f.cfg).revisions.length, 0);
  } finally { f.cleanup(); }
});

test("四类知识受支持，审核必填理由且人工记录损坏不能被自动覆盖", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const result = await extractKnowledge(index, f.cfg, "知识", model(["concept", "rule", "decision", "contract"].map((kind) => ({ ...draft, kind }))));
    assert.equal(result.created.length, 4);
    await assert.rejects(() => reviewKnowledge(index, f.cfg, { id: result.created[0]!, revision: 1, decision: "accept", note: "" }), /理由/);
    const target = path.join(f.cfg.output, "knowledge/domain.json");
    const corrupt = '{"version":1,"revisions":[null]}'; fs.writeFileSync(target, corrupt);
    assert.throws(() => loadKnowledgeLedger(f.cfg), /损坏/);
    await assert.rejects(() => extractKnowledge(index, f.cfg, "知识", model([draft])), /损坏/);
    assert.equal(fs.readFileSync(target, "utf8"), corrupt);
  } finally { f.cleanup(); }
});

test("业务知识在问答期间被外部修改时旧回答不发布", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const id = (await extractKnowledge(index, f.cfg, "规则", model([draft]))).created[0]!;
    await reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "accept", note: "已核对" });
    let calls = 0;
    await assert.rejects(() => answerProject(index, f.cfg, "规则", async () => {
      if (++calls === 1) return JSON.stringify({ readFiles: [] });
      const ledger = loadKnowledgeLedger(f.cfg);
      ledger.revisions.push({ ...ledger.revisions.at(-1)!, revision: 3, decision: "rejected", rationale: "外部修改" });
      saveKnowledgeLedger(f.cfg, ledger);
      return JSON.stringify({ answer: "旧结论", evidence: [`K:${id}:2`], uncertainties: [] });
    }), /业务知识修订/);
    assert.ok(!fs.existsSync(path.join(f.cfg.output, "answer.md")));
  } finally { f.cleanup(); }
});

test("真实 CLI 无模型配置也可查看、确认和修订知识", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const id = (await extractKnowledge(index, f.cfg, "规则", model([draft]))).created[0]!;
    const config = path.join(f.base, "project.config.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg));
    const cli = (args: string[]) => run(process.execPath, [path.join(__dirname, "cli.js"), ...args, "--config", config], { timeoutMs: 30000 });
    let result = await cli(["knowledge-list"]);
    assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout)[0].decision, "candidate");
    result = await cli(["knowledge-review", "--id", id, "--revision", "1", "--decision", "accept", "--note", "人工核对"]);
    assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).decision, "accepted");
    const entryFile = path.join(f.base, "entry.json");
    fs.writeFileSync(entryFile, JSON.stringify({ ...draft, statement: "已补充范围的规则" }));
    result = await cli(["knowledge-review", "--id", id, "--revision", "2", "--decision", "revise", "--note", "补充", "--entry-file", entryFile]);
    assert.equal(result.code, 0, result.stderr); assert.equal(JSON.parse(result.stdout).decision, "candidate");
    result = await cli(["knowledge-list", "--id", id]);
    assert.equal(JSON.parse(result.stdout).length, 3);
  } finally { f.cleanup(); }
});

test("代码生成引用有效知识，驳回后不再注入也不能继续引用旧修订", async () => {
  const f = fixture();
  try {
    const index = await buildProjectIndex(f.cfg);
    const id = (await extractKnowledge(index, f.cfg, "规则", model([draft]))).created[0]!;
    await reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "accept", note: "已核对实现" });
    const ref = `K:${id}:2`;
    const generate = (expected: boolean): Model => {
      let calls = 0;
      return async (prompt) => {
        assert.equal(prompt.includes(`[${ref}]`), expected);
        if (++calls === 1) return JSON.stringify({ summary: "调整最低数量", readFiles: [], questions: [] });
        return JSON.stringify({ summary: "最低数量改为2", questions: [], edits: [{ file: "root/rules.js", operation: "replace",
          search: "minimum = 1", replace: "minimum = 2", reason: "依据知识调整", evidence: [ref] }] });
      };
    };
    let result = await developProject(index, f.cfg, "最低数量改为2", generate(true));
    assert.equal(result.status, "unverified", result.error);
    const manifest = JSON.parse(fs.readFileSync(path.join(result.directory, "manifest.json"), "utf8"));
    assert.ok(typeof manifest.domain === "string" && manifest.domain.length === 64);
    await reviewKnowledge(index, f.cfg, { id, revision: 2, decision: "reject", note: "撤销旧规则" });
    result = await developProject(index, f.cfg, "最低数量改为2", generate(false));
    assert.equal(result.status, "failed"); assert.match(result.error!, /证据/);
    assert.equal(fs.readFileSync(path.join(f.root, "rules.js"), "utf8"), "export const minimum = 1;\n");
  } finally { f.cleanup(); }
});

test("历史标题不会被重新提取，删除源码使知识过期且保留全部修订", async () => {
  const f = fixture();
  try {
    let index = await buildProjectIndex(f.cfg);
    const id = (await extractKnowledge(index, f.cfg, "规则", model([draft]))).created[0]!;
    await reviewKnowledge(index, f.cfg, { id, revision: 1, decision: "revise", note: "修改标题",
      draft: { ...draft, title: "中间标题" } });
    await reviewKnowledge(index, f.cfg, { id, revision: 2, decision: "revise", note: "再次修改标题",
      draft: { ...draft, title: "最终标题" } });
    const duplicate = await extractKnowledge(index, f.cfg, "规则", model([{ ...draft, title: "中间标题" }]));
    assert.equal(duplicate.created.length, 0); assert.equal(duplicate.skipped, 1);
    await reviewKnowledge(index, f.cfg, { id, revision: 3, decision: "accept", note: "确认最终定义" });
    fs.unlinkSync(path.join(f.root, "rules.js")); index = await buildProjectIndex(f.cfg);
    const entries = await listKnowledge(index, f.cfg) as { current: boolean }[];
    assert.equal(entries[0]!.current, false);
    assert.equal(acceptedKnowledgeContext(index, f.cfg, "规则", 4000).evidence.length, 0);
    assert.equal((await listKnowledge(index, f.cfg, id) as unknown[]).length, 4);
  } finally { f.cleanup(); }
});
