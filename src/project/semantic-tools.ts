/**
 * 固定 Java 助手的构建与安装检查。编译的是本工具随附的助手，不是使用者的业务源码。
 * 构建由显式命令触发，普通 graph/index 不会下载依赖或临时编译助手。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { runExpect } from "../exec";
import { hash, safeJoin } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";

const TOOL_ROOT = path.resolve(__dirname, "../..");
const SOURCES = ["Analyzer.java", "ContractAnalyzer.java", "MessageScanner.java", "Json.java", "Main.java"];
const PACKAGE = "codechronicle/semantic";

/** Python 固定助手无需编译；读取器只接受应用随附的普通源码文件。 */
export function pythonHelperSource() {
  const root = path.join(TOOL_ROOT, "parsers/python"), relative = "semantic_helper.py";
  const result = readCacheFile(root, relative, 1000000);
  const file = safeJoin(root, relative);
  if (fs.lstatSync(file).nlink !== 1) throw new Error("Python 助手源码存在硬链接别名");
  return { file, hash: result.hash };
}

/**
 * 最小环境阻断 JAVA_TOOL_OPTIONS、CLASSPATH 等隐式注入；不修改父进程环境。
 * @param temporary 本次工具专属工作目录。
 * @returns 子进程替换环境，类似 Java ProcessBuilder.environment().clear() 后的白名单。
 */
export function semanticEnvironment(temporary: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "Path", "SystemRoot", "WINDIR", "PATHEXT", "LANG", "LC_ALL"]) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  env.TMP = temporary; env.TEMP = temporary; env.TMPDIR = temporary;
  return env;
}

/** 固定源文件摘要用于选择安装目录，源文件改变不会误用先前编译的 class。 */
export function javaHelperSources() {
  const root = path.join(TOOL_ROOT, "parsers/java", PACKAGE);
  const files = SOURCES.map(name => ({ name, file: safeJoin(root, name), sha256: readCacheFile(root, name, 1000000).hash }));
  return { files, hash: hash(JSON.stringify(["java-helper-package-v2", files.map(({ name, sha256 }) => [name, sha256])])) };
}

/** 默认安装目录含源摘要；旧构建保留，新版本显式编译到新目录。 */
export function defaultJavaHelperDirectory(): string {
  return path.join(TOOL_ROOT, "dist/parsers/java", javaHelperSources().hash);
}

/**
 * 核对固定 class 清单、文件边界与摘要。此检查只读，不启动 Java。
 * @param directory 预先构建的助手目录。
 * @returns 当前助手完整摘要及可传给 Java 的 classpath。
 * @throws 未构建、过期、额外 class、别名或缺少入口时拒绝。
 */
export function inspectJavaHelper(directory = defaultJavaHelperDirectory()) {
  assertCacheRoot(directory);
  const manifest = readCacheFile(directory, "manifest.json", 1000000);
  const raw: unknown = JSON.parse(manifest.bytes.toString("utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Java 助手清单无效");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).sort().join(",") !== "files,sourceHash,version" || value.version !== 1 ||
    value.sourceHash !== javaHelperSources().hash || !Array.isArray(value.files) || value.files.length > 64) {
    throw new Error("Java 助手未构建或源码已变化，请显式运行 build:parser-java");
  }
  const expected = new Set<string>(["manifest.json"]);
  for (const rawFile of value.files) {
    if (!rawFile || typeof rawFile !== "object" || Array.isArray(rawFile)) throw new Error("Java 助手文件清单无效");
    const item = rawFile as Record<string, unknown>;
    if (Object.keys(item).sort().join(",") !== "path,sha256" || typeof item.path !== "string" ||
      !/^codechronicle\/semantic\/[A-Za-z0-9$]+\.class$/.test(item.path) || typeof item.sha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(item.sha256) || expected.has(item.path)) throw new Error("Java 助手文件清单无效");
    const file = readCacheFile(directory, item.path, 1000000);
    if (file.hash !== item.sha256 || fs.lstatSync(safeJoin(directory, item.path)).nlink !== 1) throw new Error("Java 助手文件已变化或存在别名");
    expected.add(item.path);
  }
  const actual: string[] = [];
  const walk = (relative: string): void => {
    for (const entry of fs.readdirSync(relative ? safeJoin(directory, relative) : directory, { withFileTypes: true })) {
      const name = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error("Java 助手不接受链接");
      if (entry.isDirectory() && ["codechronicle", PACKAGE].includes(name)) walk(name);
      else if (entry.isFile()) actual.push(name);
      else throw new Error("Java 助手出现未登记目录或文件类型");
      if (actual.length > 65) throw new Error("Java 助手目录超限");
    }
  };
  walk("");
  if (!expected.has(`${PACKAGE}/Main.class`) || actual.length !== expected.size || actual.some(file => !expected.has(file))) {
    throw new Error("Java 助手缺少入口或出现未登记文件");
  }
  return { directory: path.resolve(directory), helperHash: manifest.hash };
}

/**
 * 显式编译可信助手到新目录；失败现场保留，已有同版本完整结果可只读复用。
 * @param options javac 路径与可选新输出目录，只由操作者调用，不从业务仓库读取。
 * @returns 已重新验证的工具包身份。
 */
export async function buildJavaHelper(options: { javac?: string; output?: string } = {}) {
  const sources = javaHelperSources(), directory = path.resolve(options.output ?? defaultJavaHelperDirectory());
  assertCacheRoot(directory);
  if (fs.existsSync(directory)) return inspectJavaHelper(directory);
  const javac = options.javac ?? "javac";
  if (/\.(cmd|bat)$/i.test(javac) || /[\x00\r\n]/.test(javac)) throw new Error("助手构建需要原生 javac");
  fs.mkdirSync(directory, { recursive: true });
  // Windows 的 Java 启动器可能写诊断日志；与 class 发布目录分离，不能把日志混入可信清单。
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "codechronicle-java-build-"));
  try {
    await runExpect(javac, ["-J-XX:-UsePerfData", "--release", "17", "-proc:none", "-encoding", "UTF-8", "-d", directory, ...sources.files.map(file => file.file)], [0], {
      cwd: scratch, env: semanticEnvironment(scratch), envMode: "replace", timeoutMs: 60000, maxBuffer: 64000,
    });
  } finally {
    try { fs.rmdirSync(scratch); } catch { /* 启动器日志若存在就保留，不递归删除未知文件。 */ }
  }
  const classRoot = safeJoin(directory, PACKAGE);
  const files = fs.readdirSync(classRoot).sort().map(name => {
    const relative = `${PACKAGE}/${name}`;
    return { path: relative, sha256: readCacheFile(directory, relative, 1000000).hash };
  });
  if (javaHelperSources().hash !== sources.hash) throw new Error("Java 助手源码在编译期间变化");
  fs.writeFileSync(safeJoin(directory, "manifest.json"), JSON.stringify({ version: 1, sourceHash: sources.hash, files }, null, 2) + "\n", { flag: "wx" });
  return inspectJavaHelper(directory);
}

// require.main 是 CommonJS 的直接启动检查；被其他模块 import 时不会自动编译。
if (require.main === module) {
  if (process.argv.length > 2) {
    process.stderr.write("用法：npm run build:parser-java；构建只编译工具自带助手\n");
    process.exitCode = 2;
  } else buildJavaHelper().then(result => process.stdout.write(JSON.stringify(result, null, 2) + "\n")).catch(() => {
    process.stderr.write("Java 助手构建失败；需要 JDK 17+ 的 javac，失败目录已保留。\n"); process.exitCode = 2;
  });
}
