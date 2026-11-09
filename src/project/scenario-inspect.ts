/**
 * 场景诊断入口：沿用本地词法装配与场景门禁，输出事实、规则结论和实际选中轨迹。
 * 不调用模型、embedding 或外部服务，不接受客户端提供事实，也不修改 K/X 权威账本。
 * Java 对照：只读应用服务；诊断目录是派生报告，不能成为人工审核或工程验证的替代品。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { assertIndexedBaseline } from "./baseline";
import { sourceChunks, lexicalChunks } from "./chunks";
import { assembleContext } from "./context";
import { inScope } from "./changes";
import { atomicWrite, relativePath, validateOutput, withProjectLock } from "./paths";
import { createScenarioSession } from "./scenario-session";
import type { ProjectConfig, ProjectIndex, ScenarioTaskDeclaration, ScenarioTaskKind } from "./types";

/**
 * 诊断指定真实任务类型的场景资格，并核验诊断报告与当前来源的一致性。
 * @param index 当前已建立的源码及历史索引。
 * @param cfg 原始配置对象，治理模式与预算按该对象执行。
 * @param taskKind 白名单中的生成任务类型；诊断本身不授权执行该任务。
 * @param input 诊断问题，仅保存摘要。
 * @param scope 可选已索引仓库 ID 或路径前缀，不能是任意本地目录。
 * @param declaration 可选明确意图及仓库选择，文件来源保持发布前复核。
 * @returns 独立报告目录、无记忆正文的场景报告与检索元数据。
 * @throws 范围、规则、账本、来源或配置无效及变化时抛错，不生成成功报告。
 * @remarks 仅写入 scenario-inspections/ 派生报告并使用项目锁；不触发向量缓存写入。
 */
export async function inspectScenario(index: ProjectIndex, cfg: ProjectConfig, taskKind: ScenarioTaskKind,
  input: string, scope?: string, declaration?: ScenarioTaskDeclaration): Promise<unknown> {
  validateOutput(cfg.root, cfg.output);
  if (!input.trim()) throw new Error("场景诊断问题不能为空");
  if (scope !== undefined) relativePath(scope);
  const priorityFiles = scope === undefined ? [] : index.files.filter((file) => inScope(file.id, scope)).map((file) => file.id);
  if (scope !== undefined && !priorityFiles.length) throw new Error("场景诊断范围没有已索引源码");
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const scenario = createScenarioSession(index, cfg, taskKind, input, declaration,
      scope === undefined ? undefined : { explicitRepositories: [scope.split("/")[0]!] });
    const directory = path.join(cfg.output, "scenario-inspections", randomUUID());
    fs.mkdirSync(directory, { recursive: true });
    try {
      const chunks = sourceChunks(index);
      // 显式本地诊断只选择词法排序，不改变会话持有的配置或资格门禁。
      const context = assembleContext(index, input, cfg, [], lexicalChunks(chunks.chunks, input), chunks.chunks.length,
        chunks.oversizedLines, { task: taskKind, priorityFiles, scenarioSession: scenario, lexicalOnly: true });
      await scenario.verify();
      await assertIndexedBaseline(index, cfg);
      scenario.assertCurrent(index, cfg, input);
      scenario.save(directory);
      const report = JSON.parse(fs.readFileSync(path.join(directory, "scenario.json"), "utf8")) as unknown;
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify(context.trace, null, 2));
      return { directory, scenario: report, retrieval: context.trace };
    } catch (error) {
      scenario.save(directory);
      throw error;
    }
  });
}
