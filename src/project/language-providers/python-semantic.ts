/** Python Strategy：只传显式文件、仓库内模块根和预算，运行后复用统一的双边来源校验。 */
import { PYTHON_SEMANTIC_PROVIDER, PYTHON_SEMANTIC_VERSION } from "../semantic-protocol";
import { executePythonSemantic } from "../semantic-process";
import { validateSemanticContribution } from "../semantic-validation";
import type { SemanticProvider } from "../semantic-types";

export const PYTHON_SEMANTIC: SemanticProvider = Object.freeze<SemanticProvider>({
  id: PYTHON_SEMANTIC_PROVIDER,
  version: PYTHON_SEMANTIC_VERSION,
  supports: file => /\.(py|pyi)$/i.test(file.path),
  async analyze(input, control) {
    const response = await executePythonSemantic(input.config, {
      action: "analyze", languageVersion: input.config.python.languageVersion, sourceRoots: input.config.python.sourceRoots,
      files: input.files.map(file => ({ id: file.id, repo: file.repo, path: file.path, text: file.text })),
      maxNodes: input.limits.maxNodes, maxEdges: input.limits.maxEdges,
    }, control.signal);
    return validateSemanticContribution(response.result, input, response.tool, "python");
  },
});
