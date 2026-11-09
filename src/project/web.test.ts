/** WEB-1 验收：真实本地 HTTP、临时原生项目和文件快照，无模型/外部服务/业务构建请求。 */
import { test, mock } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { parseWebConfig, WEB_DEFAULTS } from "./web-config";
import { buildProjectIndex } from "./index";
import { startProjectServer } from "./server";
import { ProjectQueryService } from "./query-service";
import { QueryError } from "./query-snapshot";
import { WebSessions } from "./web-session";
import { hash } from "./paths";
import { buildContracts } from "./contract-service";
import { bindEvidence, saveKnowledgeLedger } from "./domain-store";
import { planMemoryMaintenance } from "./memory-maintenance";
import { parseSemanticConfig } from "./semantic-config";
import { buildJavaHelper } from "./semantic-tools";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { createWebRoutes } from "./web-routes";
import { recordArtifactEvents, loadEvents } from "./events";
import { extractExperiences, reviewExperience } from "./experience";
import { parseContractConfig } from "./contract-config";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { WebSessionHooks } from "./web-types";
const token = "synthetic-web-test-token-at-least-32-chars";
interface Fixture {
    base: string;
    cfg: ProjectConfig;
    index: ProjectIndex;
}
async function fixture(action: (f: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "web-query-test-")), old = process.env.CC_WEB_TEST_TOKEN;
    process.env.CC_WEB_TEST_TOKEN = token;
    try {
        const root = path.join(base, "source"), output = path.join(base, "native");
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, "main.ts"), 'import {helper} from "./helper";\r\nexport function main(){ return helper(); }\r\n// 中文🙂\r\n');
        fs.writeFileSync(path.join(root, "helper.ts"), 'export function helper(){return 42;}\n');
        const cfg = parseProjectConfig({ root, output, server: { host: "127.0.0.1", port: 0, tokenEnv: "CC_WEB_TEST_TOKEN" }, web: { enabled: true }, memoryGovernance: { maintenance: { enabled: true } } });
        const index = await buildProjectIndex(cfg);
        await action({ base, cfg, index });
    }
    finally {
        if (old === undefined)
            delete process.env.CC_WEB_TEST_TOKEN;
        else
            process.env.CC_WEB_TEST_TOKEN = old;
        assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
        assert.ok(path.basename(base).startsWith("web-query-test-"));
        fs.rmSync(base, { recursive: true, force: true });
    }
}
function snapshot(root: string) { if (!fs.existsSync(root))
    return []; return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => { const full = path.join(row.parentPath, row.name); return [path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs]; }).sort(); }
