/**
 * Go固定助手构建/核验。只编译应用自带main.go，普通index/graph不调用go build或下载依赖。
 * Java对照：受控构建器与制品Repository分离；manifest绑定源码、编译器身份和实际二进制。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runExpect } from "../exec";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { semanticEnvironment } from "./semantic-tools";
const root = path.resolve(__dirname, "../..");
const executableName = () => process.platform === "win32" ? "go-semantic.exe" : "go-semantic";
/** main_test.go只用于开发验收，不编入发行助手；实际生产源码发生变化使旧安装明确失效。 */
export function goHelperSources() {
    const directory = path.join(root, "parsers/go"), source = readCacheFile(directory, "main.go", 1000000);
    if (fs.lstatSync(safeJoin(directory, "main.go")).nlink !== 1) throw new Error("go-helper-source-alias");
    return { file: safeJoin(directory, "main.go"), hash: hash(JSON.stringify(["go-helper-v1", source.hash])), sourceHash: source.hash };
}
export const defaultGoHelperDirectory = () => path.join(root, "dist/parsers/go", goHelperSources().hash);
export function inspectGoHelper(directory = defaultGoHelperDirectory()) {
    assertCacheRoot(directory);
    const manifest = readCacheFile(directory, "manifest.json", 16000), raw: unknown = JSON.parse(manifest.bytes.toString("utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("go-helper-manifest-invalid");
    const v = raw as Record<string, unknown>;
    if (Object.keys(v).sort().join(",") !== "binaryHash,binaryName,buildVersion,platform,sourceHash,version" || v.version !== 1 || v.sourceHash !== goHelperSources().hash || v.platform !== `${process.platform}/${process.arch}` || v.binaryName !== executableName() || typeof v.buildVersion !== "string" || !/^go1\.(22|23)\.\d+$/.test(v.buildVersion) || typeof v.binaryHash !== "string" || !/^[a-f0-9]{64}$/.test(v.binaryHash)) throw new Error("go-helper-stale-or-platform");
    const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.length !== 2 || entries.some(e => !e.isFile() || !["manifest.json", executableName()].includes(e.name))) throw new Error("go-helper-unregistered-files");
    const binary = readCacheFile(directory, executableName(), 32000000);
    if (binary.hash !== v.binaryHash || ["manifest.json", executableName()].some(f => fs.lstatSync(safeJoin(directory, f)).nlink !== 1)) throw new Error("go-helper-binary-changed");
    return { directory: path.resolve(directory), file: safeJoin(directory, executableName()), helperHash: manifest.hash, runtimeVersion: v.buildVersion };
}
/** 明确构建；只复制已核验源码到新临时目录，不把项目工作目录或Go全局环境传给编译器。 */
export async function buildGoHelper(options: { go?: string; output?: string } = {}) {
    const sources = goHelperSources(), output = path.resolve(options.output ?? defaultGoHelperDirectory()), go = options.go ?? "go";
    if (!go.trim() || /[\x00\r\n]/.test(go) || /\.(cmd|bat)$/i.test(go)) throw new Error("go-helper-native-tool-required");
    assertCacheRoot(output); if (fs.existsSync(output)) return inspectGoHelper(output);
    fs.mkdirSync(output, { recursive: true });
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "gitpull-go-build-"));
    const env = { ...semanticEnvironment(temporary), GO111MODULE: "off", GOTOOLCHAIN: "local", GOENV: "off", GOWORK: "off", GOPROXY: "off", GOSUMDB: "off", CGO_ENABLED: "0", GOCACHE: path.join(temporary, "cache"), GOMAXPROCS: "2" };
    const version = await runExpect(go, ["version"], [0], { cwd: temporary, env, envMode: "replace", timeoutMs: 10000, maxBuffer: 16000 });
    const match = /^go version (go1\.(?:22|23)\.\d+) [a-z0-9]+\/[a-z0-9]+\s*$/.exec(version.stdout);
    if (!match) throw new Error("go-helper-compiler-version-unverified");
    fs.copyFileSync(sources.file, path.join(temporary, "main.go"));
    const binaryName = executableName();
    await runExpect(go, ["build", "-p=1", "-trimpath", "-buildvcs=false", "-o", safeJoin(output, binaryName), "main.go"], [0], { cwd: temporary, env, envMode: "replace", timeoutMs: 240000, maxBuffer: 64000, maxStderrBytes: 64000 });
    if (goHelperSources().hash !== sources.hash || hash(fs.readFileSync(path.join(temporary, "main.go"))) !== sources.sourceHash) throw new Error("go-helper-source-changed-during-build");
    const binary = readCacheFile(output, binaryName, 32000000);
    fs.writeFileSync(safeJoin(output, "manifest.json"), JSON.stringify({ version: 1, sourceHash: sources.hash, binaryName, binaryHash: binary.hash, buildVersion: match[1], platform: `${process.platform}/${process.arch}` }, null, 2) + "\n", { flag: "wx" });
    // 临时Go缓存保留，不递归删除无法逐项证明归属的文件；它不进入发行或业务项目。
    return inspectGoHelper(output);
}
if (require.main === module) {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== "--go")) { process.stderr.write("用法：build:parser-go [--go 原生Go可执行文件]\n"); process.exitCode = 2; }
    else buildGoHelper({ go: args[1] }).then(r => process.stdout.write(JSON.stringify(r) + "\n")).catch(() => { process.stderr.write("Go助手构建失败；只支持已验收1.22/1.23工具，失败目录保留。\n"); process.exitCode = 2; });
}
