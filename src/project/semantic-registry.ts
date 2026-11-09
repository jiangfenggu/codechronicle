/**
 * 深度语言固定注册表：能力来自应用代码，配置只能选择，不能注入插件或伪造 providerId。
 * 缓存校验、运行和工具检查读取同一张表，避免三条路径对“已支持语言”作出不同解释。
 */
import { GO_SEMANTIC } from "./language-providers/go-semantic";
import { executeGoSemantic } from "./go-process";
import { inspectGoHelper } from "./go-tools";
import { JAVA_SEMANTIC } from "./language-providers/java-semantic";
import { PYTHON_SEMANTIC } from "./language-providers/python-semantic";
import { executeJavaSemantic, executePythonSemantic } from "./semantic-process";
import { inspectJavaHelper, pythonHelperSource } from "./semantic-tools";
import type { SemanticConfig, SemanticLanguage, SemanticProvider } from "./semantic-types";

/** 属性签名由 satisfies 在编译期核验；冻结数组防止运行途中扩充插件集合。 */
export const SEMANTIC_PROVIDERS = Object.freeze([
  { language: "java", provider: JAVA_SEMANTIC, probe: executeJavaSemantic,
    helperHash: (config: SemanticConfig) => inspectJavaHelper(config.java.helperDirectory).helperHash },
  { language: "python", provider: PYTHON_SEMANTIC, probe: executePythonSemantic,
    helperHash: (_config: SemanticConfig) => pythonHelperSource().hash },
  { language: "go", provider: GO_SEMANTIC, probe: executeGoSemantic, helperHash: (config: SemanticConfig) => inspectGoHelper(config.go?.helperDirectory).helperHash },
] satisfies { language: SemanticLanguage; provider: SemanticProvider; probe: typeof executeJavaSemantic; helperHash: (config: SemanticConfig) => string }[]);
