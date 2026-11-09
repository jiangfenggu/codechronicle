/** C 阶段配置及入口边界：验证只读索引、HTTP授权和参数误用，不访问外部提供器。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { maintenanceGovernance, parseMemoryGovernance } from "./scenario-config";
import { parseJobInput, executeJob } from "./service-actions";
import { parseServerConfig } from "./server-config";
import { loadMaintenanceIndex } from "./maintenance-index";
import { HELP, projectMain } from "./cli";
import { bindEvidence, loadKnowledgeLedger, saveKnowledgeLedger } from "./domain-store";
import { run } from "../exec";
import type { MaintenanceProposalView, ProjectConfig } from "./types";

/**
 * 创建独立的无Git项目及输出范围，结束时核对临时路径再清理。
 * @param action 测试动作。
 * @returns 所有断言执行完成。
 */
async function fixture(action: (directory: string, cfg: ProjectConfig) => Promise<void>): Promise<void> {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "maintenance-entry-"));
  try {
    const root = path.join(directory, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "app.ts"), "export const value = 1;\n");
    await action(directory, parseProjectConfig({ root, output: path.join(directory, "out"),
      memoryGovernance: { maintenance: { enabled: true } } }));
  } finally {
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith("maintenance-entry-"));
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("maintenance config: independent disabled defaults and strict unsupported options", async () => fixture(async (_directory, cfg) => {
  assert.deepEqual(maintenanceGovernance({ ...cfg, memoryGovernance: undefined }),
    { enabled: false, useEmbedding: false, maxEntries: 2000, maxPairs: 5000, maxProposals: 100 });
  assert.equal(maintenanceGovernance(cfg).enabled, true);
  for (const maintenance of [null, [], { enabled: 1 }, { enabled: null }, { useEmbedding: true }, { useEmbedding: null },
    { maxEntries: 2001 }, { maxPairs: 5001 }, { maxProposals: 101 }, { maxPairs: 0 }, { maxProposals: "1" }, { future: false }]) {
    assert.throws(() => parseMemoryGovernance({ maintenance }));
  }
}));

test("maintenance HTTP: explicit plan/list only; review/apply and widened DTO fields rejected", () => {
  const defaults = parseServerConfig({ tokenEnv: "TEST_TOKEN" });
  assert.equal(defaults.allowedActions.includes("maintenance-plan"), false);
  assert.equal(defaults.allowedActions.includes("maintenance-list"), false);
  assert.deepEqual(parseServerConfig({ tokenEnv: "TEST_TOKEN", allowedActions: ["maintenance-plan", "maintenance-list"] }).allowedActions,
    ["maintenance-plan", "maintenance-list"]);
  assert.deepEqual(parseJobInput({ action: "maintenance-plan", kind: "knowledge" }), { action: "maintenance-plan", kind: "knowledge" });
  assert.deepEqual(parseJobInput({ action: "maintenance-list", id: "a".repeat(32) }), { action: "maintenance-list", id: "a".repeat(32) });
  for (const input of [{ action: "maintenance-plan" }, { action: "maintenance-review" }, { action: "maintenance-apply" },
    { action: "maintenance-list", id: "a".repeat(24) }, { action: "maintenance-plan", kind: "knowledge", scenario: {} },
    { action: "maintenance-plan", kind: "knowledge", apply: true }, { action: "maintenance-list", kind: "knowledge" }]) {
    assert.throws(() => parseJobInput(input));
  }
});

test("maintenance CLI: illegal options fail before index or project writes", async () => {
  for (const argv of [["maintenance-plan"], ["maintenance-plan", "--kind", "knowledge", "--apply"],
    ["maintenance-list", "--kind", "knowledge"], ["maintenance-plan", "--kind", "knowledge", "--intent", "x"],
    ["maintenance-review", "--id", "a".repeat(32), "--revision", "1", "--decision", "accept", "--note", "reviewed"],
    ["maintenance-list", "--survivor-id", "a".repeat(24)]]) {
    await assert.rejects(projectMain(argv));
  }
});

