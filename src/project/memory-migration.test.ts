import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { loadKnowledgeLedger } from "./domain-store";
import { loadExperiences } from "./experience-store";
import { migrateMemory } from "./memory-migration";
import { hash } from "./paths";
import type { ProjectConfig } from "./types";

// 修改 Node 原模块而非 TypeScript 的只读 namespace 包装，注入仅限当前测试进程。
const nativeFs = require("node:fs") as typeof fs;

type Kind = "knowledge" | "experience";
interface RawLedger {
  version: number;
  revisions: Record<string, unknown>[];
  appliedOperations?: unknown[];
}
interface Fixture { base: string; cfg: ProjectConfig }

/**
 * 只建立原始账本，不调用建库或模型，防止迁移预览被扫描副作用掩盖。
 * 原始 JSON 故意保留空格和 CRLF，备份必须保存字节而非重新序列化。
 */
async function fixture(action: (f: Fixture) => Promise<void>): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-memory-migration-"));
  try {
    const root = path.join(base, "source"); fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "rules.js"), "export const minimum = 1;\n");
    const cfg = parseProjectConfig({ root, output: path.join(base, "output"), projectId: "migration-test-project",
      gitExe: path.join(base, "git-must-not-run.exe") });
    await action({ base, cfg });
  } finally {
    assert.equal(path.dirname(base), os.tmpdir());
    assert.ok(path.basename(base).startsWith("cc-memory-migration-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}

const ledgerPath = (cfg: ProjectConfig, kind: Kind): string =>
  path.join(cfg.output, "knowledge", kind === "knowledge" ? "domain.json" : "experiences.json");

function knowledgeLedger(): RawLedger {
  const first = { kind: "rule", title: "最低数量", statement: " 最低数量为 1。 ", evidence: ["F:root/rules.js"], uncertainties: [],
    applicability: "current", id: "a".repeat(24), revision: 1, decision: "candidate", origin: "model", rationale: "",
    createdAt: "2026-11-03T00:00:00.000Z", anchors: [{ evidence: "F:root/rules.js", fingerprint: "1".repeat(64) }] };
  return { version: 1, revisions: [first,
    { ...first, revision: 2, decision: "accepted", origin: "human", rationale: "已核对原始实现" },
    { ...first, revision: 3, decision: "rejected", origin: "human", rationale: "已撤销；历史须保留" },
    { ...first, id: "b".repeat(24), title: "历史规则", applicability: "historical", evidence: ["C:root:" + "c".repeat(40)],
      anchors: [{ evidence: "C:root:" + "c".repeat(40), fingerprint: "2".repeat(64) }], supersedes: [first.id], conflicts: [] }] };
}

function experienceLedger(project: string): RawLedger {
  const event = "E:" + "d".repeat(32);
  const first = { title: "payment boundary", problem: "Avoid repeated payments", conditions: ["only the original root service"],
    solution: "Check the original validation and idempotency boundary", contraindications: ["not for unverified refunds"],
    repositories: ["root"], sourceEvents: [event], evidence: ["F:root/rules.js"], id: "e".repeat(24), revision: 1,
    project, createdAt: "2026-11-03T00:00:00.000Z", decision: "candidate", origin: "model", rationale: "",
    anchors: [{ evidence: "F:root/rules.js", fingerprint: "3".repeat(64) }],
    eventAnchors: [{ id: event, fingerprint: "4".repeat(64) }] };
  return { version: 1, revisions: [first,
    { ...first, revision: 2, decision: "accepted", origin: "human", rationale: "作为历史失败案例核对" },
    { ...first, revision: 3, decision: "rejected", origin: "human", rationale: "保留撤销历史" }] };
}

function writeLedger(cfg: ProjectConfig, kind: Kind, ledger: RawLedger): Buffer {
  const file = ledgerPath(cfg, kind); fs.mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from("  " + JSON.stringify(ledger, null, 2).replace(/\n/g, "\r\n") + "\r\n");
  fs.writeFileSync(file, bytes); return bytes;
}

/** 对比实际产物的名称及哈希；不能用重新解析 JSON 的等价性代替原字节检查。 */
function filesIn(directory: string, base = directory): Map<string, string> {
  const files = new Map<string, string>();
  if (!fs.existsSync(directory)) return files;
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      for (const [name, digest] of filesIn(target, base)) files.set(name, digest);
    } else if (entry.isFile()) files.set(path.relative(base, target), hash(fs.readFileSync(target)));
    else files.set(path.relative(base, target), "non-regular");
  }
  return new Map([...files].sort(([a], [b]) => a.localeCompare(b)));
}

function assertMigrated(previous: RawLedger, migrated: RawLedger): void {
  assert.equal(migrated.version, 2);
  assert.deepEqual(migrated.appliedOperations, []);
  assert.equal(migrated.revisions.length, previous.revisions.length);
  migrated.revisions.forEach((entry, i) => {
    assert.equal(entry.lifecycle, "active");
    assert.equal(Object.hasOwn(entry, "scenarioRule"), false, "迁移不能把旧文字条件转成空规则或 scope-only");
    const original = { ...entry }; delete original.lifecycle;
    assert.deepEqual(original, previous.revisions[i], "迁移必须保留原正文、决定、引用、关系及锚点");
  });
}

test("迁移预览只读取指定账本，原字节与产物集合保持不变", async () => fixture(async ({ cfg }) => {
  writeLedger(cfg, "knowledge", knowledgeLedger());
  const before = filesIn(cfg.output);
  const result = await migrateMemory(cfg, "knowledge");
  assert.ok(result);
  assert.deepEqual(filesIn(cfg.output), before);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/project-identity.json")), false);
  assert.equal(fs.existsSync(path.join(cfg.output, "index.json")), false);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/engineering-events.json")), false);
}));

test("显式 K 迁移保存精确原字节备份及校验清单，只增加兼容默认字段", async () => fixture(async ({ cfg }) => {
  const previous = knowledgeLedger(); const original = writeLedger(cfg, "knowledge", previous);
  const before = filesIn(cfg.output);
  await migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) });
  const migrated = JSON.parse(fs.readFileSync(ledgerPath(cfg, "knowledge"), "utf8")) as RawLedger;
  assertMigrated(previous, migrated);
  assert.equal(loadKnowledgeLedger(cfg).version, 2);
  const added = [...filesIn(cfg.output)].filter(([name]) => !before.has(name));
  const backup = added.filter(([name]) => fs.readFileSync(path.join(cfg.output, name)).equals(original));
  assert.equal(backup.length, 1, "必须有一份可精确恢复原字节的独立备份");
  const manifests = added.filter(([name]) => /\.json$/i.test(name) && name !== backup[0]![0]);
  assert.ok(manifests.some(([name]) => fs.readFileSync(path.join(cfg.output, name), "utf8").includes(hash(original))),
    "备份清单必须记录原始字节 SHA-256");
}));

