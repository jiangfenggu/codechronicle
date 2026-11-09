/**
 * 内部源码交付包：只复制应用固定白名单，清单最后发布。不会复制 node_modules、业务配置或 .local 记录。
 * Java 类比：一个 bounded Repository 加独立制品构建器，产物可审查，但不自动安装、发布或连接服务。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as ts from "typescript";
import { hash, isWithin, relativePath, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertBenchmarkInventory, benchmarkInventory, benchmarkOrder, writeBenchmarkFile } from "./memory-benchmark-storage";
import type { ReleaseManifest } from "./release-types";
import { inspectWebBuild, webBuildInputs, webAssetName } from "./web-assets";

const APPLICATION_ROOT = path.resolve(__dirname, "../..");
const MAX_RELEASE_BYTES = 32000000;
const MAX_RELEASE_ENTRIES = 4096;
const FIXED = ["package.json", "package-lock.json", "tsconfig.json", "README.md", "README.zh-CN.md", "THIRD-PARTY-NOTICES.md", "licenses/protobufjs-8.8.1.txt", "licenses/long-5.3.2.txt",
  "scripts/test-web-generation-jobs.cjs",
  "licenses/react-19.3.1.txt","licenses/react-dom-19.3.1.txt","licenses/scheduler-0.28.0.txt","licenses/vite-8.3.6.txt","licenses/rolldown-1.2.16.txt","licenses/rolldown-third-party.txt","licenses/types-react-19.3.0.txt","licenses/types-react-dom-19.3.0.txt","licenses/csstype-3.2.3.txt",
  "licenses/playwright-1.65.0.txt","licenses/playwright-core-1.65.0.txt",
  "web/tsconfig.json","web/index.html","scripts/build-web.mjs","scripts/test-web.cjs","scripts/test-web-jobs.cjs","scripts/test-web-review.cjs","scripts/test-web-memory-v3.cjs","scripts/test-web-generated-candidate.cjs","scripts/test-web-workflow.cjs","scripts/test-web-candidate-commands.cjs","scripts/test-web-maintenance.cjs","scripts/test-web-cache.cjs","scripts/test-web-evolution.cjs","scripts/test-web-evolution-governance.cjs","scripts/test-web-relations.cjs","scripts/test-web-terms.cjs","scripts/test-web-term-review.cjs","scripts/test-web-semantic-memory.cjs","scripts/test-web-commit-triggers.cjs","scripts/web-fixture.cjs","web-dist/manifest.json"];
const REQUIRED_RUNTIME = ["dist/project/cli.js", "dist/project/memory-benchmark-cli.js", "dist/project/memory-evaluation-cli.js",
  "policies/retrieval.md", "policies/review.md", "parsers/python/semantic_helper.py",
  ...["Analyzer", "ContractAnalyzer", "Json", "Main"].map(name => `parsers/java/codechronicle/semantic/${name}.java`)];
/** v3新增文件单独要求，旧v1/v2包不能因当时尚不存在的消息脚本而被拒绝读取。 */
const MESSAGE_RELEASE_FILES = ["scripts/test-web-contract-messages.cjs", "parsers/java/codechronicle/semantic/MessageScanner.java"];

/** 白名单是相对文件名规则，永不采用 ignore 反向推断“剩下的都可以发布”。 */
function releaseAllowed(relative: string): boolean {
  return FIXED.includes(relative) || MESSAGE_RELEASE_FILES.includes(relative) || /^policies\/[a-z-]+\.md$/.test(relative) ||
    /^web\/src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.(?:ts|tsx|css)$/.test(relative) ||
    relative.startsWith("web-dist/")&&webAssetName(relative.slice("web-dist/".length)) ||
    /^(?:project\.)?config(?:\.[a-z-]+)?\.example\.json$/.test(relative) ||
    /^src\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.ts$/.test(relative) ||
    /^dist\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_.-]+\.js(?:\.map)?$/.test(relative) ||
    /^parsers\/java\/codechronicle\/semantic\/(?:Analyzer|ContractAnalyzer|MessageScanner|Json|Main)\.java$/.test(relative) ||
    relative === "parsers/python/semantic_helper.py" || /^parsers\/go\/(main|main_test)\.go$/.test(relative);
}

