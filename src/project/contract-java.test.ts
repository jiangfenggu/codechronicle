/** CONTRACT-2 合成 Java 验收：固定 JDK 只解析，业务初始化/方法和注解处理器不执行。 */
import { test, before } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildJavaHelper } from "./semantic-tools";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { buildContracts, inspectContracts } from "./contract-service";
import { contractInput } from "./contract-input";
import { parseStoredContractGraph } from "./contract-validation";
import { inspectProjectStorage } from "./storage-inspect";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { hash } from "./paths";
import { semanticRangeText } from "./semantic-source";
import { withCancellation } from "../cancellation";
import { runExpect } from "../exec";
import { Git } from "../git";
import type { ProjectConfig, ProjectIndex } from "./types";
before(async () => { await buildJavaHelper(); });
const provider = 'package sample; import org.springframework.web.bind.annotation.RestController; import org.springframework.web.bind.annotation.RequestMapping; import org.springframework.web.bind.annotation.GetMapping; @RestController @RequestMapping("/api") public class Api { @GetMapping("/items/{sku}") public String item(String sku) { return "never-run"; } }';
const client = 'package orders; import org.springframework.cloud.openfeign.FeignClient; import org.springframework.web.bind.annotation.GetMapping; @FeignClient(name="inventory",path="/api") public interface InventoryClient { @GetMapping("/items/{id}") String item(String id); }';
interface Fixture {
  base: string;
  cfg: ProjectConfig;
  index: ProjectIndex;
}
async function fixture(action: (f: Fixture) => Promise<void>, extra: Record<string, string> = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "contract-java-test-"));
  try {
    const root = path.join(base, "source"), output = path.join(base, "native");
    fs.mkdirSync(root);
    for (const [name, text] of Object.entries({ "inventory/Api.java": provider, "orders/InventoryClient.java": client, ...extra })) {
      const file = path.join(root, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
    const cfg = parseProjectConfig({ root, output, contracts: { enabled: true, services: [{ id: "inventory", roots: ["root/inventory"], adapters: ["spring-web"], environment: "test", basePath: "" },
          { id: "orders", roots: ["root/orders"], adapters: ["openfeign"], environment: "test", basePath: "" }], clients: [{ fromService: "orders", symbol: "orders.InventoryClient", toService: "inventory", environment: "test" }] } });
    const index = await buildProjectIndex(cfg);
    await action({ base, cfg, index });
  }
  finally {
    assert.equal(path.dirname(path.resolve(base)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(base).startsWith("contract-java-test-"));
    fs.rmSync(base, { recursive: true, force: true });
  }
}
function snapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(row => row.isFile()).map(row => {
    const full = path.join(row.parentPath, row.name);
    return [path.relative(root, full), hash(fs.readFileSync(full)), fs.statSync(full).mtimeMs];
  }).sort();
}
test("Spring/Feign 唯一双边连接保留来源，冷热和只读查询不改原资料", async () => fixture(async (f) => {
  const source = snapshot(f.cfg.root), authority = snapshot(f.cfg.output), built = await buildContracts(f.cfg);
  assert.equal(built.graph.version, 2);
  assert.equal(built.graph.status, "complete", JSON.stringify(built.graph.http));
  const graph = built.graph.http!;
  assert.equal(graph.endpoints.length, 2);
  assert.equal(graph.relations.length, 1);
  assert.equal(graph.relations[0]!.grade, "static-linked");
  assert.ok(graph.endpoints.every(item => item.path === "/api/items/{}" && item.httpMethod === "GET" && item.eligible));
  for (const endpoint of graph.endpoints)
    for (const anchor of endpoint.evidence) {
      const file = f.index.files.find(item => item.id === anchor.fileId)!;
      assert.equal(semanticRangeText(file, anchor), file.text.slice(anchor.start, anchor.end));
    }
  const after = snapshot(f.cfg.output);
  assert.equal((await buildContracts(f.cfg)).reused, true);
  assert.deepEqual(snapshot(f.cfg.output), after);
  assert.equal((await inspectContracts(f.cfg)).status, "current");
  assert.deepEqual(snapshot(f.cfg.output), after);
  assert.deepEqual(snapshot(f.cfg.root), source);
  for (const row of authority)
    assert.ok(after.some(other => JSON.stringify(row) === JSON.stringify(other)));
  assert.equal(inspectProjectStorage(f.cfg).status, "complete");
}));
test("同名自定义注解、通配 import 与未知 HTTP 方法不产生连接", async () => {
  for (const source of [provider.replace('import org.springframework.web.bind.annotation.GetMapping;', '@interface GetMapping { String value(); }'),
    provider.replace('import org.springframework.web.bind.annotation.GetMapping;', 'import org.springframework.web.bind.annotation.*;'),
    provider.replace('@GetMapping("/items/{sku}")', '@RequestMapping("/items/{sku}")')])
    await fixture(async (f) => {
      const graph = (await buildContracts(f.cfg)).graph;
      assert.equal(graph.status, "partial");
      assert.equal(graph.http!.relations.length, 0);
    }, { "inventory/Api.java": source });
});
test("static final 字符串/数组与 RequestMethod 可解析，常量依据被保留", async () => fixture(async (f) => {
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.http!.relations.length, 1, JSON.stringify(graph.http));
  assert.ok(graph.http!.endpoints.find(item => item.direction === "provider")!.evidence.some(item => item.fileId.endsWith("Paths.java")));
}, { "inventory/Paths.java": 'package sample; public class Paths { public static final String PREFIX = "/" + "api"; }',
  "inventory/Api.java": provider.replace('@RequestMapping("/api")', '@RequestMapping(Paths.PREFIX)').replace('import org.springframework.web.bind.annotation.GetMapping;', 'import org.springframework.web.bind.annotation.RequestMethod;').replace('@GetMapping("/items/{sku}")', '@RequestMapping(path={"/items/{sku}"},method={RequestMethod.GET})') }));
