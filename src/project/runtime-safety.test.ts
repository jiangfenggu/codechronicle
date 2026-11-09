import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { ExecError, run } from "../exec";
import { acquireLock } from "./lock";
import { validationEnvironment } from "./validation-env";
import { parseProjectConfig } from "./config";
import { parseEmbeddingConfig } from "./embedding-config";
import { withCancellation } from "../cancellation";

async function fixture(action: (base: string) => Promise<void>) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "cc-runtime-"));
  try { await action(base); }
  finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("cc-runtime-")); fs.rmSync(base, { recursive: true, force: true }); }
}

test("验证子进程使用替换环境，剥离任意配置凭证，保留显式非敏感构建变量", async () => fixture(async (base) => {
  const cfg = parseProjectConfig({ root: base, output: base + "-unused", ai: { type: "responses", baseUrl: "https://example.invalid/v1", model: "test", apiKeyEnv: "BUILD_CONNECTION" }, server: { tokenEnv: "SERVICE_ACCESS" } });
  const parent = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, BUILD_CONNECTION: "private", SERVICE_ACCESS: "private",
    OPENAI_API_KEY: "private", NODE_OPTIONS: "--inspect", HTTPS_PROXY: "private", CC_BUILD_MODE: "offline", RANDOM_PRIVATE_DATA: "private" };
  const env = validationEnvironment(cfg, ["CC_BUILD_MODE"], parent);
  const result = await run(process.execPath, ["-e", "process.stdout.write(JSON.stringify(process.env))"], { envMode: "replace", env });
  assert.equal(result.code, 0); const child = JSON.parse(result.stdout);
  for (const k of ["BUILD_CONNECTION", "SERVICE_ACCESS", "OPENAI_API_KEY", "NODE_OPTIONS", "HTTPS_PROXY", "RANDOM_PRIVATE_DATA"]) assert.equal(child[k], undefined);
  assert.equal(child.CC_BUILD_MODE, "offline");
  for (const name of ["BUILD_CONNECTION", "SERVICE_ACCESS", "HTTPS_PROXY", "NODE_OPTIONS", "JAVA_TOOL_OPTIONS"]) assert.throws(() => validationEnvironment(cfg, [name]), /环境变量/);
}));

test("本机崩溃持有者可恢复；活动、旧格式、外部主机、损坏和恢复门均不强删", async () => fixture(async (base) => {
  const file = path.join(base, "owner.lock");
  const child = spawn(process.execPath, ["-e", `require(${JSON.stringify(path.join(__dirname, "lock.js"))}).acquireLock(process.argv[1]);`, file], { windowsHide: true });
  const code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); });
  assert.equal(code, 0);
  const crashed = JSON.parse(fs.readFileSync(file, "utf8"));
  const release = acquireLock(file);
  assert.throws(() => acquireLock(file)); release(); assert.equal(fs.existsSync(file), false);
  for (const value of ["legacy", "{", JSON.stringify({ ...crashed, host: "foreign" }), JSON.stringify({ ...crashed, pid: process.pid })]) {
    fs.writeFileSync(file, value); assert.throws(() => acquireLock(file)); assert.equal(fs.readFileSync(file, "utf8"), value); fs.unlinkSync(file);
  }
  fs.writeFileSync(file + ".recovery", "inspect"); assert.throws(() => acquireLock(file)); assert.equal(fs.readFileSync(file + ".recovery", "utf8"), "inspect");
}));

test("取消命令终止等待；已取消任务不会启动后续进程", async () => {
  const controller = new AbortController();
  const work = withCancellation(controller.signal, () => run(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeoutMs: 10000 }));
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(work, /取消/);
  await assert.rejects(() => withCancellation(controller.signal, () => run(process.execPath, ["-e", "process.exit(0)"])), /取消/);
});

test("两个进程并发恢复同一个崩溃锁只有一个持有者，释放后才可重获", async () => fixture(async (base) => {
  const file = path.join(base, "concurrent.lock");
  const modulePath = JSON.stringify(path.join(__dirname, "lock.js"));
  const execute = (code: string) => new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code, file], { windowsHide: true, stdio: "ignore" });
    child.once("error", reject); child.once("exit", resolve);
  });
  assert.equal(await execute(`require(${modulePath}).acquireLock(process.argv[1]);`), 0);
  const code = `try { const release = require(${modulePath}).acquireLock(process.argv[1]); setTimeout(() => { release(); }, 1500); } catch { process.exitCode = 3; }`;
  const results = await Promise.all([execute(code), execute(code)]);
  assert.deepEqual(results.sort(), [0, 3]);
  assert.equal(fs.existsSync(file), false); acquireLock(file)();
}));

test("embedding协议与字段严格解析，不再接受后静默覆盖", () => {
  const base = { baseUrl: "http://localhost:1234/v1/", model: "test", timeoutMs: 1000 };
  assert.equal(parseEmbeddingConfig(base).baseUrl, "http://localhost:1234/v1");
  for (const extra of [{ type: "ollama" }, { maxTokens: 20 }, { maxRetries: 2 }, { key: "fake" }]) assert.throws(() => parseEmbeddingConfig({ ...base, ...extra }), /embedding/);
});

test("固定工具协议按原始字节限制stderr并拒绝非法UTF-8，跨数据块字符保持完整", async () => {
  await assert.rejects(() => run(process.execPath, ["-e", "process.stderr.write('x'.repeat(2048));setInterval(()=>{},1000)"],
    { maxBuffer: 64000, maxStderrBytes: 1024, timeoutMs: 5000 }), (error: unknown) => error instanceof ExecError && error.reason === "output-limit");
  await assert.rejects(() => run(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xff]))"],
    { strictUtf8: true }), (error: unknown) => error instanceof ExecError && error.reason === "invalid-encoding");
  await assert.rejects(() => run(process.execPath, ["-e", "process.stdout.write(Buffer.from([0xe4,0xb8]))"],
    { strictUtf8: true }), (error: unknown) => error instanceof ExecError && error.reason === "invalid-encoding");
  const actual = await run(process.execPath, ["-e", "const b=Buffer.from('中文🙂');process.stdout.write(b.subarray(0,2));setTimeout(()=>process.stdout.write(b.subarray(2)),20)"],
    { strictUtf8: true, maxBuffer: 10 });
  assert.equal(actual.stdout, "中文🙂"); assert.equal(actual.code, 0);
});
