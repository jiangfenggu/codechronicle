import type { MemoryReviewInput, ExactMemoryReviewControl } from "./memory-review-types";
/**
 * 领域知识应用服务：提取仅新增待审核候选，人工命令才决定修订是否接受。
 * 提取会话跨补读绑定场景来源，追加自身候选前复核，保留原账本版本与权威历史。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, withProjectLock, validateOutput, hash } from "./paths";
import { assertIndexedBaseline, curatedFingerprint, fingerprint } from "./baseline";
import { jsonObject, modelInstructions, ModelOutputError, noteDroppedReads, READ_PLAN_RULES, requestReadPlan, validatedModelOutput } from "./model";
import { ragContext } from "./rag";
import { taskFingerprint } from "./policies";
import { publishKnowledge } from "./knowledge";
import { bindEvidence, domainFingerprint, knowledgeId, knowledgeIsCurrent, latestKnowledge,
  loadKnowledgeLedger, parseKnowledgeDraft, saveKnowledgeLedger, type KnowledgeRevision } from "./domain-store";
import type { Model, ProjectConfig, ProjectIndex, ScenarioTaskDeclaration } from "./types";
import { createExternalSession } from "./external/session";
import { assertModelMemoryDraft, prepareMemoryRevisionDraft, revisionMemoryStatus } from "./memory-ledger";
import { createScenarioSession } from "./scenario-session";

/**
 * 显式提取有证据的知识候选，保留目标账本版本、已有修订及全部操作回执。
 * @param index 当前源码与历史基线。
 * @param cfg 已校验配置；提取持有项目锁，v2 新候选由系统赋予 active，不生成 scope-only。
 * @param topic 操作者指定的提取主题。
 * @param model 只返回文字 JSON 的模型适配器。
 * @param declaration 可选操作者明确声明；同一对象贯穿检索与发布前复核。
 * @returns 独立提取产物目录、新候选 ID 与因既有人工历史跳过的数量。
 * @throws 证据越界、模型自授治理条件、基线或账本变化、容量及保存失败时抛错，不部分追加。
 * @remarks Java 对照：应用服务协调检索与 Repository，模型不能替代人工审核或版本迁移。
 */