test("显式 X 迁移保留文字条件、事件锚点和全部人工修订，不创建项目身份", async () => fixture(async ({ cfg }) => {
  const previous = experienceLedger(cfg.projectId!); const original = writeLedger(cfg, "experience", previous);
  await migrateMemory(cfg, "experience", { apply: true, expectedHash: hash(original) });
  assertMigrated(previous, JSON.parse(fs.readFileSync(ledgerPath(cfg, "experience"), "utf8")) as RawLedger);
  assert.equal(loadExperiences(cfg).version, 2);
  assert.equal(fs.existsSync(path.join(cfg.output, "knowledge/project-identity.json")), false);
}));

test("每次只迁移一个账本，K2/X1 与 K1/X2 都可以由新读者读取", async () => {
  for (const kind of ["knowledge", "experience"] as const) await fixture(async ({ cfg }) => {
    const originalK = writeLedger(cfg, "knowledge", knowledgeLedger());
    const originalX = writeLedger(cfg, "experience", experienceLedger(cfg.projectId!));
    await migrateMemory(cfg, kind, { apply: true, expectedHash: hash(kind === "knowledge" ? originalK : originalX) });
    assert.equal(loadKnowledgeLedger(cfg).version, kind === "knowledge" ? 2 : 1);
    assert.equal(loadExperiences(cfg).version, kind === "experience" ? 2 : 1);
    assert.deepEqual(fs.readFileSync(ledgerPath(cfg, kind === "knowledge" ? "experience" : "knowledge")),
      kind === "knowledge" ? originalX : originalK);
  });
});

