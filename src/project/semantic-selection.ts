/** 固定的全局文件预算分配；缓存读取器与实际执行器必须选出完全相同的输入集合。 */
import { buildCodeGraph, graphConfig } from "./graph";
import { SEMANTIC_PROVIDERS } from "./semantic-registry";
import { parseSemanticConfig } from "./semantic-config";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { CodeGraph } from "./graph-types";

/**
 * 保留已有 JS/TS 优先级，再按已发布语言顺序分配剩余文件预算。
 * @returns 每种语言的全部可识别文件和本次实际选中文件；未启用者仍明确显示 disabled。
 */
export function semanticSelection(index: ProjectIndex, cfg: ProjectConfig, savedLegacy?: CodeGraph) {
  const settings = graphConfig(cfg), config = parseSemanticConfig(cfg.semanticAnalysis);
  // 只读查询已用原生校验器核对旧图时复用它，避免查看页面再次解析业务 TS。
  const legacy = savedLegacy ?? buildCodeGraph(index, cfg);
  let remaining = Math.max(0, settings.maxFiles - legacy.coverage.analyzedFiles);
  const entries = SEMANTIC_PROVIDERS.map(registration => {
    const eligible = index.files.filter(registration.provider.supports);
    const enabled = settings.enabled && config?.enabled === true && config.providers.includes(registration.language);
    const files = enabled ? eligible.slice(0, remaining) : [];
    remaining -= files.length;
    return { ...registration, eligible, enabled, files };
  });
  return { config, settings, legacy, entries };
}