export async function extractKnowledge(index: ProjectIndex, cfg: ProjectConfig, topic: string, model: Model, declaration?: ScenarioTaskDeclaration): Promise<{ directory: string; created: string[]; skipped: number }> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    const directory = path.join(cfg.output, "knowledge", "extractions", randomUUID());
    fs.mkdirSync(directory, { recursive: true });
    const result = { directory, created: [] as string[], skipped: 0 };
    const external = createExternalSession(index, cfg, "knowledge-extract");
    const scenario = createScenarioSession(index, cfg, "knowledge-extract", topic, declaration);
    const manifest = { projectId: index.projectId, external: external?.summary(), baseline: fingerprint(index), task: taskFingerprint(cfg), status: "running", error: "", ...result };
    const human = curatedFingerprint(cfg); const domain = domainFingerprint(cfg);
    try {
      await assertIndexedBaseline(index, cfg);
      const options = { task: "knowledge-extract" as const, externalSession: external, scenarioSession: scenario };
      const first = await ragContext(index, topic, cfg, [], options);
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify([first.trace], null, 2));
      if (!first.files.length) throw new Error("没有可用于提取知识的源码证据");
      const plan = await requestReadPlan(model, cfg, index, `${modelInstructions(cfg)}\n主题：${topic}\n` +
        `任务：为提取业务概念、业务规则、架构决策和接口契约选择补读文件。返回 {"readFiles":[],"keywords":[]}。${READ_PLAN_RULES}\n` + first.text);
      const context = await ragContext(index, topic, cfg, plan.reads, { ...options, searchTerms: plan.keywords });
      noteDroppedReads(context.trace, plan.dropped);
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify([first.trace, context.trace], null, 2));
      const drafts = await validatedModelOutput(model, cfg, `${modelInstructions(cfg)}\n主题：${topic}\n` +
        '提取待人工审核的知识候选。返回 {"entries":[{"kind":"concept|rule|decision|contract",' +
        '"title":"唯一清晰的标题","statement":"具体定义或约束","evidence":["F:..."],"uncertainties":[],"applicability":"current|historical"}]}。' +
        "当前适用的结论必须有F证据；纯提交证据只能标为historical。" +
        "最多20条。只引用本次读取的 F/C 证据，不引用 K；没有证据就不提取。代码中的做法不能证明未记录的决策动机。" +
        "这是候选提取，你不能接受、驳回或修改已经确认的知识。\n" + context.text, (raw) => {
        const answer = jsonObject(raw);
        if (!Array.isArray(answer.entries) || answer.entries.length > 20) throw new Error("entries 必须是最多20条候选的数组");
        // 模型只提供正文候选，不能借提取设置强制条件或 scope-only 授权。
        const parsed = answer.entries.map((entry: unknown) => { assertModelMemoryDraft(entry); return parseKnowledgeDraft(entry); });
        for (const draft of parsed) {
          const unread = draft.evidence.filter((e) => !/^[FC]:/.test(e) || !context.evidence.has(e));
          if (unread.length) throw new ModelOutputError("候选知识引用了未读取的源码或提交证据",
            `这些 evidence 不是本次实际读取的 F/C 引用：${unread.slice(0, 8).map((e) => e.replace(/\s+/g, " ").slice(0, 160)).join("、")}。只能使用材料标题中出现过的 [F:...] 或 [C:...]。`);
        }
        return parsed;
      });
      await external?.verify();
      await assertIndexedBaseline(index, cfg);
      if (human !== curatedFingerprint(cfg) || domain !== domainFingerprint(cfg)) throw new Error("人工知识在提取期间变化，请重试");
      if (taskFingerprint(cfg) !== manifest.task) throw new Error("检索规范或配置在提取期间变化，请重试");
      // 最后复核并保存，再追加自身候选；追加后比较初始账本会把成功写入误认为外部修改。
      await scenario.verify();
      scenario.save(directory);
      const ledger = loadKnowledgeLedger(cfg);
      const existing = new Set(ledger.revisions.flatMap((entry) => [entry.id, knowledgeId(entry)]));
      const newEntries: KnowledgeRevision[] = [];
      for (const draft of drafts) {
        const id = knowledgeId(draft);
        // A title's history is human-owned once created. Re-extraction cannot overwrite it.
        if (existing.has(id)) { result.skipped++; continue; }
        existing.add(id);
        newEntries.push({ ...draft, ...(ledger.version !== 1 ? { lifecycle: "active" as const } : {}),
          id, revision: 1, decision: "candidate", origin: "model", rationale: "",
          createdAt: new Date().toISOString(), anchors: bindEvidence(index, draft.evidence) });
        result.created.push(id);
      }
      atomicWrite(path.join(directory, "candidates.json"), JSON.stringify(newEntries, null, 2));
      if (newEntries.length) saveKnowledgeLedger(cfg, { ...ledger, revisions: [...ledger.revisions, ...newEntries] });
      publishKnowledge(index, cfg);
      manifest.status = "completed";
      return result;
    } catch (e) { manifest.status = "failed"; manifest.error = (e as Error).message; throw e; }
    finally {
      scenario.save(directory);
      manifest.external = external?.summary();
      external?.save(directory);
      atomicWrite(path.join(directory, "manifest.json"), JSON.stringify({ ...manifest, ...result }, null, 2));
    }
  });
}

/**
 * 查看当前知识或指定条目的修订历史，并解释独立的生命周期与场景资格。
 * @param index 当前索引，用于证据当前性检查。
 * @param cfg 确定目标账本和项目锁的配置。
 * @param id 可选条目 ID；省略时列出每个条目的最新修订。
 * @returns 可序列化清单；memoryStatus 不改写 v1 字段，也不证明所有召回门禁均通过。
 * @throws 基线不符、账本损坏或指定条目不存在时抛错。
 */
export async function listKnowledge(index: ProjectIndex, cfg: ProjectConfig, id?: string): Promise<unknown> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const ledger = loadKnowledgeLedger(cfg);
    if (id) {
      const revisions = ledger.revisions.filter((e) => e.id === id);
      if (!revisions.length) throw new Error("知识条目不存在");
      return revisions.map((e) => ({ ...e, current: knowledgeIsCurrent(e, index), memoryStatus: revisionMemoryStatus(e) }));
    }
    return latestKnowledge(ledger).map((e) => ({ id: e.id, revision: e.revision, kind: e.kind, title: e.title,
      decision: e.decision, current: knowledgeIsCurrent(e, index), uncertainties: e.uncertainties,
      memoryStatus: revisionMemoryStatus(e) }));
  });
}

