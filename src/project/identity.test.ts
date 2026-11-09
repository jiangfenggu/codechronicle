import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { projectIdentity } from "./identity";
import { hash } from "./paths";
import { loadEvents, recordArtifactEvents } from "./events";
import { extractExperiences, reviewExperience } from "./experience";
import { acceptedExperienceContext, loadExperiences } from "./experience-store";

async function fixture(action: (base: string, cfg: ReturnType<typeof parseProjectConfig>) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-identity-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "payment.js"), "export const minimum = 1;\n");
    await action(base, parseProjectConfig({ root, output: path.join(base, "out"), contextChars: 16000 }));
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-identity-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

test("项目身份持久保存，源码和原生输出一起搬迁后已审核经验仍可召回", async () => fixture(async (base, cfg) => {
  const index = await buildProjectIndex(cfg); const id = projectIdentity(cfg);
  assert.equal(index.projectId, id); assert.notEqual(id, hash(cfg.root));
  const artifact = path.join(cfg.output, "lesson.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "sample", summary: "payment boundary", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const events = loadEvents(cfg);
  let calls = 0;
  const extracted = await extractExperiences(index, cfg, "root", "payment", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [{
    title: "payment boundary", problem: "check payment boundary", conditions: ["root payment implementation"], solution: "check the minimum", contraindications: [],
    repositories: ["root"], sourceEvents: [events[0]!.id], evidence: ["F:root/payment.js"],
  }] }));
  const experience = await reviewExperience(index, cfg, { id: extracted.created[0]!, revision: 1, decision: "accept", note: "checked source and conditions" });
  const movedRoot = path.join(base, "moved-source"), movedOutput = path.join(base, "moved-output");
  fs.cpSync(cfg.root, movedRoot, { recursive: true }); fs.cpSync(cfg.output, movedOutput, { recursive: true });
  const moved = parseProjectConfig({ root: movedRoot, output: movedOutput, contextChars: 16000 });
  const movedIndex = await buildProjectIndex(moved);
  assert.equal(projectIdentity(moved), id); assert.equal(movedIndex.projectId, index.projectId);
  assert.deepEqual(loadEvents(moved), loadEvents(cfg)); assert.deepEqual(loadExperiences(moved), loadExperiences(cfg));
  assert.deepEqual(acceptedExperienceContext(movedIndex, moved, "payment boundary", new Set(["root"]), 4000).evidence, [`X:${experience.id}:2`]);
}));

test("旧目录哈希身份自动迁移为持久记录，不改写工程事件ID", async () => fixture(async (_base, cfg) => {
  fs.mkdirSync(cfg.output); const artifact = path.join(cfg.output, "legacy.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(cfg, artifact, [{ kind: "audit", repositories: ["root"], source: "legacy", summary: "payment", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const original = fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json"), "utf8");
  assert.equal(projectIdentity(cfg), hash(cfg.root));
  const index = await buildProjectIndex(cfg);
  assert.equal(index.projectId, hash(cfg.root));
  assert.equal(fs.readFileSync(path.join(cfg.output, "knowledge/engineering-events.json"), "utf8"), original);
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.output, "knowledge/project-identity.json"), "utf8")).migrated, true);
  assert.equal((await buildProjectIndex(cfg)).projectId, index.projectId);
}));

test("显式项目ID、旧输出搬迁确认及冲突损坏均有明确边界", async () => fixture(async (base, cfg) => {
  const explicit = { ...cfg, projectId: "payment-service" };
  assert.equal((await buildProjectIndex(explicit)).projectId, "payment-service");
  const file = path.join(cfg.output, "knowledge/project-identity.json"), before = fs.readFileSync(file, "utf8");
  await assert.rejects(() => buildProjectIndex({ ...cfg, projectId: "other-service" }), /身份不符/);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  fs.writeFileSync(file, "{broken");
  await assert.rejects(() => buildProjectIndex(cfg), /身份记录损坏/); assert.equal(fs.readFileSync(file, "utf8"), "{broken");
  const oldOutput = path.join(base, "old-output"); fs.mkdirSync(oldOutput);
  const old = { ...cfg, output: oldOutput };
  const artifact = path.join(oldOutput, "legacy.json"); fs.writeFileSync(artifact, "{}");
  recordArtifactEvents(old, artifact, [{ kind: "audit", repositories: ["root"], source: "legacy", summary: "payment", outcome: "needs-verification", evidence: ["F:root/payment.js"] }]);
  const movedRoot = path.join(base, "old-moved-source"); fs.cpSync(cfg.root, movedRoot, { recursive: true });
  const moved = { ...old, root: movedRoot };
  await assert.rejects(() => buildProjectIndex(moved), /原目录|原记录/);
  assert.equal(fs.existsSync(path.join(oldOutput, "knowledge/project-identity.json")), false);
  assert.equal((await buildProjectIndex({ ...moved, projectId: hash(cfg.root) })).projectId, hash(cfg.root));
}));

test("配置校验和只读身份查询不初始化输出，非法ID不回显配置", async () => fixture(async (_base, cfg) => {
  assert.equal(fs.existsSync(cfg.output), false); assert.equal(projectIdentity(cfg), hash(cfg.root));
  assert.equal(fs.existsSync(cfg.output), false);
  assert.throws(() => parseProjectConfig({ ...cfg, projectId: "../secret" }), /projectId/);
}));
