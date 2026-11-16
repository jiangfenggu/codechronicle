import type { MemoryReviewInput, ExactMemoryReviewControl } from "./memory-review-types";
/**
 * 工程经验应用服务：从真实事件和源码提取候选，人工审核决定长期记忆。
 * 明确单仓库 scope 与操作者意图分别作为入口元数据，场景复核先于候选写入。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { atomicWrite, withProjectLock, validateOutput, hash } from "./paths";
import { assertIndexedBaseline, curatedFingerprint } from "./baseline";
import { domainFingerprint } from "./domain-store";
import { selectEvents, loadEvents, projectIdentity } from "./events";
import { bindExperience, experienceId, experienceIsCurrent, experienceValidation, latestExperiences, loadExperiences, parseExperienceDraft, saveExperiences, type ExperienceRevision } from "./experience-store";
import { ragContext } from "./rag";
import { jsonObject, modelInstructions, noteDroppedReads, READ_PLAN_RULES, requestReadPlan, validatedModelOutput } from "./model";
import { taskFingerprint } from "./policies";
import { publishKnowledge } from "./knowledge";
import type { Model, ProjectConfig, ProjectIndex, ScenarioTaskDeclaration } from "./types";
import { createExternalSession } from "./external/session";
import { assertModelMemoryDraft, prepareMemoryRevisionDraft, revisionMemoryStatus } from "./memory-ledger";
import { createScenarioSession } from "./scenario-session";

/**
 * 从真实工程事件与已读取源码显式提取经验候选，保留原账本版本及操作回执。
 * @param index 当前源码及历史基线。
 * @param cfg 已校验项目配置；v2 新候选由系统赋予 active，模型不能设置场景治理权限。
 * @param scope 本次允许的单个已索引仓库 ID。
 * @param topic 操作者指定的经验主题。
 * @param model 只返回文本 JSON 的模型适配器，不拥有人工审核权限。
 * @param declaration 可选操作者意图；真实单仓库 scope 单独作为可信入口元数据。
 * @returns 独立提取目录、新候选 ID 和已存在历史导致的跳过数量。
 * @throws 事件/证据越界、模型自授规则、基线或配置变化、容量及保存失败时抛错，不部分追加。
 * @remarks Java 对照：应用服务先核验证据，再协调 Repository 保存候选，验证事件不等于当前测试通过。
 */
