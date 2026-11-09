/**
 * Java 提供器只负责把统一输入交给固定助手，再验证来源；不决定缓存和项目发布。
 * Java 阅读对照：SemanticProvider 是 Strategy 接口，本对象是其中一个固定实现。
 */
import { JAVA_SEMANTIC_PROVIDER, JAVA_SEMANTIC_VERSION } from "../semantic-protocol";
import { executeJavaSemantic } from "../semantic-process";
import { validateJavaContribution } from "../semantic-validation";
import { identifyFileLanguage } from "../../languages/registry";
import type { SemanticProvider } from "../semantic-types";

export const JAVA_SEMANTIC: SemanticProvider = Object.freeze<SemanticProvider>({
  id: JAVA_SEMANTIC_PROVIDER,
  version: JAVA_SEMANTIC_VERSION,
  supports: file => identifyFileLanguage(file.path).id === "java",
  async analyze(input, control) {
    const response = await executeJavaSemantic(input.config, { action: "analyze", languageLevel: input.config.java.languageLevel,
      files: input.files.map(file => ({ id: file.id, repo: file.repo, text: file.text })),
      maxNodes: input.limits.maxNodes, maxEdges: input.limits.maxEdges }, control.signal);
    return validateJavaContribution(response.result, input, response.tool);
  },
});
