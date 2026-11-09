import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { run } from "../exec";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { syncProject, syncStatus } from "./sync";
import { exportWindowsSchedule } from "./schedule";

async function git(root: string, ...args: string[]) {
  const result = await run("git", ["-C", root, ...args], { timeoutMs: 10000 });
  assert.equal(result.code, 0, result.stderr); return result.stdout.trim();
}
async function fixture(action: (f: {
  base: string; cfg: ReturnType<typeof parseProjectConfig>; seeds: string[]; clones: string[];
  advance: (i?: number) => Promise<string>;
}) => Promise<void>, count = 1) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "daily-sync-")); const roots = path.join(base, "repos"); fs.mkdirSync(roots);
  const seeds: string[] = []; const clones: string[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const remote = path.join(base, `remote-${i}.git`); const seed = path.join(base, `seed-${i}`); fs.mkdirSync(remote); fs.mkdirSync(seed);
      await git(remote, "init", "--bare", "--initial-branch=main", "--quiet"); await git(seed, "init", "--initial-branch=main", "--quiet");
      await git(seed, "config", "user.name", "Sync Test"); await git(seed, "config", "user.email", "sync@example.invalid");
      await git(seed, "config", "core.autocrlf", "false");
      fs.writeFileSync(path.join(seed, "main.js"), "export const value = 1;\n");
      fs.writeFileSync(path.join(seed, ".gitignore"), "cache/\n");
      await git(seed, "add", "."); await git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "initial");
      await git(seed, "remote", "add", "origin", remote); await git(seed, "push", "--quiet", "-u", "origin", "main");
      const clone = path.join(roots, String.fromCharCode(97 + i));
      await git(roots, "-c", "core.autocrlf=false", "clone", "--quiet", remote, clone);
      await git(clone, "config", "user.name", "Sync Test"); await git(clone, "config", "user.email", "sync@example.invalid");
      await git(clone, "config", "core.autocrlf", "false"); seeds.push(seed); clones.push(clone);
    }
    const cfg = parseProjectConfig({ root: roots, output: path.join(base, "out"), historyBatch: 100,
      sync: { enabled: true, repositories: clones.map((_, i) => String.fromCharCode(97 + i)), timeoutMs: 5000 } });
    let version = 1;
    const advance = async (i = 0) => {
      fs.writeFileSync(path.join(seeds[i]!, "main.js"), `export const value = ${++version};\n`);
      await git(seeds[i]!, "add", "."); await git(seeds[i]!, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "update");
      await git(seeds[i]!, "push", "--quiet"); return git(seeds[i]!, "rev-parse", "HEAD");
    };
    await action({ base, cfg, seeds, clones, advance });
  } finally {
    assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("daily-sync-")); fs.rmSync(base, { recursive: true, force: true });
  }
}

test("同步快进更新后发布知识库，重复运行无改动；禁用仓库hook且无需模型", async () => {
  await fixture(async ({ base, cfg, clones, advance }) => {
    const target = await advance(); const marker = path.join(base, "hook-executed");
    fs.writeFileSync(path.join(clones[0]!, ".git", "hooks", "post-merge"), `#!/bin/sh\necho unexpected > "${marker.replace(/\\/g, "/")}"\n`, { mode: 0o755 });
    const first = await syncProject(cfg);
    assert.equal(first.report.status, "complete", JSON.stringify(first.report)); assert.equal(first.report.repositories[0]!.status, "updated");
    assert.equal(await git(clones[0]!, "rev-parse", "HEAD"), target); assert.ok(!fs.existsSync(marker));
    const index = JSON.parse(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"));
    assert.equal(index.repositories[0].head, target); assert.equal(first.report.vectors.status, "disabled");
    const next = await syncProject(cfg); assert.equal(next.report.repositories[0]!.status, "unchanged");
    assert.equal(syncStatus(cfg).lastSuccessful!.id, next.report.id);
  });
});

test("暂存、未暂存及未跟踪修改均跳过，内容与暂存边界不变，旧知识索引保留", async () => {
  await fixture(async ({ cfg, clones, advance }) => {
    await buildProjectIndex(cfg); const old = fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"); await advance(); const clone = clones[0]!;
    const head = await git(clone, "rev-parse", "HEAD");
    for (const kind of ["unstaged", "staged", "untracked"]) {
      const file = path.join(clone, kind === "untracked" ? "new.js" : "main.js"); fs.writeFileSync(file, "export const local = true;\n");
      if (kind === "staged") await git(clone, "add", "main.js");
      const state = await git(clone, "status", "--porcelain=v1");
      const result = await syncProject(cfg);
      assert.equal(result.report.status, "partial"); assert.equal(result.report.repositories[0]!.reason, "dirty-worktree");
      assert.equal(await git(clone, "status", "--porcelain=v1"), state); assert.equal(await git(clone, "rev-parse", "HEAD"), head);
      assert.equal(fs.readFileSync(file, "utf8"), "export const local = true;\n"); assert.equal(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"), old);
      if (kind === "untracked") fs.unlinkSync(file); else await git(clone, "restore", "--staged", "--worktree", "main.js");
    }
  });
});

test("本地超前或分叉不自动合并，不撤销本地提交", async () => {
  await fixture(async ({ cfg, clones, advance }) => {
    const clone = clones[0]!; fs.writeFileSync(path.join(clone, "local.js"), "export const local = 1;");
    await git(clone, "add", "."); await git(clone, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "local work");
    const local = await git(clone, "rev-parse", "HEAD");
    assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "local-ahead");
    await advance(); assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "diverged-history");
    assert.equal(await git(clone, "rev-parse", "HEAD"), local); assert.equal(await git(clone, "status", "--porcelain=v1"), "");
    assert.equal(await git(clone, "stash", "list"), "");
  });
});