export async function extractExperiences(index: ProjectIndex, cfg: ProjectConfig, scope: string, topic: string, model: Model, declaration?: ScenarioTaskDeclaration): Promise<{ directory: string; created: string[]; skipped: number }> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    if (!index.repositories.some((r) => r.id === scope)) throw new Error("experience-extract的scope必须是一个已索引仓库ID");
    // 声明先独立校验；事件缺失或真实 scope 优先都不能掩盖未知声明仓库。
    const scenario = createScenarioSession(index, cfg, "experience-extract", `${scope} ${topic}`, declaration, { explicitRepositories: [scope] });
    const domain = domainFingerprint(cfg), curated = curatedFingerprint(cfg), task = taskFingerprint(cfg);
    const selected = selectEvents(index, cfg, topic, new Set([scope]), Math.floor(cfg.contextChars * 0.2));
    if (!selected.events.length) throw new Error("没有匹配且可追溯的工程事件；先索引、审查或生成验证提案");
    const directory = path.join(cfg.output, "knowledge", "experience-extractions", randomUUID()); fs.mkdirSync(directory, { recursive: true });
    const external = createExternalSession(index, cfg, "experience-extract");
    const manifest = { projectId: index.projectId, external: external?.summary(), status: "running", domain, curated, task, scope, sourceEvents: selected.events.map((e) => e.id), created: [] as string[] };
    let skipped = 0;
    try {
      const bounded = { ...cfg, contextChars: Math.floor(cfg.contextChars * 0.8) };
      const options = { task: "experience-extract" as const, externalSession: external, scenarioSession: scenario };
      const first = await ragContext(index, `${scope} ${topic}`, bounded, [], options);
      const instructions = `${modelInstructions(cfg)}\n任务：从真实工程事件归纳工程经验候选。仓库仅限${scope}。主题：${topic}\n${selected.text}\n`;
      const plan = await requestReadPlan(model, cfg, index, instructions + `选择补读源码，返回 {"readFiles":[],"keywords":[]}。${READ_PLAN_RULES}\n` + first.text);
      const context = await ragContext(index, `${scope} ${topic}`, bounded, plan.reads, { ...options, searchTerms: plan.keywords });
      noteDroppedReads(context.trace, plan.dropped);
      atomicWrite(path.join(directory, "retrieval.json"), JSON.stringify({ events: selected.events, traces: [first.trace, context.trace] }, null, 2));
      const drafts = await validatedModelOutput(model, cfg, instructions + '返回 {"entries":[{"title":"具体经验","problem":"问题","conditions":["适用条件含服务/版本约束"],"solution":"方法",' +
        '"contraindications":["不适用条件或反例"],"repositories":["仓库ID"],"sourceEvents":["E:..."],"evidence":["F:..."]}]}。最多10条。' +
        '只引用本次提供的事件和已读F/C证据；失败只能作为避坑经验，不得自称测试成功、人工采纳或已经合并；不接受或覆盖现有知识。\n' + context.text, (raw) => {
        const answer = jsonObject(raw);
        if (!Array.isArray(answer.entries) || answer.entries.length > 10) throw new Error("经验entries必须为最多10条数组");
        const parsed = answer.entries.map((entry: unknown) => { assertModelMemoryDraft(entry); return parseExperienceDraft(entry); });
        for (const draft of parsed) if (draft.repositories.some((r) => r !== scope) || draft.sourceEvents.some((id) => !selected.events.some((e) => e.id === id)) ||
          draft.evidence.some((ref) => !context.evidence.has(ref))) throw new Error("经验引用了未读取或越界的证据/事件");
        return parsed;
      });
      await external?.verify();
      await assertIndexedBaseline(index, cfg);
      if (domain !== domainFingerprint(cfg) || curated !== curatedFingerprint(cfg) || task !== taskFingerprint(cfg)) throw new Error("知识或配置在提取期间变化，请重试");
      await scenario.verify();
      scenario.save(directory);
      const ledger = loadExperiences(cfg);
      const existing = new Set(ledger.revisions.flatMap((e) => [e.id, experienceId(e)]));
      const revisions: ExperienceRevision[] = [];
      for (const draft of drafts) {
        const id = experienceId(draft);
        if (existing.has(id)) { skipped++; continue; } existing.add(id);
        revisions.push({ ...draft, ...(ledger.version !== 1 ? { lifecycle: "active" as const } : {}),
          id, project: projectIdentity(cfg), revision: 1, decision: "candidate", origin: "model", rationale: "",
          createdAt: new Date().toISOString(), ...bindExperience(draft, index, cfg) });
      }
      atomicWrite(path.join(directory, "candidates.json"), JSON.stringify(revisions, null, 2));
      if (revisions.length) saveExperiences(cfg, { ...ledger, revisions: [...ledger.revisions, ...revisions] });
      manifest.created = revisions.map((e) => e.id); manifest.status = "completed";
      publishKnowledge(index, cfg);
      return { directory, created: manifest.created, skipped };
    } catch (e) { manifest.status = "failed"; throw e; }
    finally {
      scenario.save(directory);
      manifest.external = external?.summary();
      external?.save(directory);
      atomicWrite(path.join(directory, "manifest.json"), JSON.stringify(manifest, null, 2));
    }
  });
}

/**
 * 查看经验最新修订或完整历史，并分别说明证据、记录验证和治理资格。
 * @param index 当前项目索引。
 * @param cfg 确定稳定项目身份与经验账本的配置。
 * @param id 可选经验 ID；省略时只列最新修订。
 * @returns 可序列化条目与 memoryStatus；v1 的 active/legacy-text 只作为只读兼容说明。
 * @throws 基线不符、记录损坏或指定条目不存在时抛错。
 */