/** 逐目录项枚举应用源码，避免遍历运行日志与工具 class 缓存；输入文件本身仍需校验类型和摘要。 */
function applicationFiles(): string[] {
  const result = [...FIXED, ...MESSAGE_RELEASE_FILES];
  let visited = 0;
  for (const entry of fs.readdirSync(APPLICATION_ROOT, { withFileTypes: true })) {
    if (entry.isFile() && /^(?:project\.)?config(?:\.[a-z-]+)?\.example\.json$/.test(entry.name)) result.push(entry.name);
  }
  for (const folder of ["src", "dist", "policies", "parsers/java", "parsers/python","parsers/go","web/src","web-dist"]) {
    const pending = [folder];
    while (pending.length) {
      const parent = pending.pop()!, full = safeJoin(APPLICATION_ROOT, parent);
      const handle = fs.opendirSync(full);
      try {
        for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) {
          if (++visited > MAX_RELEASE_ENTRIES) throw new Error("交付包文件数超出预算");
          const relative = `${parent}/${entry.name}`;
          if (entry.isSymbolicLink()) throw new Error("交付包不接受源码或构建链接");
          if (entry.isDirectory()) {
            if (relative === "dist/parsers" || entry.name === "__pycache__") continue;
            pending.push(relative);
          } else if (entry.isFile() && releaseAllowed(relative)) result.push(relative);
          else if (!entry.isFile()) throw new Error("交付输入不是普通文件");
        }
      } finally { handle.closeSync(); }
    }
  }
  return [...new Set(result)].sort(benchmarkOrder);
}

/**
 * 检查典型真实凭证形态；测试里的假 token 不凭命名就当作凭证。
 * 这只是固定扫描规则，不能替代发布前的人工资料核对，包默认仍为内部候选。
 */
function inspectReleaseText(relative: string, bytes: Buffer): void {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(text) || /\bAKIA[A-Z0-9]{16}\b/.test(text) ||
    /\bgh[pousr]_[A-Za-z0-9]{30,}\b/.test(text)) throw new Error(`交付输入命中凭证扫描规则：${relative}`);
  if (relative.endsWith(".example.json")) {
    const visit = (value: unknown, depth: number): void => {
      if (depth > 32) throw new Error("交付示例配置嵌套超限");
      if (Array.isArray(value)) { value.forEach(item => visit(item, depth + 1)); return; }
      if (!value || typeof value !== "object") return;
      for (const [key, item] of Object.entries(value)) {
        if (/^(apiKey|token|password|authorization|secret)$/i.test(key) && item) throw new Error(`交付配置不得含凭证值：${relative}`);
        visit(item, depth + 1);
      }
    };
    visit(JSON.parse(text), 0);
  }
}

/** 独立用 TypeScript 编译器在内存生成当前源码产物，拒绝 stale dist 混入交付清单。 */
function verifyCompiledSources(files: Map<string, Buffer>): void {
  const configPath = path.join(APPLICATION_ROOT, "tsconfig.json");
  const raw = ts.readConfigFile(configPath, ts.sys.readFile);
  if (raw.error) throw new Error("交付 TypeScript 配置读取失败");
  const config = ts.parseJsonConfigFileContent(raw.config, ts.sys, APPLICATION_ROOT);
  if (config.errors.length) throw new Error("交付 TypeScript 配置无效");
  const program = ts.createProgram(config.fileNames, config.options);
  if (ts.getPreEmitDiagnostics(program).some(item => item.category === ts.DiagnosticCategory.Error)) throw new Error("交付源码类型检查失败");
  const emitted = new Set<string>();
  const result = program.emit(undefined, (fileName, text, bom) => {
    const relative = path.relative(APPLICATION_ROOT, fileName).replace(/\\/g, "/");
    relativePath(relative);
    const expected = files.get(relative);
    if (!expected || !expected.equals(Buffer.from((bom ? "\uFEFF" : "") + text))) throw new Error("交付构建产物与当前源码不一致，请重新 build");
    emitted.add(relative);
  });
  if (result.emitSkipped || [...files.keys()].some(name => name.startsWith("dist/") && !emitted.has(name))) throw new Error("交付包含过期或未生成的构建文件");
}