test("无upstream、游离HEAD、进行中操作和仓库协作锁都有明确阻塞原因", async () => {
  await fixture(async ({ cfg, clones }) => {
    const clone = clones[0]!;
    await git(clone, "branch", "--unset-upstream"); assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "missing-upstream");
    await git(clone, "branch", "--set-upstream-to=origin/main", "main");
    await git(clone, "checkout", "--quiet", "--detach"); assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "detached-head");
    await git(clone, "checkout", "--quiet", "main");
    const merge = path.join(clone, ".git", "MERGE_HEAD"); fs.writeFileSync(merge, await git(clone, "rev-parse", "HEAD"));
    assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "git-operation-in-progress"); fs.unlinkSync(merge);
    const lock = path.join(clone, ".git", "codechronicle-sync.lock"); fs.writeFileSync(lock, "owned-by-another-process");
    assert.equal((await syncProject(cfg)).report.repositories[0]!.reason, "repository-busy"); assert.equal(fs.readFileSync(lock, "utf8"), "owned-by-another-process"); fs.unlinkSync(lock);
    fs.writeFileSync(path.join(cfg.output, ".project.lock"), "other-task");
    await assert.rejects(() => syncProject(cfg), /其他任务/); fs.unlinkSync(path.join(cfg.output, ".project.lock"));
  });
});