test("重复迁移已 v2 账本只返回现状，不重新序列化或增加备份", async () => fixture(async ({ cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  await migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) });
  const migrated = fs.readFileSync(ledgerPath(cfg, "knowledge"));
  const before = filesIn(cfg.output);
  await migrateMemory(cfg, "knowledge");
  await migrateMemory(cfg, "knowledge", { apply: true });
  await migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(migrated) });
  assert.deepEqual(filesIn(cfg.output), before);
  await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) }));
  assert.deepEqual(filesIn(cfg.output), before);
}));

test("应用需要原始字节哈希，预览后即使只有空白变化也必须重新确认", async () => fixture(async ({ cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  const before = filesIn(cfg.output);
  await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true }));
  await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: "not-a-hash" }));
  assert.deepEqual(filesIn(cfg.output), before);
  await migrateMemory(cfg, "knowledge");
  fs.appendFileSync(ledgerPath(cfg, "knowledge"), " ");
  const changed = filesIn(cfg.output);
  await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) }));
  assert.deepEqual(filesIn(cfg.output), changed);
}));

test("不存在的账本明确失败，迁移预览和应用都不暗创建输出或空账本", async () => fixture(async ({ cfg }) => {
  assert.equal(fs.existsSync(cfg.output), false);
  await assert.rejects(() => migrateMemory(cfg, "knowledge"));
  await assert.rejects(() => migrateMemory(cfg, "experience", { apply: true, expectedHash: "0".repeat(64) }));
  assert.equal(fs.existsSync(cfg.output), false);
}));

test("损坏、超限和未来格式不能通过迁移覆盖，失败保留原字节", async () => fixture(async ({ cfg }) => {
  const file = ledgerPath(cfg, "knowledge"); fs.mkdirSync(path.dirname(file), { recursive: true });
  for (const source of ["{broken", JSON.stringify({ version: 1, revisions: [null] }),
    JSON.stringify({ version: 3, revisions: [] }), " ".repeat(8000001)]) {
    fs.writeFileSync(file, source);
    const before = filesIn(cfg.output);
    await assert.rejects(() => migrateMemory(cfg, "knowledge"));
    await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(source) }));
    assert.deepEqual(filesIn(cfg.output), before);
  }
}));

test("原账本合法但迁移后超过容量时提前失败，不留下备份或部分 v2", async () => fixture(async ({ cfg }) => {
  const template = knowledgeLedger().revisions[0]!;
  const revisions = Array.from({ length: 1000 }, (_value, i) => ({ ...template, revision: i + 1, statement: "x".repeat(7000) }));
  const remaining = 7995000 - Buffer.byteLength(JSON.stringify({ version: 1, revisions }));
  const statementLength = 7000 + Math.floor(remaining / revisions.length);
  assert.ok(statementLength > 7000 && statementLength <= 8000);
  for (const entry of revisions) entry.statement = "x".repeat(statementLength);
  const bytes = Buffer.from(JSON.stringify({ version: 1, revisions }));
  assert.ok(bytes.length < 8000000);
  assert.ok(Buffer.byteLength(JSON.stringify({ version: 2, revisions: revisions.map((entry) => ({ ...entry, lifecycle: "active" })),
    appliedOperations: [] })) > 8000000);
  const target = ledgerPath(cfg, "knowledge"); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes);
  assert.equal(loadKnowledgeLedger(cfg).version, 1);
  const before = filesIn(cfg.output);
  await assert.rejects(() => migrateMemory(cfg, "knowledge"));
  await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(bytes) }));
  assert.deepEqual(filesIn(cfg.output), before);
}));

test("经验所属项目或已保存项目身份不符时停止迁移，不重绑定历史", async () => fixture(async ({ cfg }) => {
  let original = writeLedger(cfg, "experience", experienceLedger("another-project"));
  let before = filesIn(cfg.output);
  await assert.rejects(() => migrateMemory(cfg, "experience", { apply: true, expectedHash: hash(original) }));
  assert.deepEqual(filesIn(cfg.output), before);
  original = writeLedger(cfg, "experience", experienceLedger(cfg.projectId!));
  const identityFile = path.join(cfg.output, "knowledge/project-identity.json");
  fs.writeFileSync(identityFile, JSON.stringify({ version: 1, id: "another-project", createdAt: "2026-11-03", migrated: false }));
  before = filesIn(cfg.output);
  await assert.rejects(() => migrateMemory(cfg, "experience", { apply: true, expectedHash: hash(original) }));
  assert.deepEqual(filesIn(cfg.output), before);
}));