/**
 * 对精确知识修订执行人工接受、驳回或完整正文修订，始终追加历史。
 * @param index 当前索引；新正文修订重新绑定证据。
 * @param cfg 目标账本配置；普通审核不迁移版本或丢弃 appliedOperations。
 * @param input 精确 ID/修订、审核决定和理由；revise 需完整草稿，未填写治理字段保留原条件。
 * @returns 新修订；revise 恢复 candidate，规则须随后 accept 才生效，普通修订不继承 operationId。
 * @throws 陈旧审核、证据过期、非法规则/关系、v1 偷偷增加 v2 字段或保存失败时抛错。
 * @remarks Java 对照：锁内领域命令；scope-only 来自人工修订，不由提取模型自动赋予。
 */
export async function reviewKnowledge(index: ProjectIndex, cfg: ProjectConfig, input: MemoryReviewInput): Promise<KnowledgeRevision> {
  validateOutput(cfg.root,cfg.output);
  return withProjectLock(cfg.output,()=>reviewKnowledgeLocked(index,cfg,input));
}

/**
 * 精确审核入口：与旧 CLI 共用同一锁内实现，额外绑定操作者所见摘要。
 * @param control 内部绑定及提交观察，不接受客户端函数。
 * @returns 原生新修订；投影失败仍抛错，由命令层区分权威提交与展示。
 */
export async function reviewKnowledgeExact(index:ProjectIndex,cfg:ProjectConfig,input:MemoryReviewInput,control:ExactMemoryReviewControl):Promise<KnowledgeRevision>{
  validateOutput(cfg.root,cfg.output);
  return withProjectLock(cfg.output,()=>reviewKnowledgeLocked(index,cfg,input,control));
}

/** 调用者已持原生项目锁；不再嵌套获取锁，也不复制一套 Web 资格算法。 */
async function reviewKnowledgeLocked(index:ProjectIndex,cfg:ProjectConfig,input:MemoryReviewInput,control?:ExactMemoryReviewControl):Promise<KnowledgeRevision>{
    if (!input.note.trim() || input.note.length > 4000) throw new Error("审核必须填写不超过4000字符的理由");
    if (!["accept", "reject", "revise"].includes(input.decision)) throw new Error("无效审核决定");
    await assertIndexedBaseline(index, cfg);
    const ledger = loadKnowledgeLedger(cfg);
    const previous = latestKnowledge(ledger).find((e) => e.id === input.id);
    if (!previous || previous.revision !== input.revision) throw new Error("条目不存在或修订版本已变化，请重新查看后审核");
    if(control&&(!/^[a-f0-9]{64}$/.test(control.recordHash)||hash(JSON.stringify(previous))!==control.recordHash))throw new Error("所见完整修订摘要已变化，请重新查看后审核");
    if (input.decision === "accept" && !knowledgeIsCurrent(previous, index)) throw new Error("知识证据已过期，请先修订并核对新证据");
    // 新修订只由草稿字段构造；不能从整个上一修订展开而继承整理 operationId。
    const draft = parseKnowledgeDraft(input.decision === "revise"
      ? prepareMemoryRevisionDraft(previous, input.draft, ledger.version) : previous);
    for (const id of [...(draft.supersedes ?? []), ...(draft.conflicts ?? [])]) {
      if (id === previous.id || !ledger.revisions.some((e) => e.id === id)) throw new Error("知识关系必须指向其他已存在条目");
    }
    if (input.decision === "accept") {
      const byId = new Map(latestKnowledge(ledger).map((e) => [e.id, e]));
      const visit = (id: string, seen: Set<string>): void => {
        if (id === previous.id) throw new Error("知识替代关系不能形成循环");
        if (seen.has(id)) return;
        seen.add(id);
        for (const next of byId.get(id)?.supersedes ?? []) visit(next, seen);
      };
      for (const id of draft.supersedes ?? []) visit(id, new Set());
    }
    const revision: KnowledgeRevision = { ...draft, id: previous.id, revision: previous.revision + 1,
      decision: input.decision === "accept" ? "accepted" : input.decision === "reject" ? "rejected" : "candidate",
      origin: "human", rationale: input.note.trim(), createdAt: new Date().toISOString(),
      anchors: input.decision === "revise" ? bindEvidence(index, draft.evidence) : previous.anchors };
    ledger.revisions.push(revision);
    if(control?.beforeCommit)await control.beforeCommit();
    saveKnowledgeLedger(cfg, ledger);
    control?.committed?.(revision);
    control?.beforeProjection?.();
    publishKnowledge(index, cfg);
    return revision;
}
