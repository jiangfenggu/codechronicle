import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { run } from "../exec";
import { loadConfigFromFile } from "../config";
import { createModel, parseAiConfig, runLegacyModel, type HttpAi } from "../ai/client";

async function serverTest(handler: http.RequestListener, action: (url: string) => Promise<void>): Promise<void> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try { await action(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`); }
  finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((e) => e ? reject(e) : resolve()));
  }
}

function config(baseUrl: string): HttpAi {
  return { type: "chat-completions", baseUrl, model: "test-model", timeoutMs: 2000 };
}

test("HTTP 配置拒绝明文密钥、URL 认证、远程明文传输和无效配置", () => {
  const base = config("https://example.invalid/v1");
  for (const invalid of [
    { ...base, apiKey: "fake" }, { ...base, headers: {} },
    { ...base, baseUrl: "https://user:pass@example.invalid/v1" },
    { ...base, baseUrl: "https://example.invalid/v1?key=fake" },
    { ...base, baseUrl: "http://example.invalid/v1" },
    { ...base, baseUrl: "file:///tmp/adapter" }, { ...base, timeoutMs: 0 },
    { ...base, maxTokens: -1 }, { ...base, apiKeyEnv: "not an environment variable" },
    { ...base, type: "unknown" },
  ]) assert.throws(() => parseAiConfig(invalid));
  assert.equal(parseAiConfig(config("http://localhost:1234/v1")).type, "chat-completions");
  assert.equal(parseAiConfig({ command: "node", args: [] }).type, "command");
});

test("HTTP 模型从环境变量认证并发送纯文本请求；旧流程无需 Pi", async () => {
  const envName = "CODECHRONICLE_TEST_TOKEN";
  const previous = process.env[envName];
  process.env[envName] = "synthetic-test-value";
  const requests: { url: string; authenticated: boolean; body: Record<string, unknown> }[] = [];
  try {
    await serverTest((request, response) => {
      let body = "";
      request.setEncoding("utf8"); request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        requests.push({ url: request.url!, authenticated: request.headers.authorization === "Bearer synthetic-test-value", body: JSON.parse(body) });
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "模型回答" } }] }));
      });
    }, async (url) => {
      const ai = { ...config(url), apiKeyEnv: envName, maxTokens: 256 };
      assert.equal(await createModel(ai)("分析代码"), "模型回答");
      const legacy = await runLegacyModel({ ai, piExe: "missing-pi-executable", timeoutMs: 1000,
        model: { provider: "unused", id: "unused" } }, "旧流程提示词");
      assert.equal(legacy.stdout, "模型回答");
    });
    assert.equal(requests.length, 2);
    assert.ok(requests.every((r) => r.url === "/v1/chat/completions" && r.authenticated));
    assert.deepEqual(requests[0]!.body.messages, [{ role: "user", content: "分析代码" }]);
    assert.equal(requests[0]!.body.stream, false);
    assert.equal(requests[0]!.body.max_tokens, 256);
    assert.equal(requests[0]!.body.tools, undefined);
  } finally {
    if (previous === undefined) delete process.env[envName]; else process.env[envName] = previous;
  }
});

test("HTTP 模型缺失密钥时不发送请求", async () => {
  let requests = 0;
  await serverTest((_request, response) => { requests++; response.end(); }, async (url) => {
    const envName = "CODECHRONICLE_ABSENT_TEST_TOKEN";
    const previous = process.env[envName]; delete process.env[envName];
    try { await assert.rejects(createModel({ ...config(url), apiKeyEnv: envName })("prompt"), /未设置/); }
    finally { if (previous !== undefined) process.env[envName] = previous; }
  });
  assert.equal(requests, 0);
});

test("HTTP 错误和非法 JSON 不回显响应正文", async () => {
  for (const status of [401, 429, 500, 200]) {
    await serverTest((_request, response) => {
      response.writeHead(status); response.end("private-response-marker");
    }, async (url) => {
      await assert.rejects(createModel(config(url))("prompt"), (error: Error) => {
        assert.ok(!error.message.includes("private-response-marker"));
        assert.match(error.message, status === 200 ? /JSON/ : new RegExp(`HTTP ${status}`));
        return true;
      });
    });
  }
});

test("HTTP 截断、工具调用和空文本不能作为完整回答", async () => {
  for (const choice of [
    { finish_reason: "length", message: { content: "partial" } },
    { finish_reason: "tool_calls", message: { content: "" } },
    { finish_reason: "stop", message: { content: "" } },
  ]) {
    await serverTest((_request, response) => response.end(JSON.stringify({ choices: [choice] })), async (url) => {
      await assert.rejects(createModel(config(url))("prompt"), /完整文本/);
    });
  }
});

test("HTTP 请求超时和超大响应有明确失败结果", async () => {
  await serverTest((_request, response) => { response.writeHead(200); response.write("{"); }, async (url) => {
    await assert.rejects(createModel({ ...config(url), timeoutMs: 100 })("prompt"), /超时/);
  });
  await serverTest((_request, response) => response.end("x".repeat(4000001)), async (url) => {
    await assert.rejects(createModel(config(url))("prompt"), /大小限制/);
  });
});

test("HTTP 不跟随重定向发送提示词或认证", async () => {
  let forwarded = false;
  await serverTest((request, response) => {
    if (request.url === "/leak") { forwarded = true; response.end("unexpected"); }
    else { response.writeHead(307, { Location: "/leak" }); response.end(); }
  }, async (url) => {
    await assert.rejects(createModel(config(url))("private prompt"), /连接失败/);
  });
  assert.equal(forwarded, false);
});

test("命令适配器失败时不回显 stderr 中的私有内容", async () => {
  await assert.rejects(createModel({ command: process.execPath,
    args: ["-e", "process.stderr.write('private-response-marker');process.exit(2)"], timeoutMs: 2000 })("prompt"),
  (error: Error) => {
    assert.match(error.message, /退出码 2/);
    assert.ok(!error.message.includes("private-response-marker")); return true;
  });
});

test("无需 Pi 的 API 配置贯通真实 CLI 开发流程，旧配置加载也不要求 Pi", async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "codechronicle-api-"));
  const source = path.join(temp, "source");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "math.js"), "module.exports = () => 1;\n");
  let calls = 0;
  try {
    await serverTest((request, response) => {
      let raw = "";
      request.setEncoding("utf8"); request.on("data", (chunk) => { raw += chunk; });
      request.on("end", () => {
        calls++;
        const prompt = JSON.parse(raw).messages[0].content as string;
        const result = prompt.includes("先分析需求")
          ? { summary: "修改常量", readFiles: [], questions: [] }
          : { summary: "返回2", questions: [], edits: [{ file: "root/math.js", operation: "replace",
            search: "() => 1", replace: "() => 2", reason: "实现返回值需求", evidence: ["F:root/math.js"] }] };
        response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: JSON.stringify(result) } }] }));
      });
    }, async (url) => {
      const file = path.join(temp, "project.config.json");
      const ai = config(url);
      fs.writeFileSync(file, JSON.stringify({ root: "./source", output: "./out", ai,
        validation: { root: [{ command: process.execPath,
          args: ["-e", "require('node:assert').equal(require('./math')(),2)"], timeoutMs: 10000 }] },
      }));
      const result = await run(process.execPath, [path.join(__dirname, "cli.js"), "develop", "--config", file,
        "--requirement", "返回2"], { cwd: temp, timeoutMs: 30000 });
      assert.equal(result.code, 0, result.stderr + result.stdout);
      assert.equal(JSON.parse(result.stdout).status, "ready-for-review");
      assert.equal(calls, 2);
      const legacy = path.join(temp, "config.json");
      fs.writeFileSync(legacy, JSON.stringify({ repoRoot: "./source", gitExe: "git", ai,
        paths: Object.fromEntries(["reports", "logs", "audit", "alerts", "backups", "conflicts", "locks"]
          .map((name) => [name, `./legacy-output/${name}`])),
      }));
      const loaded = loadConfigFromFile(legacy);
      assert.equal(loaded.piExe, "");
      assert.equal(loaded.ai?.type, "chat-completions");
    });
    assert.equal(fs.readFileSync(path.join(source, "math.js"), "utf8"), "module.exports = () => 1;\n");
  } finally {
    assert.equal(path.dirname(temp), os.tmpdir());
    assert.ok(path.basename(temp).startsWith("codechronicle-api-"));
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("API 有界重试处理临时故障，认证失败不重试", async () => {
  for (const status of [429, 503, 401]) {
    let requests = 0;
    await serverTest((_request, response) => {
      requests++;
      if (requests === 1 || status === 401) { response.writeHead(status, { "Retry-After": "0" }); response.end("private"); }
      else response.end(JSON.stringify({ choices: [{ finish_reason: "stop", message: { content: "ok" } }] }));
    }, async (url) => {
      const model = createModel({ ...config(url), maxRetries: 2, retryDelayMs: 100 });
      if (status === 401) await assert.rejects(model("prompt"), /HTTP 401/);
      else assert.equal(await model("prompt"), "ok");
    });
    assert.equal(requests, status === 401 ? 1 : 2);
  }
});

test("API 重试受次数和整体超时限制，过长 Retry-After 不提前重发", async () => {
  let requests = 0;
  await serverTest((_request, response) => { requests++; response.writeHead(503); response.end(); }, async (url) => {
    await assert.rejects(createModel({ ...config(url), maxRetries: 1, retryDelayMs: 100 })("prompt"), /HTTP 503/);
  });
  assert.equal(requests, 2);
  requests = 0;
  await serverTest((_request, response) => {
    requests++; response.writeHead(429, { "Retry-After": "60" }); response.end();
  }, async (url) => {
    await assert.rejects(createModel({ ...config(url), maxRetries: 3 })("prompt"), /较长重试等待/);
  });
  assert.equal(requests, 1);
  await serverTest((_request, response) => { response.writeHead(503); response.end(); }, async (url) => {
    await assert.rejects(createModel({ ...config(url), maxRetries: 3, retryDelayMs: 1000, timeoutMs: 100 })("prompt"), /超时/);
  });
});