/**
 * 在明确的新目录准备内部源码交付包，不修改版本号、不安装依赖、不上传。
 * @param output 不存在的目录，不能包含应用根或落入 src/dist/parsers/policies/node_modules。
 * @returns 包清单的原字节摘要，可独立用于 release-check。
 * @throws 源码变化、旧构建、文件边界／容量或凭证规则失败时停止；未完成目录保留。
 */
export function prepareInternalRelease(output: string) {
  const directory = path.resolve(output); assertCacheRoot(directory);
  if (fs.existsSync(directory) || isWithin(directory, APPLICATION_ROOT) ||
    ["src", "dist", "parsers", "policies", "node_modules", ".git"].some(folder => isWithin(path.join(APPLICATION_ROOT, folder), directory))) throw new Error("交付输出必须是独立新目录，不能覆盖程序或源码目录");
  const files = new Map<string, Buffer>(); let bytes = 0;
  const names = applicationFiles();
  for (const relative of names) {
    const data = readCacheFile(APPLICATION_ROOT, relative, Math.min(8000000, MAX_RELEASE_BYTES - bytes));
    if (fs.lstatSync(safeJoin(APPLICATION_ROOT, relative)).nlink !== 1) throw new Error("交付输入存在硬链接别名");
    inspectReleaseText(relative, data.bytes); files.set(relative, data.bytes); bytes += data.bytes.length;
  }
  const pkg = JSON.parse(files.get("package.json")!.toString("utf8")) as { name: string; version: string; private: boolean };
  if (pkg.name !== "gitpull" || !/^\d+\.\d+\.\d+$/.test(pkg.version) || pkg.private !== true) throw new Error("内部发行身份或 private 标记无效");
  verifyCompiledSources(files);
  // 浏览器代码由 Vite 生成，不能用后端 tsc 检查代替。核对构建记录的完整输入/输出字节。
  const web=inspectWebBuild(path.join(APPLICATION_ROOT,"web-dist"));
  if(JSON.stringify(web.inputs)!==JSON.stringify(webBuildInputs(APPLICATION_ROOT)))throw new Error("Web 构建输入已变化，请重新 build");
  const entries = [...files].map(([relative, body]) => ({ path: relative, sha256: hash(body), bytes: body.length }));
  const sourceHash = hash(JSON.stringify(entries.filter(file => !file.path.startsWith("dist/"))));
  const manifest: ReleaseManifest = { version: 3, kind: "internal-source-release", application: { name: pkg.name, version: pkg.version, private: true },
    createdAt: new Date().toISOString(), sourceState: "working-tree", nodeVersion: process.version, platform: process.platform, architecture: process.arch,
    lockHash: hash(files.get("package-lock.json")!), sourceHash, files: entries,
    distribution: { dependencies: "npm-ci-required", javaHelper: "explicit-build-required", pythonHelper: "included-source-runtime-required", goHelper: "explicit-build-required", publicRelease: "not-authorized" } };
  fs.mkdirSync(directory, { recursive: true });
  for (const [relative, body] of files) writeBenchmarkFile(directory, relative, body);
  if (JSON.stringify(applicationFiles()) !== JSON.stringify(names)) throw new Error("交付期间应用文件集合改变");
  for (const item of entries) if (readCacheFile(APPLICATION_ROOT, item.path, item.bytes).hash !== item.sha256) throw new Error("交付期间源码或构建发生变化");
  writeBenchmarkFile(directory, "release-manifest.json", JSON.stringify(manifest, null, 2) + "\n");
  return inspectInternalRelease(directory);
}

/**
 * 对交付包做纯文件一致性检查。不执行包中的 JS/脚本、不访问 npm，也不要求原开发目录仍存在。
 * @param directory 交付根目录。
 * @param expectedHash 可选包外保存的 manifest SHA-256。
 * @returns 元数据和文件数，不回显源码、配置内容或供应商端点。
 */
