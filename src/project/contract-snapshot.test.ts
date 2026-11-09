/** 原生索引/契约产物→离线快照的真实文件验收；不执行模型、业务端点或源码。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { buildContracts } from "./contract-service";
import { createContractSnapshot, readContractSnapshot, validateContractSnapshot, inspectContractSnapshot } from "./contract-snapshot";
import { compareContractSnapshots } from "./contract-diff-core";
import { hash } from "./paths";
import { buildJavaHelper } from "./semantic-tools";
import { withCancellation } from "../cancellation";
import { createContractDiff, inspectContractDiff } from "./contract-diff-service";
import { contractDiffMain } from "./contract-diff-cli";
import { projectMain } from "./cli";
import { executeContractDiff } from "./contract-diff-execution";
import { loadContractBundle } from "./contract-store";
import type { ProjectConfig } from "./types";

function spec(type = "number") { return JSON.stringify({ openapi: "3.1.0", info: { title: "合成库存🙂", version: "1" }, paths: { "/items": { post: { requestBody: { required: true, content: { "application/json": { schema: { type } } } }, responses: { "204": { description: "ok" } } } } } }, null, 2); }
const tree = (dir: string) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const file = path.join(e.parentPath, e.name); return [path.relative(dir, file), hash(fs.readFileSync(file)), fs.statSync(file).mtimeMs]; }).sort();
async function fixture(run: (cfg: ProjectConfig, base: string) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "contract-snapshot-test-"));
    try {
        const root = path.join(base, "source"); fs.mkdirSync(root); fs.writeFileSync(path.join(root, "openapi.json"), spec()); fs.writeFileSync(path.join(root, "private.txt"), "UNRELATED_BODY_MUST_NOT_BE_EXPORTED");
        const cfg = parseProjectConfig({ root, output: path.join(base, "native"), contracts: { enabled: true, services: [{ id: "inventory", roots: ["root"], adapters: [] }], specs: [{ fileId: "root/openapi.json", serviceId: "inventory", format: "openapi" }] } });
        await buildProjectIndex(cfg); await buildContracts(cfg); await run(cfg, base);
    } finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("contract-snapshot-test-")); fs.rmSync(base, { recursive: true, force: true }); }
}
test("当前原生图封存与旧源码离线比较，正文选择/双边锚点和只读性保持", () => fixture(async (cfg, base) => {
    const sources = tree(cfg.root), native = tree(cfg.output), a = await createContractSnapshot(cfg, path.join(base, "before"));
    assert.deepEqual(tree(cfg.root), sources); assert.deepEqual(tree(cfg.output), native); assert.ok(!JSON.stringify(a).includes("UNRELATED_BODY_MUST_NOT_BE_EXPORTED"));
    const frozen = tree(a.directory); assert.equal(readContractSnapshot(a.directory, a.manifestHash).snapshot.snapshotHash, a.snapshot.snapshotHash); assert.deepEqual(tree(a.directory), frozen);
    fs.writeFileSync(path.join(cfg.root, "openapi.json"), spec("integer")); await buildProjectIndex(cfg); await buildContracts(cfg);
    const b = await createContractSnapshot(cfg, path.join(base, "after")), report = compareContractSnapshots(readContractSnapshot(a.directory).snapshot, b.snapshot);
    assert.equal(report.findings.find(f => f.ruleId === "type-allowed-set")!.result, "potentially-breaking"); assert.equal(report.findings[0]!.before!.contentHash, hash(spec()));
    assert.equal(report.findings[0]!.after!.contentHash, hash(spec("integer"))); assert.deepEqual(tree(a.directory), frozen);
}));
test("快照拒绝错摘要/硬链接/额外文件，重算整体hash不能掩盖schema删改或额外正文", () => fixture(async (cfg, base) => {
    const a = await createContractSnapshot(cfg, path.join(base, "snapshot")); assert.throws(() => readContractSnapshot(a.directory, "f".repeat(64)));
    const source = path.join(a.directory, "snapshot.json"), link = path.join(base, "snapshot-alias"); fs.linkSync(source, link); assert.throws(() => readContractSnapshot(a.directory)); fs.unlinkSync(link);
    fs.writeFileSync(path.join(a.directory, "extra.json"), "{}"); assert.throws(() => readContractSnapshot(a.directory)); fs.unlinkSync(path.join(a.directory, "extra.json"));
    const changed = structuredClone(a.snapshot); changed.graph.schemas[0]!.attributes = {};
    const { snapshotHash: ignored, ...body } = changed; void ignored; changed.snapshotHash = hash(JSON.stringify(body));
    assert.throws(() => validateContractSnapshot(changed), /reproducible/);
    const extra = structuredClone(a.snapshot), file = extra.files.find(f => f.text === null)!; file.text = "UNRELATED_BODY_MUST_NOT_BE_EXPORTED";
    const { snapshotHash: old, ...parts } = extra; void old; extra.snapshotHash = hash(JSON.stringify(parts)); assert.throws(() => validateContractSnapshot(extra), /selected-body/);
}));
test("缺图/旧来源/运行中变化/取消与重叠输出均在发布前拒绝", () => fixture(async (cfg, base) => {
    for (const out of [cfg.root, path.join(cfg.root, "snapshot"), cfg.output, path.join(cfg.output, "snapshot")]) await assert.rejects(() => createContractSnapshot(cfg, out));
    const index = fs.readFileSync(path.join(cfg.output, "index.json")); fs.unlinkSync(path.join(cfg.output, "index.json")); await assert.rejects(() => createContractSnapshot(cfg, path.join(base, "no-index"))); fs.writeFileSync(path.join(cfg.output, "index.json"), index);
    const file = path.join(cfg.root, "openapi.json"), original = fs.readFileSync(file); fs.appendFileSync(file, " "); await assert.rejects(() => createContractSnapshot(cfg, path.join(base, "stale"))); fs.writeFileSync(file, original);
    await assert.rejects(() => createContractSnapshot(cfg, path.join(base, "changed"), { beforePublish: () => fs.appendFileSync(file, " ") })); assert.equal(fs.existsSync(path.join(base, "changed")), false); fs.writeFileSync(file, original);
    const interrupted = path.join(base, "interrupted"); await assert.rejects(() => createContractSnapshot(cfg, interrupted, { afterSnapshotWrite: () => fs.appendFileSync(file, " ") }));
    assert.equal(fs.existsSync(path.join(interrupted, "snapshot.json")), true); assert.equal(fs.existsSync(path.join(interrupted, "manifest.json")), false); assert.throws(() => readContractSnapshot(interrupted)); fs.writeFileSync(file, original);
    const controller = new AbortController(); controller.abort(); await assert.rejects(() => withCancellation(controller.signal, () => createContractSnapshot(cfg, path.join(base, "cancelled"))));
}));
test("真正CLI保存快照和差异，默认输出摘要不含完整规格正文，帮助不读取配置", () => fixture(async (cfg, base) => {
    const config = path.join(base, "project.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    assert.equal(await projectMain(["contract-snapshot", "--help"]), 0);
    assert.equal(await projectMain(["contract-snapshot", "--config", config, "--output", path.join(base, "cli-before")]), 0);
    fs.writeFileSync(path.join(cfg.root, "openapi.json"), spec("integer")); await buildProjectIndex(cfg); await buildContracts(cfg);
    assert.equal(await projectMain(["contract-snapshot", "--config", config, "--output", path.join(base, "cli-after")]), 0);
    assert.equal(await projectMain(["contract-diff", "--before", path.join(base, "cli-before"), "--after", path.join(base, "cli-after"), "--output", path.join(base, "cli-diff")]), 0);
    const result = inspectContractDiff(path.join(base, "cli-diff")); assert.equal(result.report.findings[0]!.result, "potentially-breaking");
    const markdown = fs.readFileSync(path.join(base, "cli-diff/report.md"), "utf8"); assert.ok(!markdown.includes('"requestBody"')); assert.ok(!markdown.includes(cfg.root));
}));
test("Java静态双边事实离线重验无需旧工具路径，仍不升级规格为spec-checked", () => fixture(async (cfg, base) => {
    const helper = await buildJavaHelper(); fs.mkdirSync(path.join(cfg.root, "provider")); fs.mkdirSync(path.join(cfg.root, "client"));
    fs.writeFileSync(path.join(cfg.root, "provider/Api.java"), 'package provider; import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.GetMapping; @RestController class Api { @GetMapping("/items") String get(){ return "x"; } }');
    fs.writeFileSync(path.join(cfg.root, "client/Api.java"), 'package client; import org.springframework.cloud.openfeign.FeignClient; import org.springframework.web.bind.annotation.GetMapping; @FeignClient(name="inventory") interface Api { @GetMapping("/items") String get(); }');
    cfg.contracts = parseProjectConfig({ ...cfg, contracts: { ...cfg.contracts, java: { javaExe: "java", helperDirectory: helper.directory, languageLevel: "17" }, services: [{ id: "inventory", roots: ["root/provider", "root/openapi.json"], adapters: ["spring-web"], environment: "test", basePath: "" }, { id: "client", roots: ["root/client"], adapters: ["openfeign"], environment: "test", basePath: "" }], clients: [{ fromService: "client", symbol: "client.Api", toService: "inventory", environment: "test" }] } }).contracts;
    fs.writeFileSync(path.join(cfg.root, "openapi.json"), spec().replace('"post"', '"get"'));
    await buildProjectIndex(cfg); const built = await buildContracts(cfg); assert.equal(built.graph.http!.relations.length, 1);
    const a = await createContractSnapshot(cfg, path.join(base, "java-snapshot")); assert.ok(!JSON.stringify(a.snapshot.config).includes(helper.directory));
    const read = readContractSnapshot(a.directory).snapshot; assert.equal(read.graph.http!.relations[0]!.grade, "static-linked"); assert.ok(read.graph.operations.every(o => o.grade === "declared"));
    assert.equal(read.tools.length, 1); assert.ok(read.files.filter(f => f.text !== null).every(f => f.path.endsWith(".java") || f.path === "openapi.json"));
    fs.writeFileSync(path.join(cfg.root, "openapi.json"), spec("integer").replace('"post"', '"get"')); await buildProjectIndex(cfg); await buildContracts(cfg);
    const b = await createContractSnapshot(cfg, path.join(base, "java-after")), diff = compareContractSnapshots(read, b.snapshot);
    assert.equal(diff.findings[0]!.potentialConsumers.length, 2); assert.ok(diff.findings[0]!.potentialConsumers.every(c => c.fieldRead === "not-proven" && c.serviceId === "client"));
}));
test("封存差异自带原始输入，可独立重算，篡改结果/多文件/输入漂移拒绝", () => fixture(async (cfg, base) => {
    const a = await createContractSnapshot(cfg, path.join(base, "before")); fs.writeFileSync(path.join(cfg.root, "openapi.json"), spec("integer")); await buildProjectIndex(cfg); await buildContracts(cfg); const b = await createContractSnapshot(cfg, path.join(base, "after"));
    const source = tree(cfg.root), native = tree(cfg.output), originalA = tree(a.directory), originalB = tree(b.directory);
    const saved = createContractDiff({ before: a.directory, after: b.directory, output: path.join(base, "diff") }); assert.equal(saved.report.findings[0]!.result, "potentially-breaking");
    const output = tree(saved.directory); assert.equal(inspectContractDiff(saved.directory, saved.manifestHash).report.reportHash, saved.report.reportHash); assert.deepEqual(tree(saved.directory), output);
    assert.equal(await projectMain(["contract-snapshot-inspect", "--snapshot", a.directory, "--expected-hash", a.manifestHash]), 0);
    assert.equal(await projectMain(["contract-diff-inspect", "--diff", saved.directory, "--expected-hash", saved.manifestHash]), 0); assert.deepEqual(tree(saved.directory), output);
    assert.deepEqual(tree(cfg.root), source); assert.deepEqual(tree(cfg.output), native); assert.deepEqual(tree(a.directory), originalA); assert.deepEqual(tree(b.directory), originalB);
    const reportFile = path.join(saved.directory, "report.json"), bytes = fs.readFileSync(reportFile); fs.appendFileSync(reportFile, " "); assert.throws(() => inspectContractDiff(saved.directory)); fs.writeFileSync(reportFile, bytes);
    fs.mkdirSync(path.join(saved.directory, "extra")); assert.throws(() => inspectContractDiff(saved.directory)); fs.rmdirSync(path.join(saved.directory, "extra"));
    assert.throws(() => createContractDiff({ before: a.directory, after: b.directory, output: path.join(a.directory, "child") }));
    for (const destination of [path.join(cfg.root, "diff"), path.join(cfg.output, "diff")]) assert.throws(() => createContractDiff({ before: a.directory, after: b.directory, output: destination }), /native-output-overlap/);
    assert.throws(() => createContractDiff({ before: a.directory, after: b.directory, output: path.join(base, "mutated") }, { beforePublish: () => fs.appendFileSync(path.join(b.directory, "snapshot.json"), " ") })); assert.equal(fs.existsSync(path.join(base, "mutated")), false);
    // 原外部快照之后损坏，不影响独立输出副本的可复核性。
    assert.equal(inspectContractDiff(saved.directory).report.reportHash, saved.report.reportHash);
}));
test("契约CLI参数先拒绝错动作/重复/跨动作/遗漏，不为无效输入读取项目", async () => {
    for (const args of [["contract-snapshot", "--config", "absent.json"], ["contract-diff", "--before", "a", "--after", "b", "--output", "c", "--config", "x"], ["contract-diff-inspect", "--diff", "a", "--diff", "a"], ["contract-snapshot-inspect", "--snapshot", "a", "--output", "x"], ["unknown"], ["contract-diff", "--help", "--output", "x"]]) { await assert.rejects(() => contractDiffMain(args)); await assert.rejects(() => projectMain(args)); }
    for (const [action, flag] of [["contract-snapshot-inspect", "--snapshot"], ["contract-diff-inspect", "--diff"]]) {
        for (const badHash of ["abc", "A".repeat(64), "g".repeat(64)]) await assert.rejects(() => contractDiffMain([action!, flag!, "absent-directory", "--expected-hash", badHash]), /contract-diff-expected-hash-invalid/);
    }
});
test("历史协议不支持时仅证明容器完整并输出不可比，不用当前解析器猜历史兼容性", () => fixture(async (cfg, base) => {
    const old = await createContractSnapshot(cfg, path.join(base, "historical")), current = await createContractSnapshot(cfg, path.join(base, "current"));
    const value = structuredClone(old.snapshot); value.protocolHash = "a".repeat(64);
    const { snapshotHash: prior, ...body } = value; void prior; value.snapshotHash = hash(JSON.stringify(body));
    const bytes = JSON.stringify(value, null, 2) + "\n";
    fs.writeFileSync(path.join(old.directory, "snapshot.json"), bytes);
    fs.writeFileSync(path.join(old.directory, "start.json"), JSON.stringify({ version: 1, kind: "contract-snapshot-start", projectId: value.projectId, snapshotHash: value.snapshotHash }));
    fs.writeFileSync(path.join(old.directory, "manifest.json"), JSON.stringify({ version: 1, kind: "contract-snapshot-manifest", projectId: value.projectId, snapshotHash: value.snapshotHash, sha256: hash(bytes), bytes: Buffer.byteLength(bytes) }));
    assert.throws(() => readContractSnapshot(old.directory), /protocol-incomparable/);
    const status = inspectContractSnapshot(old.directory); assert.equal(status.status, "protocol-incomparable"); assert.equal(status.snapshot, null);
    for (const destination of [path.join(cfg.root, "old-protocol-diff"), path.join(cfg.output, "old-protocol-diff")]) assert.throws(() => createContractDiff({ before: old.directory, after: current.directory, output: destination }), /native-output-overlap/);
    const before = tree(old.directory), diff = createContractDiff({ before: old.directory, after: current.directory, output: path.join(base, "incomparable") });
    assert.equal(diff.report.status, "incomparable"); assert.equal(diff.report.coverage.beforeOperations, null); assert.equal(diff.report.findings.length, 0); assert.deepEqual(tree(old.directory), before);
    assert.equal(inspectContractDiff(diff.directory).report.reportHash, diff.report.reportHash);
}));
test("目录junction与原生读取预算拒绝，发布目录被替换时不写替换目标", () => fixture(async (cfg, base) => {
    const snap = await createContractSnapshot(cfg, path.join(base, "safe")), alias = path.join(base, "alias");
    fs.symlinkSync(snap.directory, alias, process.platform === "win32" ? "junction" : "dir");
    try { assert.throws(() => readContractSnapshot(alias)); assert.throws(() => createContractDiff({ before: alias, after: snap.directory, output: path.join(base, "aliased-diff") })); }
    finally { fs.unlinkSync(alias); }
    await assert.rejects(() => createContractSnapshot({ ...cfg, web: { ...cfg.web!, maxReadBytes: 1024 } }, path.join(base, "budget"))); assert.equal(fs.existsSync(path.join(base, "budget")), false);
    const pointer = JSON.parse(fs.readFileSync(path.join(cfg.output, "contracts/last-attempt.json"), "utf8")); let reads = 0, bytes = 0;
    loadContractBundle(cfg.output, pointer.relative, pointer.sha256, size => { reads++; bytes += size; }); assert.equal(reads, 7); assert.ok(bytes > 0);
    assert.throws(() => loadContractBundle(cfg.output, pointer.relative, pointer.sha256, () => { throw new Error("synthetic parent budget rejected"); }), /parent budget/);
    const output = path.join(base, "replaced"), held = path.join(base, "held"), target = path.join(base, "target"); fs.mkdirSync(target);
    try {
        await assert.rejects(() => createContractSnapshot(cfg, output, { afterSnapshotWrite: () => { fs.renameSync(output, held); fs.symlinkSync(target, output, process.platform === "win32" ? "junction" : "dir"); } }));
        assert.deepEqual(fs.readdirSync(target), []); assert.equal(fs.existsSync(path.join(held, "snapshot.json")), true); assert.equal(fs.existsSync(path.join(held, "manifest.json")), false);
    } finally { if (fs.existsSync(output) && fs.lstatSync(output).isSymbolicLink()) fs.unlinkSync(output); }
}));
test("固定离线worker实际超时和取消终止，不留下成功报告或重放；正常inspect保持只读", () => fixture(async (cfg, base) => {
    const config = path.join(base, "project.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    await assert.rejects(() => executeContractDiff({ action: "snapshot-create", config, profile: null, output: path.join(base, "snapshot-timeout") }, { timeoutMs: 1 }));
    assert.equal(fs.existsSync(path.join(base, "snapshot-timeout/manifest.json")), false);
    const a = await createContractSnapshot(cfg, path.join(base, "before")), b = await createContractSnapshot(cfg, path.join(base, "after"));
    const input = { action: "create" as const, before: a.directory, after: b.directory, output: path.join(base, "timeout") };
    await assert.rejects(() => executeContractDiff(input, { timeoutMs: 1 })); assert.equal(fs.existsSync(path.join(input.output, "manifest.json")), false);
    const controller = new AbortController(), cancelled = executeContractDiff({ ...input, output: path.join(base, "cancelled") }, { signal: controller.signal }); const timer = setTimeout(() => controller.abort(), 15);
    try { await assert.rejects(() => cancelled); } finally { clearTimeout(timer); } assert.equal(fs.existsSync(path.join(base, "cancelled/manifest.json")), false);
    const source = tree(a.directory), out = await executeContractDiff({ ...input, output: path.join(base, "success") }) as { directory: string; manifestHash: string; report: { reportHash: string } };
    const bytes = tree(out.directory), observed = await executeContractDiff({ action: "inspect", directory: out.directory, expectedHash: out.manifestHash }) as typeof out;
    assert.equal(observed.report.reportHash, out.report.reportHash); assert.deepEqual(tree(out.directory), bytes); assert.deepEqual(tree(a.directory), source);
}));