test("动态路径、条件路由、循环常量及继承保持缺口", async () => {
  for (const source of [provider.replace('"/api"', '"${API_PATH}"'), provider.replace('@GetMapping("/items/{sku}")', '@GetMapping(value="/items/{sku}",headers="tenant=a")'),
    provider.replace('public class Api {', 'public class Api extends Base {'), provider.replace('@RequestMapping("/api")', '@RequestMapping(PATH)').replace('public class Api {', 'public class Api { static final String PATH = OTHER; static final String OTHER = PATH;')])
    await fixture(async (f) => {
      const graph = (await buildContracts(f.cfg)).graph;
      assert.equal(graph.http!.relations.length, 0);
      assert.equal(graph.status, "partial");
    }, { "inventory/Api.java": source });
});
test("重复 handler、错误环境、不同方法和缺 basePath 不误连", async () => {
  await fixture(async (f) => { const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 0); assert.ok(graph.http!.unresolved.some(item => item.reason === "provider-ambiguous")); }, { "inventory/Another.java": provider.replace('class Api', 'class Another') });
  await fixture(async (f) => { f.cfg.contracts!.clients[0]!.environment = "other"; assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0); });
  await fixture(async (f) => { delete f.cfg.contracts!.services[0]!.basePath; assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0); });
  await fixture(async (f) => { assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0); }, { "inventory/Api.java": provider.replaceAll('GetMapping', 'PostMapping') });
});
test("Feign URL、缺映射、重复映射及未绑定 symbol 不能升级为静态连接", async () => {
  await fixture(async (f) => { assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0); }, { "orders/InventoryClient.java": client.replace('name="inventory"', 'name="inventory",url="https://example.invalid"') });
  for (const mutation of [(cfg: ProjectConfig) => cfg.contracts!.clients.splice(0), (cfg: ProjectConfig) => cfg.contracts!.clients.push({ ...cfg.contracts!.clients[0]! }),
    (cfg: ProjectConfig) => { cfg.contracts!.clients[0]!.symbol = "orders.Missing"; }])
    await fixture(async (f) => { mutation(f.cfg); const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 0); assert.equal(graph.status, "partial"); });
});
test("HTTP 缓存路径和关系篡改无法从事实重算，业务静态块不执行", async () => fixture(async (f) => {
  const marker = path.join(f.base, "must-not-run.txt"), source = provider.replace('public class Api {', `public class Api { static { try { java.nio.file.Files.writeString(java.nio.file.Path.of(${JSON.stringify(marker)}), "bad"); } catch(Exception e) {} }`);
  fs.writeFileSync(path.join(f.cfg.root, "inventory/Api.java"), source);
  f.index = await buildProjectIndex(f.cfg);
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(fs.existsSync(marker), false);
  const input = contractInput(f.index, f.cfg), bad = structuredClone(graph);
  bad.http!.endpoints[0]!.path = "/forged";
  assert.throws(() => parseStoredContractGraph(bad, input, f.index));
  const changed = structuredClone(graph);
  changed.http!.relations[0]!.provider = changed.http!.relations[0]!.client;
  assert.throws(() => parseStoredContractGraph(changed, input, f.index));
}));
test("Java 工具缺失、语法错误、预算及服务重叠进入覆盖", async () => {
  await fixture(async (f) => { f.cfg.contracts!.java = { javaExe: path.join(f.base, "no-java"), languageLevel: "17" }; const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.status, "partial"); assert.ok(graph.http!.coverage.every(row => row.status === "tool-unavailable")); });
  await fixture(async (f) => { const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.status, "partial"); assert.equal(graph.http!.relations.length, 0); }, { "inventory/Api.java": provider.slice(0, -5) });
  await fixture(async (f) => { f.cfg.contracts!.maxNodes = 1; assert.equal((await buildContracts(f.cfg)).graph.status, "partial"); });
  await fixture(async (f) => { f.cfg.contracts!.services[1]!.roots.push("root/inventory"); const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 0); assert.ok(graph.http!.coverage.some(row => row.status === "service-ambiguous")); });
});
test("HTTP v2 随 authority 备份恢复，scope 过滤不会泄露另一侧事实", async () => fixture(async (f) => {
  await buildContracts(f.cfg);
  const scoped = (await inspectContracts(f.cfg, "orders")).graph!;
  assert.ok(scoped.http!.facts.every(item => item.serviceId === "orders"));
  assert.equal(scoped.http!.relations.length, 0);
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const p = planProjectBackup({ config, kind: "authority", output: path.join(f.base, "backup-plan") }), b = await runProjectBackup({ plan: p.directory, expectedHash: p.planHash, output: path.join(f.base, "backup") });
  assert.equal(inspectProjectBackup(b.directory).status, "complete");
  const rp = planProjectRestore({ backup: b.directory, output: path.join(f.base, "restore-plan") }), restored = await runProjectRestore({ plan: rp.directory, expectedHash: rp.planHash, output: path.join(f.base, "restored") });
  assert.equal((await inspectContracts({ ...f.cfg, output: restored.directory })).graph!.http!.relations.length, 1);
}));
test("方法数组和类路径笛卡尔积有界，重载来源独立，字符串 GET 不冒充枚举", async () => {
  await fixture(async (f) => { const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 1); assert.equal(graph.http!.endpoints.filter(row => row.direction === "provider").length, 4); }, { "inventory/Api.java": provider.replace('"/api"', '{"/api","/v2"}').replace('import org.springframework.web.bind.annotation.GetMapping;', 'import org.springframework.web.bind.annotation.RequestMethod;').replace('@GetMapping("/items/{sku}")', '@RequestMapping(path="/items/{sku}",method={RequestMethod.GET,RequestMethod.POST})') });
  await fixture(async (f) => { const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 0); assert.ok(graph.http!.endpoints.some(row => row.gaps.includes("http-method-enum-not-proven"))); }, { "inventory/Api.java": provider.replace('@GetMapping("/items/{sku}")', '@RequestMapping(path="/items/{sku}",method="GET")') });
});
test("组合注解、泛型与嵌套类保持缺口，不把未覆盖候选当成不存在", async () => {
  for (const source of [provider.replace('public class Api {', 'public class Api<T> {'),
    provider.replace('public String item', 'public <T> String item'),
    provider + ' @com.example.CustomController class Hidden { @com.example.CustomRoute public String hidden(){return "x";} }',
    provider.replace('@GetMapping("/items/{sku}")', '@GetMapping("/items/{sku}") @com.example.ConditionalRoute')])
    await fixture(async (f) => {
      const graph = (await buildContracts(f.cfg)).graph;
      assert.equal(graph.http!.relations.length, 0);
      assert.equal(graph.status, "partial");
    }, { "inventory/Api.java": source });
});
test("Feign 名称别名冲突、数组属性、静态 import 歧义和尾斜杠不能误连", async () => {
  for (const source of [client.replace('name="inventory"', 'name="inventory",value="other"'), client.replace('path="/api"', 'path={"/api"}'), client.replace('"/items/{id}"', '"/items/{id}/"')])
    await fixture(async (f) => {
      assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0);
    }, { "orders/InventoryClient.java": source });
  await fixture(async (f) => { assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 0); }, { "inventory/Api.java": provider.replace('import org.springframework.web.bind.annotation.GetMapping;', 'import static org.springframework.web.bind.annotation.RequestMethod.GET; import static other.Method.GET;').replace('@GetMapping("/items/{sku}")', '@RequestMapping(path="/items/{sku}",method=GET)') });
});
test("Java 取消和超时留痕，运行中源码变化拒绝发布，缺客户端输入保留未绑定", async () => {
  await fixture(async (f) => {
    const controller = new AbortController();
    await assert.rejects(() => buildContracts(f.cfg, { signal: controller.signal, beforeJava: () => controller.abort() }));
    assert.equal(fs.existsSync(path.join(f.cfg.output, "contracts/last-attempt.json")), false);
    const before = snapshot(f.cfg.output);
    await assert.rejects(() => withCancellation(controller.signal, () => buildContracts(f.cfg)));
    assert.deepEqual(snapshot(f.cfg.output), before);
  });
  await fixture(async (f) => { const graph = (await buildContracts(f.cfg, { javaTimeoutMs: 1 })).graph; assert.equal(graph.status, "partial"); assert.ok(graph.http!.coverage.every(row => row.status === "timeout")); });
  await fixture(async (f) => { await assert.rejects(() => buildContracts(f.cfg, { beforePublish: () => fs.appendFileSync(path.join(f.cfg.root, "inventory/Api.java"), " ") }), /变化/); assert.equal((await inspectContracts(f.cfg)).status, "stale"); });
  await fixture(async (f) => { f.cfg.contracts!.maxFiles = 1; const graph = (await buildContracts(f.cfg)).graph; assert.equal(graph.http!.relations.length, 0); assert.ok(graph.http!.limitations.some(row => row.startsWith("client-symbol-not-bound:"))); });
});
test("实际 CLI 在无模型/无 Spring 依赖下输出带假设的静态连接，显式范围约束保持", async () => fixture(async (f) => {
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const built = await runExpect(process.execPath, [path.join(__dirname, "cli.js"), "contract-build", "--config", config], [0], { timeoutMs: 30000, maxBuffer: 1000000 });
  const graph = JSON.parse(built.stdout).graph;
  assert.equal(graph.http.relations.length, 1);
  assert.ok(graph.http.relations[0].assumptions.includes("classpath-and-runtime-not-verified"));
  const checked = await runExpect(process.execPath, [path.join(__dirname, "cli.js"), "contract-inspect", "--config", config], [0], { timeoutMs: 30000, maxBuffer: 1000000 });
  assert.equal(JSON.parse(checked.stdout).status, "current");
}));
test("索引遗漏与未解析候选参与唯一性判断；完整源码和既有回归不被自动补读", async () => fixture(async (f) => {
  fs.writeFileSync(path.join(f.cfg.root, "inventory/Huge.java"), "//" + "x".repeat(400000));
  f.index = await buildProjectIndex(f.cfg);
  assert.ok(f.index.omissions.some(row => row.path.endsWith("Huge.java")));
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.http!.relations.length, 0);
  assert.ok(graph.http!.coverage.some(row => row.fileId.endsWith("Huge.java") && row.status === "missing"));
}));
test("规格与 Java 共用操作/关系预算，混合 v1 历史和 v2 当前结果都可备份", async () => fixture(async (f) => {
  fs.writeFileSync(path.join(f.cfg.root, "inventory/openapi.json"), JSON.stringify({ openapi: "3.1.0", info: { title: "test", version: "1" }, paths: { "/x": { get: { responses: { "204": { description: "empty" } } } } } }));
  f.index = await buildProjectIndex(f.cfg);
  f.cfg.contracts!.specs = [{ serviceId: "inventory", fileId: "root/inventory/openapi.json", format: "openapi", role: "api" }];
  const original = structuredClone(f.cfg.contracts!);
  f.cfg.contracts!.services.forEach(row => row.adapters = []);
  f.cfg.contracts!.clients = [];
  const first = await buildContracts(f.cfg);
  assert.equal(first.graph.version, 1);
  f.cfg.contracts = original;
  f.cfg.contracts.maxOperations = 2;
  const second = await buildContracts(f.cfg);
  assert.equal(second.graph.version, 2);
  assert.ok(second.graph.operations.length + second.graph.http!.endpoints.length <= 2);
  assert.equal(second.graph.status, "partial");
  assert.equal(inspectProjectStorage(f.cfg).status, "complete");
  const config = path.join(f.base, "config.json");
  fs.writeFileSync(config, JSON.stringify(f.cfg));
  const plan = planProjectBackup({ config, kind: "full-output", output: path.join(f.base, "mixed-plan") });
  const backup = await runProjectBackup({ plan: plan.directory, expectedHash: plan.planHash, output: path.join(f.base, "mixed-backup") });
  assert.equal(inspectProjectBackup(backup.directory).status, "complete");
}));
test("多仓库同名 package 隔离事实，显式服务映射后才可连接", async () => fixture(async (f) => {
  const git = new Git("git", 30000);
  for (const repository of ["inventory", "orders"])
    await git.raw(path.join(f.cfg.root, repository), ["init", "--quiet"]);
  f.cfg.contracts!.services[0]!.roots = ["inventory"];
  f.cfg.contracts!.services[1]!.roots = ["orders"];
  f.index = await buildProjectIndex(f.cfg);
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.http!.relations.length, 1);
  assert.deepEqual(graph.http!.facts.map(row => row.repository), ["inventory", "orders"]);
  assert.ok(graph.http!.facts.every(row => row.files.every(file => file.fileId.startsWith(row.repository + "/"))));
}));
test("Java 完整负载保存后取消不发布当前指针，失败可检查并进入备份保护", async () => fixture(async (f) => {
  const controller = new AbortController();
  await assert.rejects(() => buildContracts(f.cfg, { signal: controller.signal, afterSave: () => controller.abort() }));
  const state = await inspectContracts(f.cfg);
  assert.equal(state.status, "not-built");
  assert.ok(state.attempts!.some(row => row.status === "interrupted"));
  assert.equal(inspectProjectStorage(f.cfg).status, "complete");
  assert.equal((await buildContracts(f.cfg)).graph.http!.relations.length, 1);
}));
test("同服务跨仓库重复客户端 symbol 不因方法签名不同获得唯一资格", async () => fixture(async (f) => {
  const git = new Git("git", 30000), third = path.join(f.cfg.root, "extra");
  fs.mkdirSync(third);
  fs.writeFileSync(path.join(third, "InventoryClient.java"), client.replace('String item(String id)', 'String item(int id)'));
  for (const repository of ["inventory", "orders", "extra"])
    await git.raw(path.join(f.cfg.root, repository), ["init", "--quiet"]);
  f.cfg.contracts!.services[0]!.roots = ["inventory"];
  f.cfg.contracts!.services[1]!.roots = ["orders", "extra"];
  f.index = await buildProjectIndex(f.cfg);
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.http!.relations.length, 0);
  assert.ok(graph.http!.endpoints.filter(item => item.direction === "client").every(item => item.gaps.includes("type-symbol-ambiguous")));
}));
test("客户端服务遗漏同样阻断资格，配置 Java 路径相对配置目录且未知脚本拒绝", async () => fixture(async (f) => {
  fs.writeFileSync(path.join(f.cfg.root, "orders/Hidden.java"), "//" + "x".repeat(400000));
  f.index = await buildProjectIndex(f.cfg);
  const graph = (await buildContracts(f.cfg)).graph;
  assert.equal(graph.http!.relations.length, 0);
  assert.ok(graph.http!.unresolved.some(row => row.reason === "client-coverage-incomplete"));
  const checked = parseProjectConfig({ root: f.cfg.root, output: f.cfg.output, contracts: { ...f.cfg.contracts, java: { javaExe: "./bin/java", languageLevel: "17" } } }, f.base);
  assert.equal(checked.contracts!.java!.javaExe, path.join(f.base, "bin/java"));
  for (const java of [null, { javaExe: "evil.cmd" }, { classpath: "." }])
    assert.throws(() => parseProjectConfig({ root: f.cfg.root, output: f.cfg.output, contracts: { ...f.cfg.contracts, java } }));
}));

test("嵌套注解数组不能展平为有效路径或 HTTP 枚举",async()=>{
  for(const source of [
    provider.replace('@GetMapping("/items/{sku}")','@GetMapping({{"/items/{sku}"}})'),
    provider.replace('import org.springframework.web.bind.annotation.GetMapping;','import org.springframework.web.bind.annotation.RequestMethod;').replace('@GetMapping("/items/{sku}")','@RequestMapping(path="/items/{sku}",method={{RequestMethod.GET}})')
  ])await fixture(async f=>{
    const graph=(await buildContracts(f.cfg)).graph;assert.equal(graph.http!.relations.length,0);
    assert.ok(graph.http!.endpoints.some(row=>row.gaps.includes("nested-annotation-array-unsupported")));
  },{"inventory/Api.java":source});
  await fixture(async f=>{
    const graph=(await buildContracts(f.cfg)).graph;assert.equal(graph.http!.relations.length,0);assert.equal(graph.status,"partial");
  },{"inventory/Api.java":provider.replace('@GetMapping("/items/{sku}")','@GetMapping(new String[]{"/items/{sku}"})')});
});