function client(server: http.Server) {
    const port = (server.address() as AddressInfo).port, origin = `http://127.0.0.1:${port}`;
    const request = (url: string, options: {
        method?: string;
        body?: unknown;
        raw?: string;
        headers?: Record<string, string>;
        cookie?: string;
        origin?: string | null;
        csrf?: string;
    } = {}) => new Promise<{
        status: number;
        headers: http.IncomingHttpHeaders;
        body: Record<string, unknown>;
        text: string;
    }>((resolve, reject) => {
        const text = options.raw ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
        const req = http.request({ host: "127.0.0.1", port, path: url, method: options.method ?? "GET", headers: { ...(options.origin === null ? {} : { Origin: options.origin ?? origin }), ...(text === undefined ? {} : { "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(text)) }), ...(options.cookie ? { Cookie: options.cookie } : {}), ...(options.csrf ? { "X-CSRF-Token": options.csrf } : {}), ...options.headers } }, res => {
            const chunks: Buffer[] = [];
            res.on("data", chunk => chunks.push(Buffer.from(chunk)));
            res.on("end", () => { const text = Buffer.concat(chunks).toString(); let body: Record<string, unknown> = {}; try {
                body = JSON.parse(text);
            }
            catch { /* 无正文状态照实返回。 */ } resolve({ status: res.statusCode!, headers: res.headers, body, text }); });
        });
        req.on("error", reject);
        if (text !== undefined)
            req.write(text);
        req.end();
    });
    return { origin, request, login: async () => { const response = await request("/ui-api/v1/session", { method: "POST", body: { token } }); assert.equal(response.status, 201); return { cookie: response.headers["set-cookie"]![0]!.split(";")[0]!, csrf: String(response.body.csrfToken) }; } };
}
test("Web 默认关闭，未知配置、未实现写权限和非回环监听拒绝", async () => fixture(async (f) => {
    assert.equal(parseWebConfig(undefined), undefined);
    assert.equal(parseWebConfig({})!.enabled, false);
    assert.equal(parseWebConfig({allowReview:true},f.cfg.server)!.allowTasks,false);
    for (const raw of [{ enabled: "true" }, { allowReview: "true" }, { allowApply: "true" }, { maxQueryBytes: null }, { maxSessions: 100 }, { unexpected: 1 }, { sessionIdleMs: 5000, sessionMaxMs: 1000 }])
        assert.throws(() => parseWebConfig(raw, f.cfg.server));
    assert.throws(() => parseWebConfig({ enabled: true }, { ...f.cfg.server!, host: "0.0.0.0" }));
    assert.throws(() => parseWebConfig({ enabled: true }));
    const disabled = { ...f.cfg, web: undefined }, service = await startProjectServer(disabled);
    try {
        assert.equal((await client(service.server).request("/ui-api/v1/project", { headers: { Authorization: `Bearer ${token}` } })).status, 404);
    }
    finally {
        await service.close();
    }
}));
test("无索引查询返回 not-built，不创建输出/身份/锁，stale 与不存在分开", async () => fixture(async (f) => {
    const output = path.join(f.base, "missing"), query = new ProjectQueryService({ ...f.cfg, output });
    const report = await query.query("project");
    assert.equal(report.freshness, "not-built");
    assert.equal(fs.existsSync(output), false);
    await assert.rejects(() => query.query("sources"), (e: QueryError) => e.code === "index-not-built");
    assert.equal(fs.existsSync(output), false);
    fs.appendFileSync(path.join(f.cfg.root, "helper.ts"), "// changed");
    const stale = new ProjectQueryService(f.cfg);
    assert.equal((await stale.query("project")).freshness, "stale");
    await assert.rejects(() => stale.query("sources"), (e: QueryError) => e.status === 409);
}));
test("源码分页/有界片段绑定精确 hash，旧/篡改/跨过滤游标拒绝，全部查询只读", async () => fixture(async (f) => {
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output), source = snapshot(f.cfg.root);
    const first = await query.query("sources", { limit: "1" });
    assert.ok(first.nextCursor);
    const second = await query.query("sources", { limit: "1", cursor: first.nextCursor! });
    assert.equal(second.nextCursor, null);
    assert.equal(first.snapshotId, second.snapshotId);
    await assert.rejects(() => query.query("sources", { limit: "2", cursor: first.nextCursor! }), (e: QueryError) => e.status === 409);
    await assert.rejects(() => query.query("sources", { limit: "1", cursor: first.nextCursor!.slice(0, -3) + "bad" }), (e: QueryError) => e.status === 400);
    const file = f.index.files.find(file => file.path === "main.ts")!;
    const snippet = await query.query("source", { fileId: file.id, contentHash: file.hash, startLine: "2", lines: "2" });
    assert.match(String((snippet.data as Record<string, unknown>).text), /中文🙂/);
    for (const params of [{ fileId: "../../secret", contentHash: file.hash }, { fileId: file.id, contentHash: "0".repeat(64) }, { fileId: file.id, contentHash: file.hash, lines: "301" }])
        await assert.rejects(() => query.query("source", params as Record<string, string>));
    assert.deepEqual(snapshot(f.cfg.output), before);
    assert.deepEqual(snapshot(f.cfg.root), source);
    fs.writeFileSync(path.join(f.cfg.root, "new.ts"), "export const z=1;");
    await buildProjectIndex(f.cfg);
    await assert.rejects(() => query.query("sources", { limit: "1", cursor: first.nextCursor! }), (e: QueryError) => e.status === 409);
}));
test("查询读后变更/新增文件使响应冲突，损坏索引和硬链接不会被查询修复", async () => fixture(async (f) => {
    const query = new ProjectQueryService(f.cfg);
    await assert.rejects(() => query.query("sources", {}, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.root, "helper.ts"), "// late") }), (e: QueryError) => e.status === 409);
    const index = path.join(f.cfg.output, "index.json");
    fs.linkSync(index, path.join(f.base, "index-alias.json"));
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => query.query("project"));
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("已保存旧图只读投影、分页和有界展开，不重建丢失缓存", async () => fixture(async (f) => {
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
    const graph = await query.query("graph", { limit: "1" });
    assert.ok(graph.nextCursor);
    assert.equal((graph.data as {
        nodes: unknown[];
    }).nodes.length, 1);
    await query.query("graph", { limit: "1", cursor: graph.nextCursor! });
    assert.deepEqual(snapshot(f.cfg.output), before);
    fs.renameSync(path.join(f.cfg.output, "graph/code-graph.json"), path.join(f.base, "graph.json"));
    const missing = await query.query("graph");
    assert.equal((missing.data as Record<string, unknown>).status, "not-built");
    assert.equal(fs.existsSync(path.join(f.cfg.output, "graph/code-graph.json")), false);
}));
test("知识列表保持人工修订/条件，不授予场景资格；整理预览不创建项目锁", async () => fixture(async (f) => {
    const file = f.index.files[0]!, ref = `F:${file.id}`;
    saveKnowledgeLedger(f.cfg, { version: 1, revisions: [{ id: "a".repeat(24), revision: 1, kind: "rule", title: "合成知识", statement: "test statement", evidence: [ref], anchors: bindEvidence(f.index, [ref]), uncertainties: [], decision: "accepted", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "测试材料" }] });
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
    const memory = await query.query("memories", { kind: "knowledge" });
    const data = memory.data as {
        items: {
            sourceCurrent: boolean;
            scenario: string;
        }[];
    };
    assert.equal(data.items[0]!.sourceCurrent, true);
    assert.equal(data.items[0]!.scenario, "not-evaluated-no-task");
    await query.query("memory", { kind: "knowledge", id: "a".repeat(24) });
    assert.deepEqual(snapshot(f.cfg.output), before);
    await planMemoryMaintenance(f.index, f.cfg, { kind: "knowledge" });
    const planned = snapshot(f.cfg.output);
    await query.query("maintenance");
    assert.deepEqual(snapshot(f.cfg.output), planned);
    assert.equal(fs.existsSync(path.join(f.cfg.output, ".project.lock")), false);
}));
test("契约分页沿用 v1 原生校验，未构建不触发解析或网络", async () => fixture(async (f) => {
    fs.writeFileSync(path.join(f.cfg.root, "openapi.json"), JSON.stringify({ openapi: "3.1.0", info: { title: "test", version: "1" }, paths: { "/x": { get: { responses: { "204": { description: "ok" } } } } } }));
    f.cfg.contracts = { enabled: true, services: [{ id: "api", roots: ["root"], adapters: [] }], specs: [{ fileId: "root/openapi.json", serviceId: "api", format: "openapi", role: "api" }], clients: [], channels: [], maxFiles: 1000, maxInputBytes: 32000000, maxOutputBytes: 32000000, maxNodes: 100000, maxOperations: 10000, maxRelations: 20000, maxReferences: 20000, maxSchemaDepth: 32, timeoutMs: 60000 };
    await buildProjectIndex(f.cfg);
    const query = new ProjectQueryService(f.cfg);
    assert.equal(((await query.query("contracts")).data as Record<string, unknown>).status, "not-built");
    await buildContracts(f.cfg);
    const before = snapshot(f.cfg.output);
    const response = await query.query("contracts", { scope: "api", section: "operations" });
    assert.equal((response.data as {
        items: unknown[];
    }).items.length, 1);
    assert.deepEqual(snapshot(f.cfg.output), before);
}));
test("HTTP 登录、精确 Host/Origin、会话 Cookie/CSRF 和退出边界，查询不运行 executor", async () => fixture(async (f) => {
    let calls = 0;
    const service = await startProjectServer(f.cfg, async () => { calls++; return {}; });
    const c = client(service.server);
    try {
        assert.equal((await c.request("/ui-api/v1/project")).status, 401);
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", body: { token }, origin: null })).status, 403);
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", body: { token }, origin: "http://evil.invalid" })).status, 403);
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", body: { token }, headers: { Host: "evil.invalid" } })).status, 403);
        const login = await c.request("/ui-api/v1/session", { method: "POST", body: { token } });
        assert.equal(login.status, 201);
        const setCookie = login.headers["set-cookie"]![0]!;
        assert.match(setCookie, /HttpOnly/);
        assert.match(setCookie, /SameSite=Strict/);
        assert.match(setCookie, /Path=\/ui-api\/v1/);
        assert.ok(!login.text.includes(token));
        const cookie = setCookie.split(";")[0]!;
        const before = snapshot(f.cfg.output), source = snapshot(f.cfg.root);
        assert.equal((await c.request("/ui-api/v1/project", { cookie })).status, 200);
        assert.equal((await c.request("/ui-api/v1/sources?limit=1", { cookie })).status, 200);
        assert.equal((await c.request("/ui-api/v1/project", { cookie, origin: "null" })).status, 403);
        assert.equal((await c.request("/ui-api/v1/project", { cookie, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
        assert.equal((await c.request("/ui-api/v1/sources?limit=1&limit=2", { cookie })).status, 400);
        assert.equal((await c.request("/ui-api/v1/jobs", { method: "POST", cookie, body: { action: "index" }, csrf: String(login.body.csrfToken) })).status, 405);
        assert.equal((await c.request("/ui-api/v1/session", { method: "DELETE", cookie, csrf: "wrong" })).status, 403);
        assert.equal(calls, 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
        assert.deepEqual(snapshot(f.cfg.root), source);
        assert.equal((await c.request("/ui-api/v1/session", { method: "DELETE", cookie, csrf: String(login.body.csrfToken) })).status, 200);
        assert.equal((await c.request("/ui-api/v1/project", { cookie })).status, 401);
        // 旧 API 继续只接受 Bearer，不能使用浏览器 cookie 替代。
        assert.equal((await c.request("/v1/capabilities", { cookie })).status, 401);
        assert.equal((await c.request("/v1/capabilities", { headers: { Authorization: `Bearer ${token}` } })).status, 200);
    }
    finally {
        await service.close();
    }
}));
test("登录限速、会话上限、过期和重启撤销保持内存态，错误不泄漏令牌", async () => fixture(async (f) => {
    const service = await startProjectServer(f.cfg), c = client(service.server);
    let cookie = "";
    try {
        for (let i = 0; i < 5; i++) {
            const r = await c.request("/ui-api/v1/session", { method: "POST", body: { token: "private-bad-token" } });
            assert.equal(r.status, 401);
            assert.ok(!r.text.includes("private"));
        }
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", body: { token } })).status, 429);
    }
    finally {
        await service.close();
    }
    const second = await startProjectServer(f.cfg), d = client(second.server);
    try {
        for (let i = 0; i < 8; i++)
            cookie = (await d.login()).cookie;
        assert.equal((await d.request("/ui-api/v1/session", { method: "POST", body: { token } })).status, 429);
    }
    finally {
        await second.close();
    }
    const third = await startProjectServer(f.cfg);
    try {
        assert.equal((await client(third.server).request("/ui-api/v1/project", { cookie })).status, 401);
    }
    finally {
        await third.close();
    }
    let now = 10000;
    const sessions = new WebSessions(token, { ...WEB_DEFAULTS, enabled: true, sessionIdleMs: 1000, sessionMaxMs: 3000 }, "test", { now: () => now });
    const login = sessions.login(token, "127.0.0.1");
    const req = { headers: { cookie: login.cookie.split(";")[0] } } as http.IncomingMessage;
    now += 900;
    sessions.authorize(req);
    now += 1100;
    assert.throws(() => sessions.authorize(req), (e: QueryError) => e.status === 401);
    const secure = sessions.login(token, "127.0.0.1", true);
    assert.match(secure.cookie, /Secure/);
    const req2 = { headers: { cookie: secure.cookie.split(";")[0] } } as http.IncomingMessage;
    for (let i = 0; i < 3; i++) {
        now += 900;
        sessions.authorize(req2);
    }
    now += 301;
    assert.throws(() => sessions.authorize(req2));
}));
test("实际 HTTP 大正文、畸形 JSON、任意路径及回应预算都拒绝且不改原文件", async () => fixture(async (f) => {
    const service = await startProjectServer(f.cfg), c = client(service.server);
    try {
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", raw: '{"token":' })).status, 400);
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", body: { token, extra: true } })).status, 400);
        assert.equal((await c.request("/ui-api/v1/session", { method: "POST", raw: "x".repeat(9000) })).status, 413);
        const auth = await c.login(), before = snapshot(f.cfg.output);
        for (const route of ["sources?root=C:/secret", "source?fileId=../../secret&contentHash=" + "a".repeat(64), "artifacts?path=C:/secret"]) {
            const r = await c.request("/ui-api/v1/" + route, { cookie: auth.cookie });
            assert.ok([400, 404].includes(r.status));
            assert.ok(!r.text.includes("C:/secret"));
        }
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    finally {
        await service.close();
    }
    const tiny = new ProjectQueryService({ ...f.cfg, web: { ...f.cfg.web!, maxReadBytes: 1024 } });
    await assert.rejects(() => tiny.query("sources"), (e: QueryError) => e.status === 413);
}));
/** 在真正 HTTP listener 上注入时钟/同步点，以稳定复现等待中的退出和停机，无真实业务任务。 */
async function controlledServer(cfg: ProjectConfig, hooks: WebSessionHooks = {}) {
    const routes = createWebRoutes(cfg, token, hooks)!;
    const server = http.createServer((req, res) => { void routes.handle(req, res, client(server).origin); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    return { routes, server, close: () => new Promise<void>((resolve, reject) => { routes.clear(); server.close(error => error ? reject(error) : resolve()); }) };
}
test("单条记忆历史可完整分页，关系抑制沿用原生规则，变化后不能接着旧页", async () => fixture(async (f) => {
    const ref = `F:${f.index.files[0]!.id}`, id = "a".repeat(24);
    const record = { id, revision: 1, kind: "rule" as const, title: "合成规则", statement: "分页测试", evidence: [ref], anchors: bindEvidence(f.index, [ref]), uncertainties: [], decision: "accepted" as const, origin: "human" as const, createdAt: "2026-11-07T00:00:00.000Z", rationale: "合成测试" };
    const revisions = [record, { ...record, revision: 2 }, { ...record, id: "b".repeat(24), supersedes: [id] }];
    saveKnowledgeLedger(f.cfg, { version: 1, revisions });
    const query = new ProjectQueryService(f.cfg);
    const page = await query.query("memory", { kind: "knowledge", id, limit: "1" });
    assert.ok(page.nextCursor);
    const last = await query.query("memory", { kind: "knowledge", id, limit: "1", cursor: page.nextCursor! });
    assert.equal(last.nextCursor, null);
    assert.equal((last.data as {
        items: {
            record: {
                revision: number;
            };
        }[];
    }).items[0]!.record.revision, 2);
    const rows = (await query.query("memories", { kind: "knowledge", scope: "root" })).data as {
        items: {
            record: {
                id: string;
            };
            baseConditionsMet: boolean;
        }[];
    };
    assert.equal(rows.items.find(row => row.record.id === id)!.baseConditionsMet, false);
    await assert.rejects(() => query.query("memories", { kind: "knowledge", scope: "root/unknown" }), (e: QueryError) => e.code === "memory-repository-not-found");
    saveKnowledgeLedger(f.cfg, { version: 1, revisions: [...revisions, { ...record, revision: 3 }] });
    await assert.rejects(() => query.query("memory", { kind: "knowledge", id, limit: "1", cursor: page.nextCursor! }), (e: QueryError) => e.code === "cursor-snapshot-changed");
}));
test("非空整理提案复用原生预览和分页，依据改变变 obsolete，读取不追加审核或锁", async () => fixture(async (f) => {
    const ref = `F:${f.index.files[0]!.id}`;
    saveKnowledgeLedger(f.cfg, { version: 2, appliedOperations: [], revisions: ["a", "b", "c"].map((letter, i) => ({ id: letter.repeat(24), revision: 1, kind: "rule", title: `合成 ${i}`, statement: "相同正文", evidence: [ref], anchors: bindEvidence(f.index, [ref]), uncertainties: [], decision: "accepted", origin: "human", createdAt: "2026-11-07T00:00:00.000Z", rationale: "测试材料", lifecycle: "active" })) });
    const planned = await planMemoryMaintenance(f.index, f.cfg, { kind: "knowledge" });
    assert.ok(planned.proposals.length > 0);
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output), page = await query.query("maintenance", { limit: "1" });
    const row = (page.data as {
        items: {
            freshness: {
                current: boolean;
            };
        }[];
    }).items[0]!;
    assert.equal(row.freshness.current, true);
    if (page.nextCursor)
        assert.equal((await query.query("maintenance", { limit: "1", cursor: page.nextCursor })).snapshotId, page.snapshotId);
    assert.deepEqual(snapshot(f.cfg.output), before);
    fs.appendFileSync(path.join(f.cfg.output, "knowledge/domain.json"), " ");
    const stale = await query.query("maintenance", { id: planned.proposals[0]!.proposal.id });
    assert.equal((stale.data as {
        items: {
            state: string;
        }[];
    }).items[0]!.state, "obsolete");
    await assert.rejects(() => query.query("maintenance", {}, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, "knowledge/domain.json"), " ") }));
    assert.equal(fs.existsSync(path.join(f.cfg.output, ".project.lock")), false);
}));
test("经验读取核对真实登记的测试事件，失效产物保留反例，下载只接受白名单 ID", async () => fixture(async (f) => {
    const relative = `audits/${"a".repeat(32)}/report.json`, target = path.join(f.cfg.output, relative), ref = `F:${f.index.files[0]!.id}`;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '{"test":"中文\\n<script>data-only</script>"}');
    recordArtifactEvents(f.cfg, target, [{ kind: "audit", repositories: ["root"], source: "synthetic-test", summary: "明确的合成测试事件", outcome: "needs-verification", evidence: [ref] }]);
    const draft = { title: "合成经验", problem: "测试边界", conditions: ["仅本测试"], solution: "验证摘要", contraindications: ["不能用于业务结论"], repositories: ["root"], sourceEvents: [loadEvents(f.cfg)[0]!.id], evidence: [ref] };
    let calls = 0;
    const extracted = await extractExperiences(f.index, f.cfg, "root", "测试", async () => ++calls === 1 ? JSON.stringify({ readFiles: [] }) : JSON.stringify({ entries: [draft] }));
    await reviewExperience(f.index, f.cfg, { id: extracted.created[0]!, revision: 1, decision: "accept", note: "仅合成测试审核" });
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
    const current = await query.query("memories", { kind: "experience" });
    assert.equal((current.data as {
        items: {
            sourceCurrent: boolean;
        }[];
    }).items[0]!.sourceCurrent, true);
    const listing = await query.query("artifacts"), id = (listing.data as {
        items: {
            id: string;
        }[];
    }).items[0]!.id;
    const downloaded = await query.query("artifact", { id });
    assert.match(String((downloaded.data as {
        content: string;
    }).content), /<script>/);
    await assert.rejects(() => query.query("artifact", { id: "b".repeat(64) }), (e: QueryError) => e.status === 404);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => query.query("memories", { kind: "experience" }, { beforeVerify: () => fs.appendFileSync(target, " ") }), (e: QueryError) => e.status === 409);
    assert.equal(((await query.query("memories", { kind: "experience" })).data as {
        items: {
            sourceCurrent: boolean;
        }[];
    }).items[0]!.sourceCurrent, false);
    await assert.rejects(() => query.query("artifact", { id }), (e: QueryError) => e.code === "artifact-changed");
}));
test("任务列表/详情只读已有记录，目录增删使分页冲突，不从列表执行任务", async () => fixture(async (f) => {
    const dir = path.join(f.cfg.output, "service-jobs"), id = "11111111-1111-4111-8111-111111111111";
    fs.mkdirSync(dir);
    const record = { id, action: "ask", status: "complete", createdAt: "2026-11-07T00:00:00.000Z", result: { answer: "<script>plain data</script>" } };
    fs.writeFileSync(path.join(dir, id + ".json"), JSON.stringify(record));
    const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
    assert.equal((await query.query("jobs")).coverage.total, 1);
    assert.deepEqual(((await query.query("job", { id })).data as {
        items: {
            result: unknown;
        }[];
    }).items[0]!.result, record.result);
    assert.deepEqual(snapshot(f.cfg.output), before);
    await assert.rejects(() => query.query("jobs", {}, { beforeVerify: () => fs.writeFileSync(path.join(dir, "new.json"), "{}") }), (e: QueryError) => e.status === 409);
}));
test("深度语义图查询使用已保存事实，不重新调用语言提供器；指针和工具变化拒绝", async () => fixture(async (f) => {
    await buildJavaHelper();
    fs.writeFileSync(path.join(f.cfg.root, "App.java"), "class App { static int one(){return 1;} int run(){return one();} }");
    f.cfg.semanticAnalysis = parseSemanticConfig({ enabled: true });
    f.index = await buildProjectIndex(f.cfg);
    const provider = SEMANTIC_PROVIDERS[0]!, originalHash = provider.helperHash;
    const java = mock.method(require("./semantic-process"), "executeJavaSemantic", () => { throw new Error("Web GET must not parse Java"); });
    const legacy = mock.method(require("./graph"), "buildCodeGraph", () => { throw new Error("Web GET must not parse TS"); });
    try {
        const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
        const graph = await query.query("graph", { kind: "semantic", scope: "root/App.java" });
        assert.equal((graph.data as {
            status: string;
        }).status, "current");
        assert.ok((graph.data as {
            nodes: unknown[];
        }).nodes.length > 0);
        assert.deepEqual(snapshot(f.cfg.output), before);
        await assert.rejects(() => query.query("graph", { kind: "semantic" }, { beforeVerify: () => { provider.helperHash = () => "0".repeat(64); } }), (e: QueryError) => e.code === "query-dependency-changed");
        provider.helperHash = originalHash;
        await assert.rejects(() => query.query("graph", { kind: "semantic" }, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, "graph/semantic/last-attempt.json"), " ") }), (e: QueryError) => e.status === 409);
    }
    finally {
        java.mock.restore();
        legacy.mock.restore();
        provider.helperHash = originalHash;
    }
}));
test("契约 v2 HTTP 关系在限定服务时隐藏另一侧，查询不执行 Java 助手", async () => fixture(async (f) => {
    await buildJavaHelper();
    for (const [name, text] of Object.entries({ "inventory/Api.java": 'package demo; import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.GetMapping; @RestController public class Api { @GetMapping("/items") public String item(){return "x";} }',
        "orders/Client.java": 'package orders; import org.springframework.cloud.openfeign.FeignClient; import org.springframework.web.bind.annotation.GetMapping; @FeignClient(name="inventory") public interface Client { @GetMapping("/items") String item(); }' })) {
        const file = path.join(f.cfg.root, name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    }
    // 配置指向可用 JVM 只用于建图；查询阶段将进程入口替换为会抛错的测试替身。
    f.cfg.contracts = parseContractConfig({ enabled: true, services: [{ id: "inventory", roots: ["root/inventory"], adapters: ["spring-web"], environment: "test", basePath: "" }, { id: "orders", roots: ["root/orders"], adapters: ["openfeign"], environment: "test", basePath: "" }], clients: [{ fromService: "orders", symbol: "orders.Client", toService: "inventory", environment: "test" }] });
    await buildProjectIndex(f.cfg);
    await buildContracts(f.cfg);
    const java = mock.method(require("./semantic-process"), "executeJavaSemantic", () => { throw new Error("Web GET must not parse Java"); });
    try {
        const query = new ProjectQueryService(f.cfg), before = snapshot(f.cfg.output);
        const linked=await query.query("contracts", { section: "http-relations" });
        assert.equal(linked.coverage.total, 1);
        const relation=(linked.data as {items:{client:string;provider:string;clientEndpoint:{id:string};providerEndpoint:{id:string}}[]}).items[0]!;
        assert.equal(relation.clientEndpoint.id,relation.client);assert.equal(relation.providerEndpoint.id,relation.provider);
        assert.equal((await query.query("contracts", { section: "http-relations", scope: "orders" })).coverage.total, 0);
        const scoped = await query.query("contracts", { section: "endpoints", scope: "orders" });
        assert.equal(scoped.coverage.total, 1);
        assert.ok(!JSON.stringify(scoped.data).includes("root/inventory/Api.java"));
        assert.deepEqual(snapshot(f.cfg.output), before);
        await assert.rejects(() => query.query("contracts", {}, { beforeVerify: () => fs.appendFileSync(path.join(f.cfg.output, "contracts/last-attempt.json"), " ") }), (e: QueryError) => e.status === 409);
    }
    finally {
        java.mock.restore();
    }
}));
test("等待中的查询遇到退出、过期或服务停止不交付正文，并发上限为二", async () => fixture(async (f) => {
    for (const change of ["logout", "expire", "stop"]) {
        let now = 10000, entered = 0, release!: () => void, arrived!: () => void;
        const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { arrived = resolve; });
        const service = await controlledServer({ ...f.cfg, web: { ...f.cfg.web!, sessionIdleMs: 1000 } }, { now: () => now, beforeQueryVerify: async () => { if (++entered === 2)
                arrived(); await gate; } }), c = client(service.server);
        try {
            const auth = await c.login(), first = c.request("/ui-api/v1/sources", { cookie: auth.cookie }), second = c.request("/ui-api/v1/project", { cookie: auth.cookie });
            await ready;
            assert.equal((await c.request("/ui-api/v1/project", { cookie: auth.cookie })).status, 429);
            if (change === "logout")
                assert.equal((await c.request("/ui-api/v1/session", { method: "DELETE", cookie: auth.cookie, csrf: auth.csrf })).status, 200);
            else if (change === "expire")
                now += 1001;
            else
                service.routes.clear();
            release();
            const responses = await Promise.all([first, second]);
            for (const response of responses) {
                assert.equal(response.status, change === "stop" ? 503 : 401);
                assert.ok(!response.text.includes("main.ts"));
            }
        }
        finally {
            release();
            await service.close();
        }
    }
}));
test("不同实例不共用 Cookie，session GET 正文、错误 Content-Type、跨域和未知路由拒绝", async () => fixture(async (f) => {
    const one = await controlledServer(f.cfg), two = await controlledServer(f.cfg), a = client(one.server), b = client(two.server);
    try {
        const auth = await a.login();
        assert.equal((await b.request("/ui-api/v1/project", { cookie: auth.cookie })).status, 401);
        assert.equal((await a.request("/ui-api/v1/session", { cookie: auth.cookie, body: { ignored: true } })).status, 400);
        assert.equal((await a.request("/ui-api/v1/session", { method: "POST", body: { token }, headers: { "Content-Type": "text/plain" } })).status, 415);
        assert.equal((await a.request("/ui-api/v1/session", { method: "POST", raw: JSON.stringify({ token }).replace("}", ',"to\\u006ben":"duplicate"}') })).status, 400);
        assert.equal((await a.request("/ui-api/v1/unknown", { cookie: auth.cookie })).status, 404);
        const cross = await a.request("/ui-api/v1/project", { cookie: auth.cookie, origin: "http://evil.invalid" });
        assert.equal(cross.status, 403);
        assert.equal(cross.headers["access-control-allow-origin"], undefined);
        assert.equal((await a.request("/ui-api/v1/project", { cookie: auth.cookie + "; " + auth.cookie })).status, 401);
    }
    finally {
        await one.close();
        await two.close();
    }
}));
test("畸形索引/身份只读失败，实际 JSON 转义和多字节回应按字节预算拒绝", async () => fixture(async (f) => {
    const indexPath = path.join(f.cfg.output, "index.json"), bytes = fs.readFileSync(indexPath), query = new ProjectQueryService(f.cfg);
    for (const mutate of [(index: ProjectIndex) => { index.repositories[0]!.git = "yes" as unknown as boolean; }, (index: ProjectIndex) => { index.files[0]!.symbols = [{ name: "test", line: 0 }]; }, (index: ProjectIndex) => { index.files[0]!.text = "tampered"; }]) {
        const index = JSON.parse(bytes.toString()) as ProjectIndex;
        mutate(index);
        fs.writeFileSync(indexPath, JSON.stringify(index));
        const before = snapshot(f.cfg.output);
        await assert.rejects(() => query.query("project"), (e: QueryError) => e.code === "index-invalid");
        assert.deepEqual(snapshot(f.cfg.output), before);
    }
    fs.writeFileSync(indexPath, bytes);
    const identityPath = path.join(f.cfg.output, "knowledge/project-identity.json"), identity = fs.readFileSync(identityPath);
    fs.writeFileSync(identityPath, "null");
    await assert.rejects(() => query.query("project"));
    fs.writeFileSync(identityPath, identity);
    fs.writeFileSync(path.join(f.cfg.root, "main.ts"), '// ' + ('中文🙂\\"'.repeat(400)));
    f.index = await buildProjectIndex(f.cfg);
    const file = f.index.files.find(file => file.path === "main.ts")!;
    await assert.rejects(() => new ProjectQueryService({ ...f.cfg, web: { ...f.cfg.web!, maxQueryBytes: 4096 } }).query("source", { fileId: file.id, contentHash: file.hash }), (e: QueryError) => e.code === "query-response-budget");
}));
