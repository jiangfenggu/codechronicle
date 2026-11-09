/**
 * 语言无关流程共用的固定能力注册表；识别语言不授予解析、执行或自动合并权限。
 * Java 对照：只读枚举与能力查询服务。数据来自应用自身，不从仓库加载插件或脚本。
 */
export const LANGUAGE_REGISTRY_VERSION = "language-capabilities-v1";
export const TYPESCRIPT_GRAPH_PROVIDER_ID = "js-ts-static-graph";
export const JAVA_CONFLICT_PROVIDER_ID = "java-conflict-declarations";
export const JAVA_CONFLICT_PROVIDER_VERSION = "java-declarations-v1";

/** 单个文件的语言身份；混合仓库不能用一个仓库级语言替代它。 */
export interface FileLanguage {
  id: string;
  name: string;
  recognized: boolean;
  /** 歧义扩展不指定任何深度语义提供器。 */
  ambiguous: boolean;
}

/** 各能力独立声明，工具链仅接受操作者显式命令，不按扩展自动执行。 */
export interface FileLanguageCapabilities {
  language: FileLanguage;
  textEvidence: true;
  gitHistory: true;
  staticGraph: { providerId: string | null; status: "available" | "semantic-unsupported" };
  conflictDeclarations: { providerId: string | null; version: string | null; status: "available" | "semantic-unsupported" };
  validation: "explicit-commands-only";
}

/** 显式扩展及显示名称；目录、内容和模型自述不能替换应用登记的提供器。 */
const GROUPS: readonly (readonly [string, string, readonly string[]])[] = [
  ["typescript", "TypeScript", ["ts", "mts", "cts"]], ["tsx", "TSX", ["tsx"]],
  ["javascript", "JavaScript", ["js", "mjs", "cjs"]], ["jsx", "JSX", ["jsx"]],
  ["python", "Python", ["py", "pyi", "pyw"]], ["java", "Java", ["java"]],
  ["kotlin", "Kotlin", ["kt", "kts"]], ["go", "Go", ["go"]], ["rust", "Rust", ["rs"]],
  ["ruby", "Ruby", ["rb"]], ["php", "PHP", ["php"]], ["c", "C", ["c"]],
  ["c-cpp", "C/C++", ["h"]], ["cpp", "C++", ["cc", "cpp", "cxx", "hpp", "hxx"]],
  ["csharp", "C#", ["cs"]], ["fsharp", "F#", ["fs", "fsx"]], ["swift", "Swift", ["swift"]],
  ["objective-c", "Objective-C", []], ["objective-cpp", "Objective-C++", ["mm"]],
  ["scala", "Scala", ["scala"]], ["dart", "Dart", ["dart"]], ["lua", "Lua", ["lua"]],
  ["elixir", "Elixir", ["ex", "exs"]], ["erlang", "Erlang", ["erl"]],
  ["haskell", "Haskell", ["hs"]], ["clojure", "Clojure", ["clj", "cljs", "cljc"]],
  ["r", "R", ["r"]], ["julia", "Julia", ["jl"]], ["vue", "Vue", ["vue"]],
  ["svelte", "Svelte", ["svelte"]], ["html", "HTML", ["html", "htm"]],
  ["css", "CSS", ["css"]], ["scss", "SCSS", ["scss"]], ["sql", "SQL", ["sql"]],
  ["protobuf", "Protobuf", ["proto"]], ["graphql", "GraphQL", ["graphql", "gql"]],
  ["shell", "Shell", ["sh", "bash", "zsh"]], ["powershell", "PowerShell", ["ps1", "psm1", "psd1"]],
  ["batch", "Batch", ["bat", "cmd"]], ["xml", "XML", ["xml"]], ["json", "JSON", ["json"]],
  ["yaml", "YAML", ["yml", "yaml"]], ["toml", "TOML", ["toml"]], ["ini", "INI", ["ini"]],
  ["markdown", "Markdown", ["md"]], ["rst", "reStructuredText", ["rst"]], ["text", "Text", ["txt"]],
  ["properties", "Properties", ["properties"]], ["terraform", "Terraform", ["tf"]],
  ["dockerfile", "Dockerfile", []], ["makefile", "Makefile", []],
];
const extensions = new Map(GROUPS.flatMap(([id, name, suffixes]) => suffixes.map((suffix) => [suffix, { id, name }] as const)));
const graphLanguages = new Set(["typescript", "tsx", "javascript", "jsx"]);

/**
 * 根据单个文件名识别语言；未知后缀保留通用文本路径，不尝试猜测运行行为。
 * @param file 本地相对名或完整路径，仅作数据，不访问磁盘；最多 2000 字符。
 * @returns 新语言值对象；.m 明确保留 Objective-C/MATLAB 歧义，.h 保留 C/C++ 联合身份。
 * @throws 非字符串、空名或控制字符时拒绝，不把任意输入断言成合法路径。
 */
export function identifyFileLanguage(file: string): FileLanguage {
  if (typeof file !== "string" || !file.trim() || file.length > 2000 || /[\u0000-\u001f\u007f]/.test(file)) {
    throw new Error("语言识别需要有界、无控制字符的文件名");
  }
  const base = file.replace(/\\/g, "/").split("/").at(-1)!.toLowerCase();
  if (!base) throw new Error("语言识别需要文件名，不能只提供目录");
  if (base.endsWith(".m")) return { id: "unknown", name: "Objective-C/MATLAB", recognized: false, ambiguous: true };
  const value = base === "dockerfile" ? { id: "dockerfile", name: "Dockerfile" }
    : ["makefile", "gnumakefile"].includes(base) ? { id: "makefile", name: "Makefile" }
    : extensions.get(base.includes(".") ? base.slice(base.lastIndexOf(".") + 1) : "");
  return value ? { ...value, recognized: true, ambiguous: value.id === "c-cpp" }
    : { id: "unknown", name: "Text/unknown", recognized: false, ambiguous: false };
}

/**
 * 按文件查询独立能力，不能从“识别为 Java/Go”推断工具链已安装或代码已验证。
 * @param file 单个文件名，不使用客户端自报的 language 字段分配提供器。
 * @returns 提供器 ID 或明确 semantic-unsupported；结果不引用任何输入正文。
 */
export function fileLanguageCapabilities(file: string): FileLanguageCapabilities {
  const language = identifyFileLanguage(file);
  const graph = graphLanguages.has(language.id) ? TYPESCRIPT_GRAPH_PROVIDER_ID : null;
  const declarations = language.id === "java" ? JAVA_CONFLICT_PROVIDER_ID : null;
  return { language, textEvidence: true, gitHistory: true,
    staticGraph: { providerId: graph, status: graph ? "available" : "semantic-unsupported" },
    conflictDeclarations: { providerId: declarations, version: declarations ? JAVA_CONFLICT_PROVIDER_VERSION : null,
      status: declarations ? "available" : "semantic-unsupported" }, validation: "explicit-commands-only" };
}

/** 只读列出已登记身份，用于诊断；列表之外的语言仍保留通用文本与 Git 路径。 */
export function registeredLanguages(): { id: string; name: string }[] {
  return GROUPS.map(([id, name]) => ({ id, name }));
}
