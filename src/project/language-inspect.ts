/**
 * 多语言能力的只读诊断，使用已复核索引，不建库、不运行验证命令、不写缓存或事件。
 * Java 对照：查询应用服务，把固定能力、实际图诊断与未执行工具链分开展示。
 */
import { fileLanguageCapabilities, LANGUAGE_REGISTRY_VERSION, registeredLanguages } from "../languages/registry";
import { buildCodeGraph } from "./graph";
import { inspectSemanticGraph } from "./semantic-service";
import type { ProjectConfig, ProjectIndex } from "./types";

/**
 * 输出每个文件的当前提供器、来源范围与能力缺口。
 * @param index 调用方已验证的现存索引；文件 language 标签不作为提供器选择依据。
 * @param cfg 图开关、预算及操作者明确配置的验证命令。
 * @returns 固定语言登记、实际图覆盖、声明检查能力及按仓库划分的 configured-not-run/unverified。
 * @throws 图解析或来源契约错误时拒绝，不把异常包装成没有能力。
 * @remarks 验证命令配置存在不证明工具已安装；诊断不会执行仓库脚本或发送模型材料。
 */
export function inspectProjectLanguages(index: ProjectIndex, cfg: ProjectConfig) {
  const graph = buildCodeGraph(index, cfg);
  const sources = new Map(index.files.map(file => [file.id, file]));
  const repositories = new Map(index.repositories.map(repo => [repo.id, repo]));
  const languages = new Map<string, Set<string>>();
  for (const file of index.files) {
    const set = languages.get(file.repo) ?? new Set<string>();
    set.add(fileLanguageCapabilities(file.path).language.id); languages.set(file.repo, set);
  }
  return { registryVersion: LANGUAGE_REGISTRY_VERSION, registeredLanguages: registeredLanguages(), providers: graph.providers,
    // 可选字段展示已保存的深度图；只读查询不探测 Java，也不因缓存缺失而执行助手。
    ...(cfg.semanticAnalysis?.enabled ? { deepAnalysis: inspectSemanticGraph(index, cfg) } : {}),
    coverage: graph.coverage, files: graph.fileCapabilities.map(file => ({ ...file,
      conflictDeclarations: fileLanguageCapabilities(sources.get(file.fileId)!.path).conflictDeclarations,
      textEvidence: "indexed", gitHistory: repositories.get(sources.get(file.fileId)!.repo)!.git ? "repository-history" : "no-git-history" })),
    validation: index.repositories.map(repo => ({ repository: repo.id,
      languages: [...(languages.get(repo.id) ?? [])].sort(),
      configuredCommands: (cfg.validation[repo.id] ?? []).length,
      status: (cfg.validation[repo.id] ?? []).length ? "configured-not-run" : "unverified",
      toolAvailability: "not-probed", note: "只执行操作者明确配置的验证命令；当前诊断未运行验证" })) };
}