test("输出根或账本父目录是符号链接时拒绝预览和应用，不访问外部账本", async (t) => {
  for (const linkedRoot of [false, true]) await fixture(async ({ base, cfg }) => {
    const outside = path.join(base, "outside"); fs.mkdirSync(outside);
    const linked = linkedRoot ? cfg.output : path.join(cfg.output, "knowledge");
    if (!linkedRoot) fs.mkdirSync(cfg.output);
    const outsideFile = linkedRoot ? path.join(outside, "knowledge/domain.json") : path.join(outside, "domain.json");
    fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
    const bytes = Buffer.from(JSON.stringify(knowledgeLedger())); fs.writeFileSync(outsideFile, bytes);
    try { fs.symlinkSync(outside, linked, process.platform === "win32" ? "junction" : "dir"); }
    catch (e) {
      if (["EPERM", "EACCES", "ENOTSUP"].includes((e as NodeJS.ErrnoException).code ?? "")) { t.skip("系统未授予建立符号链接的权限"); return; }
      throw e;
    }
    try {
      const before = filesIn(outside);
      await assert.rejects(() => migrateMemory(cfg, "knowledge"));
      await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(bytes) }));
      assert.deepEqual(filesIn(outside), before);
    } finally { fs.unlinkSync(linked); }
  });
});

test("真实 CLI 无模型配置可预览和迁移，--root/--output 不触发扫描", async () => fixture(async ({ base, cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  const configFile = path.join(base, "project.json");
  fs.writeFileSync(configFile, JSON.stringify({ root: cfg.root, output: cfg.output, projectId: cfg.projectId, gitExe: cfg.gitExe }));
  const cli = path.join(__dirname, "cli.js");
  const before = filesIn(cfg.output);
  const preview = await run(process.execPath, [cli, "memory-migrate", "--kind", "knowledge", "--config", configFile], { timeoutMs: 5000 });
  assert.equal(preview.code, 0, preview.stderr);
  assert.equal((JSON.parse(preview.stdout) as { sourceHash: string }).sourceHash, hash(original));
  assert.deepEqual(filesIn(cfg.output), before);
  const fromPaths = await run(process.execPath, [cli, "memory-migrate", "--kind", "knowledge", "--root", cfg.root, "--output", cfg.output], { timeoutMs: 5000 });
  assert.equal(fromPaths.code, 0, fromPaths.stderr);
  assert.deepEqual(filesIn(cfg.output), before);
  const applied = await run(process.execPath, [cli, "memory-migrate", "--kind", "knowledge", "--config", configFile,
    "--apply", "--expected-hash", hash(original)], { timeoutMs: 5000 });
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal((JSON.parse(applied.stdout) as { status: string }).status, "applied");
  assert.equal(loadKnowledgeLedger(cfg).version, 2);
  assert.equal(fs.existsSync(path.join(cfg.output, "index.json")), false);
}));

test("CLI 迁移参数严格校验，缺少种类、无效哈希与跨动作参数不会修改账本", async () => fixture(async ({ base, cfg }) => {
  writeLedger(cfg, "knowledge", knowledgeLedger());
  const configFile = path.join(base, "project.json"); fs.writeFileSync(configFile, JSON.stringify({ root: cfg.root, output: cfg.output }));
  const cli = path.join(__dirname, "cli.js"); const before = filesIn(cfg.output);
  for (const args of [
    ["memory-migrate"],
    ["memory-migrate", "--kind", "events"],
    ["memory-migrate", "--kind", "knowledge", "--apply"],
    ["memory-migrate", "--kind", "knowledge", "--apply", "--expected-hash", "bad"],
    ["memory-migrate", "--kind", "knowledge", "--question", "should not be ignored"],
    ["knowledge-list", "--kind", "knowledge"],
  ]) {
    const result = await run(process.execPath, [cli, ...args, "--config", configFile], { timeoutMs: 5000 });
    assert.notEqual(result.code, 0, JSON.stringify(args));
    assert.deepEqual(filesIn(cfg.output), before, JSON.stringify(args));
  }
}));

test("账本已提交但完成清单连续写入失败时返回 applied/incomplete，保留恢复材料", async (t) => fixture(async ({ cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  const file = ledgerPath(cfg, "knowledge");
  const renameSync = nativeFs.renameSync;
  let committed = false; let failedWrites = 0;
  const injected = Object.assign(new Error("injected-completion-manifest-failure"), { code: "EIO" });
  const rename = t.mock.method(nativeFs, "renameSync", (source: fs.PathLike, destination: fs.PathLike): void => {
    if (committed && typeof destination === "string" && path.basename(destination) === "manifest.json") {
      failedWrites++; throw injected;
    }
    renameSync(source, destination);
    if (destination === file) committed = true;
  });
  try {
    const result = await migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) });
    assert.equal(result.status, "applied"); assert.equal(result.manifestStatus, "incomplete");
    assert.ok(failedWrites >= 2, "结束清单与错误路径中的重试都应遇到故障");
    assert.match(result.warning ?? "", /已迁移/);
    assert.ok(result.backupPath); assert.ok(result.manifestPath);
    assert.deepEqual(fs.readFileSync(result.backupPath), original);
    assert.equal(loadKnowledgeLedger(cfg).version, 2);
    assert.equal(hash(fs.readFileSync(file)), result.targetHash);
    const manifest = JSON.parse(fs.readFileSync(result.manifestPath, "utf8")) as { status: string; sourceHash: string; targetHash: string };
    assert.equal(manifest.status, "prepared");
    assert.equal(manifest.sourceHash, hash(original)); assert.equal(manifest.targetHash, result.targetHash);
  } finally { rename.mock.restore(); }
  const before = filesIn(cfg.output);
  assert.equal((await migrateMemory(cfg, "knowledge", { apply: true })).status, "already-v2");
  assert.deepEqual(filesIn(cfg.output), before, "重复运行不能因清单失败重新追加迁移或备份");
}));