export async function listExperiences(index: ProjectIndex, cfg: ProjectConfig, id?: string): Promise<unknown> {
  validateOutput(cfg.root, cfg.output);
  return withProjectLock(cfg.output, async () => {
    await assertIndexedBaseline(index, cfg);
    const ledger = loadExperiences(cfg), events = loadEvents(cfg);
    const entries = id ? ledger.revisions.filter((e) => e.id === id) : latestExperiences(ledger);
    if (id && !entries.length) throw new Error("工程经验不存在");
    return entries.map((e) => ({ ...e, current: experienceIsCurrent(e, index, cfg, events), validation: experienceValidation(e, events),
      memoryStatus: revisionMemoryStatus(e) }));
  });
}

/**
 * 人工审核精确经验修订；修改正文或规则先追加 candidate，再单独接受。
 * @param index 当前索引；revise 同时重新核验源码与工程事件锚点。
 * @param cfg 项目配置；保留当前账本版本与所有 appliedOperations。
 * @param input 经验 ID、精确修订、决定、理由及 revise 所需完整正文草稿。
 * @returns 新修订；省略治理字段不放宽原规则，operationId 不从上一修订复制。
 * @throws 陈旧审核、依据过期、非法规则、未迁移 v1 治理字段或保存失败时抛错。
 * @remarks Java 对照：项目锁内的应用命令，人工接受并不自动证明经验在本次任务适用。
 */
export async function reviewExperience(index: ProjectIndex, cfg: ProjectConfig, input: MemoryReviewInput): Promise<ExperienceRevision> {
  validateOutput(cfg.root,cfg.output);
  return withProjectLock(cfg.output,()=>reviewExperienceLocked(index,cfg,input));
}

/**
 * 精确审核入口：与旧 CLI 共用同一锁内实现，额外绑定操作者所见摘要。
 * @param control 内部绑定及提交观察，不接受客户端函数。
 * @returns 原生新修订；投影失败仍抛错，由命令层区分权威提交与展示。
 */
export async function reviewExperienceExact(index:ProjectIndex,cfg:ProjectConfig,input:MemoryReviewInput,control:ExactMemoryReviewControl):Promise<ExperienceRevision>{
  validateOutput(cfg.root,cfg.output);
  return withProjectLock(cfg.output,()=>reviewExperienceLocked(index,cfg,input,control));
}

/** 调用者已持原生项目锁；不再嵌套获取锁，也不复制一套 Web 资格算法。 */
async function reviewExperienceLocked(index:ProjectIndex,cfg:ProjectConfig,input:MemoryReviewInput,control?:ExactMemoryReviewControl):Promise<ExperienceRevision>{
    await assertIndexedBaseline(index, cfg);
    if (!input.note.trim() || input.note.length > 4000 || !["accept", "reject", "revise"].includes(input.decision)) throw new Error("经验审核需要有效决定和不超过4000字符的理由");
    const ledger = loadExperiences(cfg), previous = latestExperiences(ledger).find((e) => e.id === input.id);
    if (!previous || previous.revision !== input.revision) throw new Error("经验不存在或修订版本已变化");
    if(control&&(!/^[a-f0-9]{64}$/.test(control.recordHash)||hash(JSON.stringify(previous))!==control.recordHash))throw new Error("所见完整修订摘要已变化，请重新查看后审核");
    if (input.decision === "accept" && !experienceIsCurrent(previous, index, cfg)) throw new Error("经验依据已过期，请先修订并核对");
    const draft = parseExperienceDraft(input.decision === "revise"
      ? prepareMemoryRevisionDraft(previous, input.draft, ledger.version) : previous);
    const anchors = input.decision === "revise" ? bindExperience(draft, index, cfg) : { anchors: previous.anchors, eventAnchors: previous.eventAnchors };
    const entry: ExperienceRevision = { ...draft, ...anchors, id: previous.id, revision: previous.revision + 1, project: projectIdentity(cfg),
      decision: input.decision === "accept" ? "accepted" : input.decision === "reject" ? "rejected" : "candidate", origin: "human", rationale: input.note.trim(), createdAt: new Date().toISOString() };
    ledger.revisions.push(entry);
    if(control?.beforeCommit)await control.beforeCommit();
    saveExperiences(cfg, ledger);
    control?.committed?.(entry);
    control?.beforeProjection?.();
    publishKnowledge(index, cfg); return entry;
}