test("拉取失败不污染旧索引或最近成功记录，报告不包含Git地址与认证", async () => {
  await fixture(async ({ cfg, clones }) => {
    const first = await syncProject(cfg); const old = fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"); cfg.sync!.timeoutMs = 1000;
    await git(clones[0]!, "remote", "set-url", "origin", "https://user:private-git-marker@127.0.0.1:1/unreachable");
    const failed = await syncProject(cfg);
    assert.equal(failed.report.status, "partial"); assert.equal(failed.report.repositories[0]!.reason, "fetch-failed");
    assert.equal(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"), old);
    assert.equal(syncStatus(cfg).lastSuccessful!.id, first.report.id);
    assert.ok(!JSON.stringify(failed).includes("private-git-marker")); assert.ok(!JSON.stringify(failed).includes("unreachable"));
  });
});

test("多仓库部分成功保持可见，不发布混合索引，下一次可继续", async () => {
  await fixture(async ({ cfg, clones, advance }) => {
    await buildProjectIndex(cfg); const old = fs.readFileSync(path.join(cfg.output, "index.json"), "utf8");
    const a = await advance(0); const b = await advance(1); fs.writeFileSync(path.join(clones[1]!, "local.txt"), "local work");
    const first = await syncProject(cfg);
    assert.deepEqual(first.report.repositories.map((r) => r.status), ["updated", "blocked"]); assert.equal(first.report.index.status, "skipped");
    assert.equal(await git(clones[0]!, "rev-parse", "HEAD"), a); assert.equal(fs.readFileSync(path.join(cfg.output, "index.json"), "utf8"), old);
    fs.unlinkSync(path.join(clones[1]!, "local.txt")); const second = await syncProject(cfg);
    assert.equal(second.report.status, "complete"); assert.deepEqual(second.report.repositories.map((r) => r.status), ["unchanged", "updated"]);
    assert.equal(await git(clones[1]!, "rev-parse", "HEAD"), b);
  }, 2);
});

test("忽略文件与远端新跟踪文件冲突时禁止覆盖", async () => {
  await fixture(async ({ cfg, seeds, clones }) => {
    const seed = seeds[0]!; const clone = clones[0]!;
    fs.mkdirSync(path.join(seed, "cache")); fs.writeFileSync(path.join(seed, "cache", "data.txt"), "remote");
    await git(seed, "add", "-f", "cache/data.txt"); await git(seed, "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "track previously ignored path"); await git(seed, "push", "--quiet");
    fs.mkdirSync(path.join(clone, "cache")); fs.writeFileSync(path.join(clone, "cache", "data.txt"), "local-private-value");
    const head = await git(clone, "rev-parse", "HEAD"); const result = await syncProject(cfg);
    assert.equal(result.report.repositories[0]!.reason, "fast-forward-failed"); assert.equal(await git(clone, "rev-parse", "HEAD"), head);
    assert.equal(fs.readFileSync(path.join(clone, "cache", "data.txt"), "utf8"), "local-private-value");
  });
});

test("显式向量同步复用缓存，失败不推进成功引用", async () => {
  await fixture(async ({ cfg, advance }) => {
    let calls = 0; let fail = false;
    const server = http.createServer((req, res) => {
      let body = ""; req.on("data", (part) => { body += part; }); req.on("end", () => {
        calls++; if (fail) { res.statusCode = 503; res.end("private-provider-marker"); return; }
        res.end(JSON.stringify({ data: (JSON.parse(body).input as string[]).map((_, index) => ({ index, embedding: [1, 0] })) }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      cfg.sync!.refreshVectors = true; cfg.rag = { maxChunks: 20, embedding: { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "sync-test", timeoutMs: 1000 } };
      const first = await syncProject(cfg); assert.equal(first.report.status, "complete"); assert.equal(first.report.vectors.status, "complete"); assert.equal(calls, 1);
      const cached = await syncProject(cfg); assert.equal(cached.report.status, "complete"); assert.equal(calls, 1);
      await advance(); fail = true;
      const failed = await syncProject(cfg); assert.equal(failed.report.status, "failed"); assert.equal(failed.report.failure, "vector-sync-failed");
      assert.equal(syncStatus(cfg).lastSuccessful!.id, cached.report.id); assert.ok(!JSON.stringify(failed).includes("private-provider-marker"));
    } finally { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  });
});

test("同步必须显式开启，白名单与代理配置失败不会变成成功", async () => {
  await fixture(async ({ cfg }) => {
    cfg.sync!.enabled = false; await assert.rejects(() => syncProject(cfg), /显式/);
    cfg.sync!.enabled = true; cfg.sync!.repositories = ["missing"];
    assert.equal((await syncProject(cfg)).report.status, "failed");
    cfg.sync!.proxyEnv = "CC_ABSENT_SYNC_PROXY";
    const previous = process.env.CC_ABSENT_SYNC_PROXY; delete process.env.CC_ABSENT_SYNC_PROXY;
    try { await assert.rejects(() => syncProject(cfg), /代理环境变量/); }
    finally { if (previous !== undefined) process.env.CC_ABSENT_SYNC_PROXY = previous; }
    assert.throws(() => parseProjectConfig({ ...cfg, sync: { enabled: true, repositories: ["a", "a"] } }), /白名单/);
  });
});

test("中断运行不会被最近成功掩盖；状态损坏明确报错", async () => {
  await fixture(async ({ cfg }) => {
    const first = await syncProject(cfg); const id = "11111111-1111-4111-8111-111111111111";
    const directory = path.join(cfg.output, "sync", id); fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, "report.json"), JSON.stringify({ ...first.report, id, status: "running", finishedAt: "" }));
    fs.writeFileSync(path.join(cfg.output, "latest-sync.json"), JSON.stringify({ id, status: "running", finishedAt: "" }));
    const status = syncStatus(cfg); assert.equal(status.latest!.status, "running"); assert.equal(status.lastSuccessful!.id, first.report.id); assert.equal(status.lockPresent, false);
    fs.writeFileSync(path.join(cfg.output, "latest-sync.json"), "broken"); assert.throws(() => syncStatus(cfg), /状态损坏/);
  });
});

test("CLI同步和状态无需模型；Windows部署脚本只导出并能通过PowerShell语法检查", async () => {
  await fixture(async ({ base, cfg }) => {
    const config = path.join(base, "config with spaces.json"); fs.writeFileSync(config, JSON.stringify(cfg));
    const cli = path.join(__dirname, "cli.js");
    const synced = await run(process.execPath, [cli, "sync", "--config", config], { timeoutMs: 30000 });
    assert.equal(synced.code, 0, synced.stderr + synced.stdout); assert.equal(JSON.parse(synced.stdout).report.status, "complete");
    const status = await run(process.execPath, [cli, "sync-status", "--config", config], { timeoutMs: 10000 });
    assert.equal(status.code, 0); assert.equal(JSON.parse(status.stdout).latest.status, "complete");
    await assert.rejects(() => exportWindowsSchedule(cfg, config, "25:00"), /HH:mm/);
    await assert.rejects(() => exportWindowsSchedule(cfg, config, "09:00", "unsafe;task"), /task-name/);
    if (process.platform === "win32") {
      const result = await exportWindowsSchedule(cfg, config, "09:30", "TestTask");
      const script = fs.readFileSync(result.file, "utf8"); assert.ok(script.includes("-LogonType Interactive")); assert.ok(script.includes("IgnoreNew"));
      const parsed = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `$parseTokens=$null; $parseErrors=$null; [System.Management.Automation.Language.Parser]::ParseFile('${result.file.replace(/'/g, "''")}', [ref]$parseTokens, [ref]$parseErrors) | Out-Null; if ($parseErrors.Count) { exit 1 }`], { timeoutMs: 15000 });
      assert.equal(parsed.code, 0, parsed.stderr);
      assert.ok(!fs.existsSync(path.join(cfg.output, "deployment", "credentials.json")));
    }
  });
});