test("prepared 清单落盘后恢复材料被删除或篡改时拒绝提交，原账本保持不变", async (t) => {
  for (const fault of ["deleted-backup", "changed-backup", "changed-manifest"] as const) await fixture(async ({ cfg }) => {
    const original = writeLedger(cfg, "knowledge", knowledgeLedger());
    const file = ledgerPath(cfg, "knowledge"); const renameSync = nativeFs.renameSync;
    let injected = false; let manifestPath: string | undefined;
    const rename = t.mock.method(nativeFs, "renameSync", (source: fs.PathLike, destination: fs.PathLike): void => {
      renameSync(source, destination);
      if (!injected && typeof destination === "string" && path.basename(destination) === "manifest.json") {
        const manifest = JSON.parse(nativeFs.readFileSync(destination, "utf8")) as { status: string; backup: string };
        if (manifest.status === "prepared") {
          injected = true; manifestPath = destination;
          const backup = path.join(path.dirname(destination), manifest.backup);
          if (fault === "deleted-backup") nativeFs.unlinkSync(backup);
          else if (fault === "changed-backup") nativeFs.appendFileSync(backup, " ");
          else nativeFs.appendFileSync(destination, " ");
        }
      }
    });
    try {
      await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) }));
      assert.equal(injected, true); assert.deepEqual(fs.readFileSync(file), original);
      assert.equal(loadKnowledgeLedger(cfg).version, 1);
      assert.ok(manifestPath);
      assert.equal((JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { status: string }).status, "failed-before-commit");
    } finally { rename.mock.restore(); }
  });
});

