/**
 * 问答与解释的发布协调器：在项目锁内保留独立产物、场景轨迹及成功指针。
 * 检索后的生成并不直接授予发布资格；实时来源复核通过后才更新成功结果。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, validateOutput, withProjectLock } from "./paths";
import { assertIndexedBaseline, BaselineError, curatedFingerprint, fingerprint } from "./baseline";
import type { ProjectConfig, ProjectIndex, ScenarioTaskDeclaration } from "./types";
import { refreshKnowledgeStatus } from "./knowledge";
import { domainFingerprint } from "./domain-store";
import { taskFingerprint } from "./policies";
import { createExternalSession, type ExternalKnowledgeSession } from "./external/session";
import { createScenarioSession, type ScenarioSession } from "./scenario-session";

/**
 * 在项目锁内生成并发布问答或项目解释，绑定检索与发布使用的同一场景会话。
 * @param index 当前源码与历史基线。
 * @param cfg 产物、规范、模型及治理配置。
 * @param kind 实际任务类型，不从任务正文推断。
 * @param generate 生成回调；只接收本次目录、外部会话及共享场景会话。
 * @param scenarioInput 原始检索输入和明确声明；省略用于兼容既有内部调用。
 * @returns 已发布的独立文件及正文。
 * @throws 生成失败或任何基线、声明、规则、配置变化时抛错，保留失败轨迹及旧成功指针。
 * @remarks Java 对照：锁内应用服务协调生成与 Repository；Promise 相当于异步结果。
 */
export async function knowledgeRun(index: ProjectIndex, cfg: ProjectConfig, kind: "ask" | "explain",
  generate: (directory: string, external: ExternalKnowledgeSession | undefined, scenario: ScenarioSession) => Promise<string>,
  scenarioInput: { input: string; declaration?: ScenarioTaskDeclaration } = { input: "" }): Promise<{ file: string; content: string }> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    const id = `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
    const directory = path.join(cfg.output, "runs", id);
    fs.mkdirSync(directory, { recursive: true });
    const external = createExternalSession(index, cfg, kind);
    const scenario = createScenarioSession(index, cfg, kind, scenarioInput.input, scenarioInput.declaration);
    const manifest = { id, kind, projectId: index.projectId, baseline: fingerprint(index), curated: curatedFingerprint(cfg), domain: domainFingerprint(cfg), task: taskFingerprint(cfg), external: external?.summary(),
      status: "running", startedAt: new Date().toISOString(), finishedAt: "", error: "" };
    const save = () => {
      manifest.external = external?.summary(); external?.save(directory);
      scenario.save(directory);
      atomicWrite(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    };
    save();
    try {
      await assertIndexedBaseline(index, cfg);
      const content = await generate(directory, external, scenario);
      await external?.verify();
      await assertIndexedBaseline(index, cfg);
      if (curatedFingerprint(cfg) !== manifest.curated) throw new BaselineError("人工知识在任务期间变化，请重新运行");
      if (domainFingerprint(cfg) !== manifest.domain) throw new BaselineError("业务知识修订在任务期间变化，请重新运行");
      if (taskFingerprint(cfg) !== manifest.task) throw new BaselineError("检索规范或配置在任务期间变化，请重新运行");
      // 最后一个异步门禁复核声明与原配置，防止它们在其他 await 校验期间变化后漏检。
      await scenario.verify();
      scenario.save(directory);
      const name = kind === "ask" ? "answer.md" : "understanding.md";
      const notes = external?.coverageNotes() ?? [];
      const documented = `${content}${notes.length ? `\n\n外部知识覆盖缺口：\n\n${notes.map((note) => `- ${note}`).join("\n")}` : ""}\n\n---\n基线：${manifest.baseline}\n运行：${id}\n`;
      const file = path.join(directory, name);
      atomicWrite(file, documented);
      manifest.status = "completed"; manifest.finishedAt = new Date().toISOString(); save();
      atomicWrite(path.join(cfg.output, name), documented);
      atomicWrite(path.join(cfg.output, `latest-${kind}.json`), JSON.stringify({ id, baseline: manifest.baseline, curated: manifest.curated, domain: manifest.domain, task: manifest.task, external: external?.summary(), file: `runs/${id}/${name}` }, null, 2));
      refreshKnowledgeStatus(index, cfg);
      return { file, content: documented };
    } catch (e) {
      manifest.status = e instanceof BaselineError ? "stale" : "failed";
      manifest.error = (e as Error).message; manifest.finishedAt = new Date().toISOString(); save();
      throw e;
    }
  });
}