test("maintenance CLI and HTTP: use existing index without rewriting index, identity or events", async () => fixture(async (directory, cfg) => {
  await buildProjectIndex(cfg);
  const indexFile = path.join(cfg.output, "index.json"), bytes = fs.readFileSync(indexFile);
  const snapshot = () => ["index.json", "knowledge/project-identity.json", "knowledge/engineering-events.json", "knowledge/domain.json", "knowledge/experiences.json"].map((file) => {
    const target = path.join(cfg.output, file); return fs.existsSync(target) ? fs.readFileSync(target).toString("base64") : null;
  });
  const before = snapshot();
  const configFile = path.join(directory, "project.json");
  fs.writeFileSync(configFile, JSON.stringify({ root: cfg.root, output: cfg.output, memoryGovernance: { maintenance: { enabled: true } } }));
  const result = await run(process.execPath, [path.join(__dirname, "cli.js"), "maintenance-plan", "--config", configFile, "--kind", "knowledge"]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).proposals, []);
  assert.equal(result.stderr.includes("正在更新"), false);
  const listed = await executeJob(cfg, parseJobInput({ action: "maintenance-list" }));
  assert.deepEqual(listed, []);
  assert.deepEqual(snapshot(), before);
  assert.deepEqual(fs.readFileSync(indexFile), bytes);
  const disabled = { ...cfg, memoryGovernance: parseMemoryGovernance({ maintenance: { enabled: false } }) };
  assert.deepEqual(await executeJob(disabled, parseJobInput({ action: "maintenance-list" })), []);
  await assert.rejects(executeJob(disabled, parseJobInput({ action: "maintenance-plan", kind: "knowledge" })), /启用|关闭|enabled/);
}));

test("maintenance index: missing or changed source requires explicit index; no implicit refresh", async () => fixture(async (_directory, cfg) => {
  await assert.rejects(loadMaintenanceIndex(cfg), /先执行 index/);
  await buildProjectIndex(cfg);
  const before = fs.readFileSync(path.join(cfg.output, "index.json"));
  fs.writeFileSync(path.join(cfg.root, "app.ts"), "export const value = 2;\n");
  await assert.rejects(loadMaintenanceIndex(cfg), /重新索引/);
  assert.equal((await loadMaintenanceIndex(cfg, { verifyLive: false })).files.length, 1);
  assert.deepEqual(await executeJob(cfg, parseJobInput({ action: "maintenance-list" })), []);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, "index.json")), before);
}));

test("D CLI rejects inappropriate manual/apply arguments before reading any config", async () => {
  const id = "a".repeat(24), target = "b".repeat(24);
  const apply = ["maintenance-apply", "--kind", "knowledge", "--id", "a".repeat(32), "--revision", "1",
    "--expected-hash", "b".repeat(64), "--approval-hash", "c".repeat(64), "--operation-id", "d".repeat(32)];
  for (const argv of [
    ["maintenance-plan", "--kind", "knowledge", "--id", id],
    ["maintenance-plan", "--kind", "knowledge", "--action", "archive"],
    ["maintenance-plan", "--kind", "experience", "--action", "supersede", "--id", id, "--target-id", target],
    ["maintenance-plan", "--kind", "knowledge", "--action", "archive", "--id", id, "--relation", "supersedes"],
    ["maintenance-plan", "--kind", "knowledge", "--action", "supersede", "--id", id, "--target-id", id],
    ["maintenance-plan", "--kind", "knowledge", "--action", "remove-relation", "--id", id, "--target-id", target],
    ["maintenance-plan", "--kind", "knowledge", "--action", "exact-duplicate", "--target-id", target],
    ["maintenance-list", "--operation-id", "d".repeat(32)],
    apply.slice(0, -2), [...apply, "--decision", "accept"], [...apply, "--scope", "root"], [...apply, "--apply"],
    [...apply.slice(0, 6), "--revision", "1e0", ...apply.slice(8)],
  ]) await assert.rejects(projectMain([...argv, "--config", path.join(os.tmpdir(), "missing-d-config.json")]),
    (error: unknown) => error instanceof Error && !error.message.includes("ENOENT"));
  for (const input of [{ action: "maintenance-plan", kind: "knowledge", maintenanceAction: "archive", id },
    { action: "maintenance-plan", kind: "knowledge", targetId: target },
    { action: "maintenance-review" }, { action: "maintenance-apply" }]) assert.throws(() => parseJobInput(input));
  assert.throws(() => parseServerConfig({ tokenEnv: "TEST_TOKEN", allowedActions: ["maintenance-apply"] }));
  assert.ok(HELP.includes("maintenance-apply")); assert.ok(HELP.includes("--approval-hash"));
});