test("提交后错误处理无法读取源账本时保留原错误并报告状态未知，不误报未提交", async (t) => fixture(async ({ cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  const file = ledgerPath(cfg, "knowledge"); const renameSync = nativeFs.renameSync; const readFileSync = nativeFs.readFileSync;
  const primary = Object.assign(new Error("injected-primary-manifest-failure"), { code: "EIO" });
  const secondary = Object.assign(new Error("injected-secondary-source-read-failure"), { code: "EACCES" });
  let committed = false; let failedManifest = false; let manifestPath: string | undefined;
  const rename = t.mock.method(nativeFs, "renameSync", (source: fs.PathLike, destination: fs.PathLike): void => {
    if (typeof destination === "string" && path.basename(destination) === "manifest.json") {
      manifestPath = destination;
      if (committed && !failedManifest) { failedManifest = true; throw primary; }
    }
    renameSync(source, destination);
    if (destination === file) committed = true;
  });
  const read = t.mock.method(nativeFs, "readFileSync", ((...args: unknown[]): string | Buffer => {
    if (failedManifest && args[0] === file) throw secondary;
    return Reflect.apply(readFileSync, nativeFs, args) as string | Buffer;
  }) as typeof fs.readFileSync);
  try {
    await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) }), (error: unknown) => {
      assert.ok(error instanceof Error); assert.match(error.message, /状态无法复核/);
      assert.equal(error.cause, primary, "错误处理中读取失败不能遮蔽首次提交错误");
      assert.notEqual(error, secondary); return true;
    });
    assert.equal(committed, true); assert.equal(failedManifest, true);
  } finally { read.mock.restore(); rename.mock.restore(); }
  assert.equal(loadKnowledgeLedger(cfg).version, 2, "账本实际上已提交，异常不能声称原账本未修改");
  assert.ok(manifestPath);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { status: string; backup: string };
  assert.equal(manifest.status, "commit-state-unknown");
  assert.deepEqual(fs.readFileSync(path.join(path.dirname(manifestPath), manifest.backup)), original);
}));

test("prepared 后迁移目录被换为 junction 时错误清单不得向外部目录写入", async (t) => fixture(async ({ base, cfg }) => {
  const original = writeLedger(cfg, "knowledge", knowledgeLedger());
  const file = ledgerPath(cfg, "knowledge"); const renameSync = nativeFs.renameSync;
  const outside = path.join(base, "outside-migration"); nativeFs.mkdirSync(outside);
  nativeFs.writeFileSync(path.join(outside, "manifest.json"), "external manifest must remain byte-identical\n");
  nativeFs.writeFileSync(path.join(outside, "sentinel.txt"), "external directory must not receive temporary files\n");
  const externalBefore = filesIn(outside);
  const savedDirectory = path.join(base, "detached-migration-directory");
  let linkedDirectory: string | undefined; let unavailable = false;
  const rename = t.mock.method(nativeFs, "renameSync", (source: fs.PathLike, destination: fs.PathLike): void => {
    renameSync(source, destination);
    if (!linkedDirectory && typeof destination === "string" && path.basename(destination) === "manifest.json") {
      const manifest = JSON.parse(nativeFs.readFileSync(destination, "utf8")) as { status: string };
      if (manifest.status === "prepared") {
        const directory = path.dirname(destination);
        // 只移动本测试新建的单个迁移目录，原目录和目标均须位于已验证的 fixture 内。
        assert.equal(path.dirname(directory), path.join(cfg.output, "knowledge", "migrations"));
        assert.equal(path.dirname(savedDirectory), base);
        renameSync(directory, savedDirectory);
        try { nativeFs.symlinkSync(outside, directory, process.platform === "win32" ? "junction" : "dir"); }
        catch (error) {
          renameSync(savedDirectory, directory);
          if (["EPERM", "EACCES", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) unavailable = true;
          throw error;
        }
        linkedDirectory = directory;
      }
    }
  });
  try {
    await assert.rejects(() => migrateMemory(cfg, "knowledge", { apply: true, expectedHash: hash(original) }));
    if (unavailable) { t.skip("系统未授予建立 junction 的权限"); return; }
    assert.ok(linkedDirectory, "故障必须发生在 prepared 清单已成功落盘之后");
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(filesIn(outside), externalBefore, "错误路径也必须拒绝向 junction 指向的外部目录写入");
    assert.deepEqual(fs.readFileSync(path.join(savedDirectory, "knowledge-v1.json")), original);
  } finally {
    rename.mock.restore();
    if (linkedDirectory) nativeFs.unlinkSync(linkedDirectory);
  }
}));
