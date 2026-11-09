/**
 * 解析深度语言配置，不启动工具。把 unknown 转为可信 DTO 的步骤相当于 Java 的入参校验层。
 * 未配置时返回 undefined，从而保持旧 JS/TS 图、CLI 和服务的默认行为。
 */
import * as path from "node:path";
import { relativePath } from "./paths";
import type { SemanticConfig, SemanticLanguage } from "./semantic-types";

/** 检查普通对象及允许字段；拒绝误拼字段，而不是悄悄忽略用户的约束。 */
function record(raw: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("semanticAnalysis 配置需要对象");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => !fields.includes(key))) throw new Error("semanticAnalysis 含未知或尚未支持的字段");
  return value;
}

/** 数字不做字符串强转，避免把错误配置误当默认值。 */
function integer(raw: unknown, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  if (!Number.isSafeInteger(raw) || (raw as number) < min || (raw as number) > max) throw new Error("semanticAnalysis 预算超出范围");
  return raw as number;
}

/**
 * 创建可供异步分析器使用的配置。
 * @param raw 原始 JSON 字段，缺省时不启用新能力。
 * @param base 配置文件目录，工具包路径相对于此目录解释。
 * @returns 经校验的新对象，不引用外部数组。
 * @throws 未支持的语言、工具参数、范围或类型错误时拒绝；不执行或探测工具。
 */
export function parseSemanticConfig(raw: unknown, base = process.cwd()): SemanticConfig | undefined {
  if (raw === undefined) return undefined;
  const value = record(raw, ["enabled", "providers", "timeoutMs", "maxInputBytes", "maxOutputBytes", "strict", "java", "python", "go"]);
  for (const key of ["enabled", "strict"]) {
    if (value[key] !== undefined && typeof value[key] !== "boolean") throw new Error(`semanticAnalysis.${key} 必须为布尔值`);
  }
  const providers = value.providers ?? ["java"];
  if (!Array.isArray(providers) || !providers.length || providers.length > 3 || new Set(providers).size !== providers.length ||
    providers.some(value => value !== "java" && value !== "python" && value !== "go")) {
    throw new Error("深度提供器目前支持 java、python、go，需为非空且不重复的列表");
  }
  const java = record(value.java ?? {}, ["javaExe", "helperDirectory", "languageLevel"]);
  const executable = java.javaExe ?? "java";
  if (typeof executable !== "string" || !executable.trim() || /[\x00\r\n]/.test(executable) || /\.(cmd|bat)$/i.test(executable)) {
    throw new Error("semanticAnalysis.java.javaExe 必须是原生 Java 可执行文件，不接受脚本或参数");
  }
  if (java.helperDirectory !== undefined && (typeof java.helperDirectory !== "string" || !java.helperDirectory.trim() || /[\x00\r\n]/.test(java.helperDirectory))) {
    throw new Error("semanticAnalysis.java.helperDirectory 必须为工具包目录");
  }
  const languageLevel = java.languageLevel ?? "17";
  if (languageLevel !== "17" && languageLevel !== "21") throw new Error("Java 语言级别目前只接受 17 或 21，预览语法不启用");
  const python = record(value.python ?? {}, ["pythonExe", "languageVersion", "sourceRoots"]);
  const pythonExe = python.pythonExe ?? "python";
  if (typeof pythonExe !== "string" || !pythonExe.trim() || /[\x00\r\n]/.test(pythonExe) || /\.(cmd|bat)$/i.test(pythonExe)) {
    throw new Error("semanticAnalysis.python.pythonExe 必须为 Python 原生可执行文件");
  }
  const languageVersion = python.languageVersion ?? "3.11";
  if (languageVersion !== "3.11" && languageVersion !== "3.12") throw new Error("Python 语言模式只支持 3.11 或 3.12");
  const roots = python.sourceRoots ?? ["."];
  if (!Array.isArray(roots) || !roots.length || roots.length > 32 || new Set(roots).size !== roots.length ||
    roots.some(root => typeof root !== "string" || root !== "." && relativePath(root) !== root)) throw new Error("Python sourceRoots 需要仓库内不重复相对目录");
  let go: SemanticConfig["go"];
  if (value.go !== undefined || providers.includes("go")) {
    const g = record(value.go, ["helperDirectory", "languageVersion", "goos", "goarch", "tags", "includeTests", "moduleReplacements"]);
    if (typeof g.goos !== "string" || !["windows","linux","darwin","freebsd","openbsd","netbsd","android","ios","js","wasip1","aix","illumos","solaris","plan9","dragonfly"].includes(g.goos) || typeof g.goarch !== "string" || !["386","amd64","arm","arm64","loong64","mips","mipsle","mips64","mips64le","ppc64","ppc64le","riscv64","s390x","wasm"].includes(g.goarch)) throw new Error("Go必须明确GOOS/GOARCH");
    const languageVersion = g.languageVersion ?? "1.23", tags = g.tags ?? [], replacements = g.moduleReplacements ?? [];
    if (languageVersion !== "1.22" && languageVersion !== "1.23" || g.includeTests !== undefined && typeof g.includeTests !== "boolean") throw new Error("Go语言模式或测试文件开关无效");
    if (!Array.isArray(tags) || tags.length > 64 || new Set(tags).size !== tags.length || tags.some(t => typeof t !== "string" || !/^[A-Za-z0-9_.]+$/.test(t))) throw new Error("Go tags无效");
    if (g.helperDirectory !== undefined && (typeof g.helperDirectory !== "string" || !g.helperDirectory.trim() || /[\x00\r\n]/.test(g.helperDirectory))) throw new Error("Go助手目录无效");
    if (!Array.isArray(replacements) || replacements.length > 100) throw new Error("Go替换映射预算无效");
    const mapped = replacements.map(raw => { const r = record(raw, ["repository", "importPath", "moduleRoot"]); if (typeof r.repository !== "string" || relativePath(r.repository) !== r.repository || typeof r.importPath !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._~+\-/]*$/.test(r.importPath) || typeof r.moduleRoot !== "string" || r.moduleRoot !== "." && relativePath(r.moduleRoot) !== r.moduleRoot) throw new Error("Go替换映射必须指向仓库内显式模块根"); return { repository: r.repository, importPath: r.importPath, moduleRoot: r.moduleRoot }; });
    go = { languageVersion, goos: g.goos, goarch: g.goarch, tags: [...tags], includeTests: g.includeTests === true, moduleReplacements: mapped, ...(g.helperDirectory === undefined ? {} : { helperDirectory: path.resolve(base, g.helperDirectory as string) }) };
  }
  return {
    ...(go ? { go } : {}),
    enabled: value.enabled === true,
    providers: [...providers] as SemanticLanguage[],
    timeoutMs: integer(value.timeoutMs, 60000, 1000, 300000),
    maxInputBytes: integer(value.maxInputBytes, 32000000, 1024, 128000000),
    maxOutputBytes: integer(value.maxOutputBytes, 32000000, 1024, 128000000),
    strict: value.strict === true,
    java: {
      javaExe: executable.includes("/") || executable.includes("\\") ? path.resolve(base, executable) : executable,
      languageLevel,
      ...(java.helperDirectory === undefined ? {} : { helperDirectory: path.resolve(base, java.helperDirectory as string) }),
    },
    python: {
      pythonExe: pythonExe.includes("/") || pythonExe.includes("\\") ? path.resolve(base, pythonExe) : pythonExe,
      languageVersion,
      sourceRoots: [...roots] as string[],
    },
  };
}
