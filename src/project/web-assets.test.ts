/** WEB-2 静态发布与协议反例；临时副本损坏不能更改应用安装目录，GET 前后原生文件保持。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { inspectWebBuild, readWebAsset, webBuildInputs, WEB_ASSET_ROOT } from "./web-assets";
import { parseProjectConfig } from "./config";
import { createWebRoutes } from "./web-routes";
import { hash } from "./paths";
/** 只清理本测试自己创建且已经核对位置的目录；不会递归删除配置指定的位置。 */
async function fixture(action: (root: string) => Promise<void> | void) { const root = fs.mkdtempSync(path.join(os.tmpdir(), "web-assets-test-")); try {
    await action(root);
}
finally {
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith("web-assets-test-"));
    fs.rmSync(root, { recursive: true, force: true });
} }
test("Web 构建绑定完整输入并提供本地 JS/CSS/Worker，未配置 CDN 或 sourcemap", () => {
    const value = inspectWebBuild(WEB_ASSET_ROOT);
    assert.deepEqual(value.inputs, webBuildInputs(path.resolve(__dirname, "../..")));
    assert.ok(value.files.some(file => /worker.+\.js$/.test(file.path)));
    assert.ok(value.files.some(file => file.path.endsWith(".css")));
    const html = readWebAsset(WEB_ASSET_ROOT, value.files.find(file => file.path === "index.html")!).toString();
    assert.match(html, /lang="zh-CN"/);
    assert.match(html, /src="\/ui\/assets\//);
    assert.doesNotMatch(html, /<script[^>]+src="https?:/);
    assert.ok(value.files.every(file => !file.path.endsWith(".map")));
});
test("静态副本的篡改、额外文件、硬链接和缺失产物不能通过清单", () => fixture(root => {
    const copy = path.join(root, "assets");
    fs.cpSync(WEB_ASSET_ROOT, copy, { recursive: true });
    const manifest = inspectWebBuild(copy), file = manifest.files.find(file => file.path.endsWith(".js"))!, target = path.join(copy, file.path), original = fs.readFileSync(target);
    fs.appendFileSync(target, "tampered");
    assert.throws(() => inspectWebBuild(copy));
    fs.writeFileSync(target, original);
    fs.writeFileSync(path.join(copy, "config.json"), "{}");
    assert.throws(() => inspectWebBuild(copy));
    fs.unlinkSync(path.join(copy, "config.json"));
    fs.linkSync(target, path.join(root, "alias.js"));
    assert.throws(() => readWebAsset(copy, file));
    fs.unlinkSync(path.join(root, "alias.js"));
    fs.renameSync(target, path.join(root, "saved.js"));
    assert.throws(() => inspectWebBuild(copy));
}));
test("静态 HTTP 只公开登录壳，严格 Host/CSP/路径与方法；不创建原生目录", () => fixture(async (base) => {
    const root = path.join(base, "source"), output = path.join(base, "native");
    fs.mkdirSync(root);
    const cfg = parseProjectConfig({ root, output, server: { host: "127.0.0.1", port: 0, tokenEnv: "SYNTHETIC_UNUSED_TOKEN" }, web: { enabled: true } }), routes = createWebRoutes(cfg, "synthetic-static-token-32-characters")!;
    const server = http.createServer((req, res) => { const port = (server.address() as AddressInfo).port; void routes.handle(req, res, `http://127.0.0.1:${port}`).then(handled => { if (!handled) {
        res.writeHead(404);
        res.end();
    } }); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const get = (url: string, method = "GET", host?: string) => new Promise<{
        status: number;
        body: Buffer;
        headers: http.IncomingHttpHeaders;
    }>((resolve, reject) => { const req = http.request({ host: "127.0.0.1", port, path: url, method, headers: { Origin: `http://127.0.0.1:${port}`, ...(host ? { Host: host } : {}) } }, res => { const parts: Buffer[] = []; res.on("data", part => parts.push(part)); res.on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts), headers: res.headers })); }); req.on("error", reject); req.end(); });
    try {
        const response = await get("/ui/");
        assert.equal(response.status, 200);
        assert.match(String(response.headers["content-type"]), /^text\/html/);
        assert.match(String(response.headers["content-security-policy"]), /worker-src 'self'/);
        assert.doesNotMatch(String(response.headers["content-security-policy"]), /unsafe-inline|unsafe-eval/);
        assert.equal(response.headers["cache-control"], "no-store");
        assert.equal((await get("/ui/", "GET", "evil.invalid")).status, 403);
        for (const target of ["/ui/../package.json", "/ui/%2e%2e/package.json", "/ui/assets/test.js.map", "/ui/manifest.json", "/ui/index.html?x=1", "/ui/src/main.tsx"])
            assert.equal((await get(target)).status, 404, target);
        assert.equal((await get("/ui/", "POST")).status, 405);
        assert.equal((await get("/ui/", "HEAD")).body.length, 0);
        assert.equal((await get("/ui-api/v1/project")).status, 401);
        const manifest = inspectWebBuild(WEB_ASSET_ROOT);
        for (const file of manifest.files) {
            const resource = await get(`/ui/${file.path}`);
            assert.equal(resource.status, 200);
            assert.equal(hash(resource.body), file.sha256);
        }
        assert.equal(fs.existsSync(output), false);
        assert.deepEqual(fs.readdirSync(root), []);
    }
    finally {
        routes.clear();
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
}));