test("D CLI manual archive, approval, apply and exact replay leave index/events intact", async () => fixture(async (directory, cfg) => {
  const index = await buildProjectIndex(cfg), id = "1".repeat(24);
  const original = { id, revision: 1, kind: "rule" as const, title: "manual boundary", statement: "Check the boundary.",
    evidence: ["F:root/app.ts"], uncertainties: [], lifecycle: "active" as const, decision: "candidate" as const,
    origin: "human" as const, rationale: "fixture", createdAt: "2026-11-03T00:00:00.000Z", anchors: bindEvidence(index, ["F:root/app.ts"]) };
  saveKnowledgeLedger(cfg, { version: 2, revisions: [original], appliedOperations: [] });
  const indexBytes = fs.readFileSync(path.join(cfg.output, "index.json"));
  const eventsFile = path.join(cfg.output, "knowledge/engineering-events.json");
  const eventBytes = fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null;
  const configFile = path.join(directory, "d-project.json");
  fs.writeFileSync(configFile, JSON.stringify({ root: cfg.root, output: cfg.output, memoryGovernance: { maintenance: { enabled: true } } }));
  const invoke = async (argv: string[]) => {
    const result = await run(process.execPath, [path.join(__dirname, "cli.js"), ...argv, "--config", configFile]);
    assert.equal(result.code, 0, result.stderr); return JSON.parse(result.stdout) as unknown;
  };
  const planned = await invoke(["maintenance-plan", "--kind", "knowledge", "--action", "archive", "--id", id]) as { proposals: MaintenanceProposalView[] };
  assert.equal(loadKnowledgeLedger(cfg).revisions.length, 1);
  const proposal = planned.proposals[0]!;
  const approved = await invoke(["maintenance-review", "--id", proposal.proposal.id, "--revision", "1", "--expected-hash",
    proposal.latest.planHash, "--decision", "accept", "--note", "核对归档不改变候选决定"]) as MaintenanceProposalView;
  const argv = ["maintenance-apply", "--kind", "knowledge", "--id", proposal.proposal.id, "--revision", "1", "--expected-hash",
    proposal.latest.planHash, "--approval-hash", approved.proposal.reviews.at(-1)!.approvalHash, "--operation-id", "a".repeat(32)];
  const applied = await invoke(argv) as { status: string; replayed: boolean };
  assert.equal(applied.status, "applied"); assert.equal(applied.replayed, false);
  const ledger = loadKnowledgeLedger(cfg);
  assert.equal(ledger.revisions.length, 2); assert.equal(ledger.revisions[1]!.decision, "candidate");
  assert.equal(ledger.revisions[1]!.lifecycle, "archived"); assert.deepEqual(ledger.revisions[0], original);
  assert.equal((await invoke(argv) as { replayed: boolean }).replayed, true);
  assert.deepEqual(loadKnowledgeLedger(cfg), ledger);
  assert.deepEqual(fs.readFileSync(path.join(cfg.output, "index.json")), indexBytes);
  assert.deepEqual(fs.existsSync(eventsFile) ? fs.readFileSync(eventsFile) : null, eventBytes);
  const disabledFile = path.join(directory, "disabled.json");
  fs.writeFileSync(disabledFile, JSON.stringify({ root: cfg.root, output: cfg.output }));
  const rejected = await run(process.execPath, [path.join(__dirname, "cli.js"), ...argv, "--config", disabledFile]);
  assert.notEqual(rejected.code, 0); assert.match(rejected.stderr, /启用/);
  assert.deepEqual(loadKnowledgeLedger(cfg), ledger);
  const completion = await run(process.execPath, [path.join(__dirname, "cli.js"), "completions"]);
  assert.equal(completion.code, 0); assert.match(completion.stdout, /maintenance-apply/); assert.match(completion.stdout, /--operation-id/);
}));
