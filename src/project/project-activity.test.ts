/** 服务调度验收使用临时目录和本地可控执行器，无模型或业务源码执行。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ProjectActivity } from "./project-activity";
import { JobCoordinator } from "./job-coordinator";
import { WebGovernance } from "./web-governance";
import { parseProjectConfig } from "./config";
import type { ProjectConfig } from "./types";
const turn = () => new Promise<void>(resolve => setImmediate(resolve));
function deferred() { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; }
async function until(done: () => boolean) {
    for (let attempt = 0; attempt < 200; attempt++) { if (done()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
    throw new Error("project activity test timed out");
}
async function fixture(run: (cfg: ProjectConfig) => Promise<void>) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "project-activity-test-"));
    try {
        const source = path.join(root, "source"); fs.mkdirSync(source);
        await run(parseProjectConfig({ root: source, output: path.join(root, "native"), server: { host: "127.0.0.1", port: 0, tokenEnv: "PROJECT_ACTIVITY_TEST_TOKEN", maxQueue: 3 }, web: { enabled: true, allowTasks: true, allowReview: true } }));
    } finally { assert.equal(path.dirname(root), os.tmpdir()); assert.ok(path.basename(root).startsWith("project-activity-test-")); fs.rmSync(root, { recursive: true, force: true }); }
}

test("共同活动表只在真正空闲时异步通知，抢占/退订/空delete不会忙等", async () => {
    const activity = new ProjectActivity(), held = deferred(); let notified = 0;
    activity.set("governance", held.promise);
    const unsubscribe = activity.onIdle(() => { notified++; }); await turn(); assert.equal(notified, 0);
    activity.delete("missing"); await turn(); assert.equal(notified, 0);
    activity.delete("governance"); activity.set("other", held.promise); await turn(); assert.equal(notified, 0);
    activity.delete("other"); await turn(); assert.equal(notified, 1); await turn(); assert.equal(notified, 1);
    activity.set("last", held.promise); activity.delete("last"); unsubscribe(); await turn(); assert.equal(notified, 1);
    held.resolve();
});

test("普通任务在治理占槽时仅排队，释放后串行开始且没有重放", () => fixture(async cfg => {
    const activity = new ProjectActivity(), held = deferred(), calls: string[] = [];
    activity.set("candidate:synthetic", held.promise);
    const coordinator = new JobCoordinator(cfg, async input => { calls.push(input.action); return null; }, {}, activity);
    try {
        const a = coordinator.submitLegacy({ action: "index" }), b = coordinator.submitLegacy({ action: "explain" });
        coordinator.kick(); await turn(); assert.deepEqual(calls, []); assert.equal(coordinator.read(a.id)!.status, "queued");
        activity.delete("candidate:synthetic"); held.resolve();
        await until(() => coordinator.read(b.id)!.status === "complete");
        assert.deepEqual(calls, ["index", "explain"]); assert.equal(coordinator.read(a.id)!.status, "complete");
        coordinator.kick(); await turn(); assert.equal(calls.length, 2); assert.equal(activity.size, 0);
    } finally { coordinator.stop(); await coordinator.drain(); }
}));

test("任务执行期间原生人审在受理前被共同槽拒绝，不创建治理日志", () => fixture(async cfg => {
    const activity = new ProjectActivity(), held = deferred(), coordinator = new JobCoordinator(cfg, async () => { await held.promise; return null; }, {}, activity);
    const governance = new WebGovernance(cfg, {}, activity);
    try {
        const job = coordinator.submitLegacy({ action: "index" }); coordinator.kick();
        await until(() => coordinator.read(job.id)!.status === "running");
        await assert.rejects(() => governance.review({ requestId: randomUUID(), kind: "knowledge", id: "a".repeat(24), revision: 1, recordHash: "b".repeat(64), decision: "accept", note: "合成调度反例" }), /command-capacity-active/);
        assert.equal(fs.existsSync(path.join(cfg.output, "service-commands")), false);
    } finally { governance.stop(); coordinator.stop(); held.resolve(); await Promise.all([governance.drain(), coordinator.drain()]); }
}));

test("等待共同槽时可取消排队任务，释放槽后仍零执行", () => fixture(async cfg => {
    const activity = new ProjectActivity(), held = deferred(); let calls = 0;
    activity.set("governance", held.promise);
    const coordinator = new JobCoordinator(cfg, async () => { calls++; return null; }, {}, activity);
    try {
        const job = coordinator.submitLegacy({ action: "index" }); coordinator.kick();
        assert.equal(coordinator.cancel(job.id).status, "interrupted");
        activity.delete("governance"); held.resolve(); await turn();
        assert.equal(calls, 0); assert.equal(coordinator.read(job.id)!.status, "interrupted");
    } finally { coordinator.stop(); await coordinator.drain(); }
}));

test("停服退订空闲通知，治理结束不能启动旧队列", () => fixture(async cfg => {
    const activity = new ProjectActivity(), held = deferred(); let calls = 0;
    activity.set("governance", held.promise);
    const coordinator = new JobCoordinator(cfg, async () => { calls++; return null; }, {}, activity);
    const job = coordinator.submitLegacy({ action: "index" }); coordinator.kick(); coordinator.stop();
    activity.delete("governance"); held.resolve(); await turn(); await coordinator.drain();
    assert.equal(calls, 0); assert.equal(coordinator.read(job.id)!.status, "interrupted"); assert.equal(activity.size, 0);
}));

test("执行器失败释放共同槽，后续任务仍独立执行", () => fixture(async cfg => {
    const activity = new ProjectActivity(); let calls = 0;
    const coordinator = new JobCoordinator(cfg, async () => { if (++calls === 1) throw new Error("synthetic failure"); return null; }, {}, activity);
    try {
        const first = coordinator.submitLegacy({ action: "index" }), next = coordinator.submitLegacy({ action: "explain" }); coordinator.kick();
        await until(() => coordinator.read(next.id)!.status === "complete");
        assert.equal(coordinator.read(first.id)!.status, "failed"); assert.equal(calls, 2); assert.equal(activity.size, 0);
    } finally { coordinator.stop(); await coordinator.drain(); }
}));
