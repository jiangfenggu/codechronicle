/**
 * 操作者规范与任务指纹：绑定影响检索、场景资格和生成的配置，供发布和后续新鲜度判断。
 * 指纹只持久化摘要；规范文件来自明确配置，不从源码或模型指令中获取可信规则。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash } from "./paths";
import type { ProjectConfig } from "./types";
import { GRAPH_VERSION, graphConfig } from "./graph";
import { SCENARIO_ENGINE_VERSION, SCENARIO_REGISTRY_VERSION } from "./scenario-rules";
import { scenarioGovernance } from "./scenario-config";

export interface TaskPolicy { content: string; fingerprint: string }
/**
 * 读取操作者明确配置的审查或检索规范。
 * @param cfg 配置的规范路径；省略时使用应用附带版本。
 * @param kind 规范用途，只允许 review 或 retrieval。
 * @param read 可选内部读取器，在文件分配前落实字节预算；不是 HTTP 传入的可执行代码。
 * @returns 有界正文及其 SHA-256。
 * @throws 文件读取失败、空正文或超过20KB时抛错，不静默回退到未知规则。
 */
export function taskPolicy(cfg: ProjectConfig, kind: "review" | "retrieval", read?: (file: string, maxBytes: number) => Buffer): TaskPolicy {
  const file = cfg.policies?.[kind] ?? path.join(__dirname, "..", "..", "policies", `${kind}.md`);
  // read 只由内部执行器提供：必须先限额再分配；旧 CLI 不传时保留原行为。
  const content = read ? read(file, 20000).toString("utf8") : fs.readFileSync(file, "utf8");
  if (!content.trim() || Buffer.byteLength(content) > 20000) throw new Error("任务规范为空或超过20KB限制");
  return { content, fingerprint: hash(content) };
}

/**
 * 计算影响任务结果的规范、检索、模型与场景语义联合指纹。
 * @param cfg 原始任务配置，场景缺省策略也进入摘要。
 * @param review 是否额外绑定审查规范，默认 false。
 * @param read 可选的内部规范读取器，指纹内容和算法不受其影响。
 * @returns SHA-256；不持久化原始端点、模型信息或凭证。
 * @throws 规范读取或配置校验失败时抛错；升级规则版本会使旧结果需要重新核对。
 */
export function taskFingerprint(cfg: ProjectConfig, review = false, read?: (file: string, maxBytes: number) => Buffer): string {
  return hash(JSON.stringify({ version: 1, retrieval: taskPolicy(cfg, "retrieval", read).fingerprint,
    ...(review ? { review: taskPolicy(cfg, "review", read).fingerprint } : {}),
    graph: graphConfig(cfg), parser: GRAPH_VERSION, vector: "sqlite-float32-cosine-v1",
    ...(cfg.semanticAnalysis === undefined ? {} : { semanticAnalysis: { version: "semantic-graph-v2.3", config: cfg.semanticAnalysis } }),
    rag: cfg.rag ?? null, ai: cfg.ai ?? null, models: cfg.models ?? null, modelRouting: cfg.modelRouting ?? null,
    // 排序规则影响模型实际读到的记忆；升级版本使旧运行结果重新接受新鲜度检查。
    ...(cfg.memoryEvolution?.aliasRanking?{aliasRanking:"lexical-alias-v1"}:{}),
    memoryRetrieval: "reviewed-memory-semantic-v3", projectId: cfg.projectId ?? null, services: cfg.services ?? [], contextChars: cfg.contextChars, maxReadFiles: cfg.maxReadFiles,
    // 场景策略和事实/规则语义版本改变时，旧结果必须重新核对。
    scenario: { config: scenarioGovernance(cfg), engine: SCENARIO_ENGINE_VERSION, registry: SCENARIO_REGISTRY_VERSION },
    externalKnowledge: { version: 1, services: (cfg.knowledgeServices ?? []).filter((service) => service.enabled) },
    validation: cfg.validation }));
}
