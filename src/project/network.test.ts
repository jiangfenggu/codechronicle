import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import * as net from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { bypassProxy, parseHttpNetwork, withHttpClient } from "../ai/http";
import { createModel, parseAiConfig } from "../ai/client";
import { embedTexts } from "./embeddings";

const address = (server: http.Server) => `127.0.0.1:${(server.address() as net.AddressInfo).port}`;
async function fixture(action: (f: { proxy: string; origin: string; state: { connects: number; requests: number; auth?: string; leaked: boolean; deny: boolean; stall: boolean } }) => Promise<void>) {
  const state = { connects: 0, requests: 0, auth: undefined as string | undefined, leaked: false, deny: false, stall: false };
  const sockets = new Set<net.Socket>();
  const origin = http.createServer((req, res) => {
    state.requests++; state.leaked ||= !!req.headers["proxy-authorization"];
    req.resume(); req.on("end", () => res.end(JSON.stringify(req.url!.endsWith("embeddings")
      ? { data: [{ index: 0, embedding: [1, 0] }] }
      : { choices: [{ finish_reason: "stop", message: { content: "ok" } }] })));
  });
  const proxy = http.createServer();
  for (const server of [origin, proxy]) server.on("connection", (socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
  proxy.on("connect", (req, socket, head) => {
    state.connects++; state.auth = req.headers["proxy-authorization"];
    if (state.deny) { socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n"); return; }
    if (state.stall) return;
    const upstream = net.connect((origin.address() as net.AddressInfo).port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head);
      socket.pipe(upstream); upstream.pipe(socket);
    });
    sockets.add(upstream); upstream.on("close", () => sockets.delete(upstream));
    upstream.on("error", () => socket.destroy()); socket.on("error", () => upstream.destroy()); socket.on("close", () => upstream.destroy());
  });
  try {
    for (const server of [origin, proxy]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    await action({ proxy: `http://${address(proxy)}`, origin: `http://${address(origin)}/v1`, state });
  } finally {
    for (const socket of sockets) socket.destroy();
    for (const server of [origin, proxy]) await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function environment(values: Record<string, string>, action: () => Promise<void>) {
  const old = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try { Object.assign(process.env, values); await action(); }
  finally { for (const key of Object.keys(values)) if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
}

test("HTTP传输通过CONNECT代理并隔离代理认证，不修改全局环境", async () => {
  await fixture(async ({ proxy, state }) => {
    await environment({ CC_TEST_PROXY: proxy.replace("http://", "http://test-user:synthetic-password@") }, async () => {
      const result = await withHttpClient({ proxyEnv: "CC_TEST_PROXY" }, async (send) => {
        const response = await send("http://model.test.invalid/v1/chat/completions", { method: "POST", body: "synthetic", redirect: "error", signal: AbortSignal.timeout(2000) });
        return response.json() as Promise<{ choices: unknown[] }>;
      });
      assert.equal(result.choices.length, 1); assert.equal(state.connects, 1); assert.equal(state.requests, 1);
      assert.equal(state.auth, "Basic " + Buffer.from("test-user:synthetic-password").toString("base64")); assert.equal(state.leaked, false);
    });
  });
});

test("模型与embedding共用代理配置，回环服务不经过代理", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "network-embedding-"));
  try {
    await fixture(async ({ proxy, origin, state }) => {
      await environment({ CC_TEST_PROXY: proxy }, async () => {
        const ai = { type: "chat-completions" as const, baseUrl: origin, model: "test-model", proxyEnv: "CC_TEST_PROXY", timeoutMs: 2000 };
        assert.equal(await createModel(ai)("synthetic"), "ok");
        const vectors = await embedTexts({ ...ai, type: "openai-compatible" }, temp, ["synthetic"]);
        assert.deepEqual(vectors.vectors, [[1, 0]]); assert.equal(state.requests, 2); assert.equal(state.connects, 0);
      });
    });
  } finally { assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("network-embedding-")); fs.rmSync(temp, { recursive: true, force: true }); }
});

test("代理拒绝时模型与embedding均失败，错误不包含代理认证且不切换直连", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "network-embedding-"));
  try {
    await fixture(async ({ proxy, state }) => {
      state.deny = true;
      await environment({ CC_TEST_PROXY: proxy.replace("http://", "http://user:private-proxy-marker@") }, async () => {
        const ai = { type: "chat-completions" as const, baseUrl: "https://model.test.invalid/v1", model: "test-model", proxyEnv: "CC_TEST_PROXY", timeoutMs: 1000 };
        const safe = (e: Error) => /连接失败|超时/.test(e.message) && !e.message.includes("private-proxy-marker") && !e.message.includes(proxy);
        await assert.rejects(createModel(ai)("synthetic"), safe);
        await assert.rejects(() => embedTexts({ ...ai, type: "openai-compatible" }, temp, ["synthetic"]), safe);
        assert.ok(state.connects >= 2); assert.equal(state.requests, 0);
      });
    });
  } finally { assert.equal(path.dirname(temp), os.tmpdir()); assert.ok(path.basename(temp).startsWith("network-embedding-")); fs.rmSync(temp, { recursive: true, force: true }); }
});

test("停滞代理遵守调用取消，配置错误不回显环境值", async () => {
  await fixture(async ({ proxy, state }) => {
    state.stall = true;
    await environment({ CC_TEST_PROXY: proxy }, async () => {
      await assert.rejects(() => withHttpClient({ proxyEnv: "CC_TEST_PROXY" }, (send) => send("http://model.test.invalid/v1", { signal: AbortSignal.timeout(100) })), /aborted|timeout/i);
    });
    await environment({ CC_TEST_PROXY: "socks5://user:private-proxy-marker@localhost:1" }, async () => {
      await assert.rejects(() => withHttpClient({ proxyEnv: "CC_TEST_PROXY" }, async () => true), (e: Error) => e.message.includes("HTTP") && !e.message.includes("private-proxy-marker"));
    });
    await environment({ CC_TEST_PROXY: "" }, async () => {
      await assert.rejects(() => withHttpClient({ proxyEnv: "CC_TEST_PROXY" }, async () => true), /未设置/);
    });
  });
});

test("代理绕过按主机边界、端口与IPv6匹配，不支持格式明确拒绝", () => {
  assert.ok(bypassProxy(new URL("https://api.example.invalid"), ".example.invalid"));
  assert.ok(!bypassProxy(new URL("https://example.invalid.evil.test"), ".example.invalid"));
  assert.ok(!bypassProxy(new URL("https://api.example.invalid"), "example.invalid:8443"));
  assert.ok(bypassProxy(new URL("http://[::1]:8080"), "[::1]:8080"));
  assert.throws(() => bypassProxy(new URL("https://api.example.invalid"), "10.0.0.0/8"), /绕过/);
  const base = { type: "chat-completions", baseUrl: "https://example.invalid/v1", model: "test" };
  for (const extra of [{ proxyUrl: "private" }, { proxyEnv: "not a variable" }, { noProxyEnv: "NO_PROXY" }]) assert.throws(() => parseAiConfig({ ...base, ...extra }));
  assert.deepEqual(parseHttpNetwork({ proxyEnv: "HTTPS_PROXY", noProxyEnv: "NO_PROXY" }), { proxyEnv: "HTTPS_PROXY", noProxyEnv: "NO_PROXY" });
});
