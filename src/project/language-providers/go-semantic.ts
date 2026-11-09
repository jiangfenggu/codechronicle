/** Go Strategy：仅传选定Go原文和索引内模块元数据；返回值复用原生双边来源校验。 */
import { executeGoSemantic, GO_SEMANTIC_PROVIDER, GO_SEMANTIC_VERSION } from "../go-process";
import { prepareGoModuleInput } from "../go-module-input";
import { validateSemanticContribution } from "../semantic-validation";
import type { SemanticProvider } from "../semantic-types";
export const GO_SEMANTIC: SemanticProvider = Object.freeze<SemanticProvider>({
    id: GO_SEMANTIC_PROVIDER, version: GO_SEMANTIC_VERSION,
    supports: file => file.path.endsWith(".go"),
    async analyze(input, control) {
        const cfg = input.config.go; if (!cfg) throw new Error("go-explicit-platform-required");
        const metadata = prepareGoModuleInput(input.metadataFiles ?? [], [...new Set(input.files.map(f => f.repo))], cfg.moduleReplacements);
        const response = await executeGoSemantic(input.config, { action: "analyze", languageVersion: cfg.languageVersion, goos: cfg.goos, goarch: cfg.goarch, tags: cfg.tags, includeTests: cfg.includeTests,
            files: input.files.map(f => ({ id: f.id, repo: f.repo, path: f.path, text: f.text, truncated: f.truncated })), modules: metadata.modules, replacements: metadata.replacements,
            maxNodes: input.limits.maxNodes, maxEdges: input.limits.maxEdges }, control.signal);
        return validateSemanticContribution(response.result, input, response.tool, "go");
    },
});