export function inspectInternalRelease(directory: string, expectedHash?: string) {
  const root = path.resolve(directory), inventory = benchmarkInventory(root, MAX_RELEASE_ENTRIES);
  const file = readCacheFile(root, "release-manifest.json", 2000000);
  if (expectedHash !== undefined && (!/^[a-f0-9]{64}$/.test(expectedHash) || file.hash !== expectedHash)) throw new Error("交付清单摘要不匹配");
  const manifest = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(file.bytes)) as ReleaseManifest;
  if (!manifest || Object.keys(manifest).sort().join(",") !== "application,architecture,createdAt,distribution,files,kind,lockHash,nodeVersion,platform,sourceHash,sourceState,version" ||
    ![1, 2, 3].includes(manifest.version) || manifest.kind !== "internal-source-release" || manifest.sourceState !== "working-tree" || manifest.application?.private !== true ||
    manifest.application.name !== "gitpull" || Object.keys(manifest.application).sort().join(",") !== "name,private,version" ||
    !/^\d+\.\d+\.\d+$/.test(manifest.application.version) || typeof manifest.createdAt !== "string" || !Number.isFinite(Date.parse(manifest.createdAt)) ||
    typeof manifest.nodeVersion !== "string" || !/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(manifest.nodeVersion) ||
    !["win32", "linux", "darwin"].includes(manifest.platform) || !["x64", "arm64", "ia32", "arm", "ppc64", "s390x", "riscv64"].includes(manifest.architecture) ||
    !/^[a-f0-9]{64}$/.test(manifest.sourceHash) || !/^[a-f0-9]{64}$/.test(manifest.lockHash) ||
    !Array.isArray(manifest.files) || manifest.files.length > MAX_RELEASE_ENTRIES ||
    !manifest.distribution || Object.keys(manifest.distribution).sort().join(",") !== (manifest.version >= 2 ? "dependencies,goHelper,javaHelper,publicRelease,pythonHelper" : "dependencies,javaHelper,publicRelease,pythonHelper") ||
    manifest.distribution.dependencies !== "npm-ci-required" || manifest.distribution.javaHelper !== "explicit-build-required" ||
    manifest.distribution.pythonHelper !== "included-source-runtime-required" || manifest.version >= 2 && manifest.distribution.goHelper !== "explicit-build-required" || manifest.distribution.publicRelease !== "not-authorized") throw new Error("交付清单格式无效");
  let bytes = 0; const names = new Set<string>();
  for (const item of manifest.files) {
    if (!item || Object.keys(item).sort().join(",") !== "bytes,path,sha256" || typeof item.path !== "string" || !releaseAllowed(item.path) || names.has(item.path) ||
      !Number.isSafeInteger(item.bytes) || item.bytes < 0 || !/^[a-f0-9]{64}$/.test(item.sha256)) throw new Error("交付文件清单无效");
    names.add(item.path);
    const actual = readCacheFile(root, item.path, Math.min(item.bytes, MAX_RELEASE_BYTES - bytes)); bytes += actual.bytes.length;
    if (actual.hash !== item.sha256 || actual.bytes.length !== item.bytes) throw new Error("交付文件摘要或字节数不符");
    inspectReleaseText(item.path, actual.bytes);
  }
  assertBenchmarkInventory(inventory, ["release-manifest.json", ...names]);
  if ([...FIXED, ...REQUIRED_RUNTIME, ...(manifest.version >= 3 ? MESSAGE_RELEASE_FILES : []), ...(manifest.version >= 2 ? ["parsers/go/main.go", "parsers/go/main_test.go", "dist/project/go-tools.js"] : [])].some(name => !names.has(name)) ||
    manifest.files.some(file => file.path.startsWith("src/") && !names.has(file.path.replace(/^src\//, "dist/").replace(/\.ts$/, ".js"))) ||
    hash(JSON.stringify(manifest.files.filter(file => !file.path.startsWith("dist/")))) !== manifest.sourceHash ||
    readCacheFile(root, "package-lock.json", 8000000).hash !== manifest.lockHash) throw new Error("交付包集合或来源摘要不符");
  const packageValue = JSON.parse(readCacheFile(root, "package.json", 1000000).bytes.toString("utf8"));
  const web=inspectWebBuild(path.join(root,"web-dist"));
  if(JSON.stringify(web.inputs)!==JSON.stringify(webBuildInputs(root)))throw new Error("交付 Web 来源或构建不一致");
  if (packageValue.name !== manifest.application.name || packageValue.version !== manifest.application.version || packageValue.private !== true) throw new Error("交付版本身份不符");
  return { directory: root, status: "verified" as const, manifestHash: file.hash, sourceHash: manifest.sourceHash,
    application: manifest.application, files: names.size, bytes, distribution: manifest.distribution,
    validation: "file-integrity-only-target-installation-not-run" as const };
}
