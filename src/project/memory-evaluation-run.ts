/** E4a 本地控制组运行器；Java 对照：隔离夹具应用服务，复用原生管线而不读取 Gold。 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as http from "node:http";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Git } from "../git";
import { hash, safeJoin, isWithin } from "./paths";
import { assertCacheRoot } from "./cache-storage";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { assertIndexedBaseline } from "./baseline";
import { bindEvidence, domainFingerprint, knowledgeMemoryCandidates, saveKnowledgeLedger } from "./domain-store";
import { bindExperience, experienceMemoryCandidates, saveExperiences } from "./experience-store";
import { appendEvents } from "./events";
import { sourceChunks, lexicalChunks } from "./chunks";
import { assembleContext, prepareMemoryContext, retrievalScope } from "./context";
import { createScenarioSession } from "./scenario-session";
import { rankMemories } from "./memory-retrieval";
import { inspectProjectLanguages } from "./language-inspect";
import { planCacheMaintenance, reviewCacheMaintenance } from "./cache-maintenance-plan";
import { applyCacheMaintenance } from "./cache-quarantine-operations";
import { inspectMemoryEvaluation, writeEvaluationArtifact } from "./memory-evaluation-bundle";
import { controlMarker, controlReference, controlRule } from "./memory-evaluation-data";
import { EVALUATION_ARMS, scoreMemoryControl } from "./memory-evaluation-score";
import type { EvaluationArm, MemoryControlObservation } from "./memory-evaluation-score";
import type { ControlCorpus, ControlTask } from "./memory-evaluation-data";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { KnowledgeRevision } from "./domain-store";
import type { ExperienceRevision } from "./experience-store";

/**
 * 计算固定公开词汇特征，不读取案例 ID、修订引用或 Gold。
 * @param text 原向量客户端实际发送的合成文本。
 * @returns 固定六维非零向量；Java 对照：本地控制策略。
 * @remarks 只验收排序机制，不是训练模型或真实语义质量证明。
 */
export function fixedControlVector(text: string): number[] {
  const lower = text.toLowerCase();
  const concepts = [/refund|reimbursement|退款/, /amount|threshold|boundary|金额|边界/, /ledger|service|producer|consumer/, /format|screen/, /check|positive|inspect/];
  return [...concepts.map(pattern => pattern.test(lower) ? 1 : 0), 0.05];
}

interface LocalReceipt { inputBytes: number; hashes: string[] }
async function withLocalControlService<T>(action: (endpoint: string, receipts: LocalReceipt[]) => Promise<T>): Promise<T> {
  const receipts: LocalReceipt[] = [];
  const server = http.createServer(async (req, res) => {
    try {
      let size = 0; const chunks: Buffer[] = [];
      for await (const chunk of req) { size += chunk.length; if (size > 1000000) throw new Error("request too large"); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (req.method !== "POST" || req.url !== "/v1/embeddings" || body.model !== "fixed-local-feature-v1" || !Array.isArray(body.input) ||
        body.input.length > 16 || body.input.some((input: unknown) => typeof input !== "string")) throw new Error("invalid local protocol");
      const inputs = body.input as string[];
      receipts.push({ inputBytes: inputs.reduce((sum, input) => sum + Buffer.byteLength(input), 0), hashes: inputs.map(hash) });
      res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: fixedControlVector(text) })) }));
    } catch { res.statusCode = 400; res.end("invalid local control request"); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try { return await action(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, receipts); }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function fixture(directory: string, corpus: ControlCorpus, task: ControlTask): Promise<{ cfg: ProjectConfig; index: ProjectIndex; priority: string[]; inputHashes: Map<string, string>; markers: string[] }> {
  const source = corpus.sources.find(source => source.language === task.language)!;
  const root = path.join(directory, "source"), output = path.join(directory, "project-output");
  const git = new Git("git", 30000);
  for (const repo of ["api", "worker"]) {
    const location = path.join(root, repo); fs.mkdirSync(location, { recursive: true });
    await git.raw(location, ["-c", "init.templateDir=", "init", "--quiet"]);
  }
  fs.writeFileSync(safeJoin(root, `api/${source.path}`), source.text, { flag: "wx" });
  fs.writeFileSync(safeJoin(root, "worker/consumer.ts"), "export function acceptRefund(amount: number) { return amount > 0; }\n", { flag: "wx" });
  const cfg = parseProjectConfig({ root, output, projectId: `e4a-${task.id}`, contextChars: task.contextChars, maxReadFiles: 1, graph: { enabled: false },
    cacheMaintenance: { enabled: true, allowQuarantine: true }, memoryGovernance: { scenario: { mode: task.mode, maxFacts: 128, maxEntries: 64 } },
    ...(task.linked ? { services: [{ from: "api", to: "worker", reason: "synthetic producer-consumer control" }] } : {}) });
  const index = await buildProjectIndex(cfg), primary = `api/${source.path}`;
  writeEvaluationArtifact(directory, "language-observation.json", inspectProjectLanguages(index, cfg));
  const artifact = "reports/seed.json"; writeEvaluationArtifact(output, artifact, { version: 1, source: primary, kind: "synthetic-source-observation" });
  const events = appendEvents(cfg, [["api"], ["api", "worker"]].map(repositories => ({ kind: "audit" as const, repositories, source: artifact, summary: "Synthetic fixture source observation",
    occurredAt: "2026-11-04T00:00:00.000Z", outcome: "fixture-not-validation", evidence: repositories.length === 1 ? [`F:${primary}`] : [`F:${primary}`, "F:worker/consumer.ts"],
    artifact: { path: artifact, hash: hash(fs.readFileSync(safeJoin(output, artifact))) } })));
  const knowledge: KnowledgeRevision[] = [], experiences: ExperienceRevision[] = [], inputHashes = new Map<string, string>();
  for (const memory of corpus.memories) {
    const reference = controlReference(memory), body = `${memory.text}\nnonce ${controlMarker(memory.slot)}.`, scenarioRule = controlRule(memory.scenario);
    const evidence = memory.crossRepo ? [`F:${primary}`, "F:worker/consumer.ts"] : [`F:${primary}`];
    const metadata = { id: reference.split(":")[1]!, revision: 1, decision: memory.gate === "candidate" ? "candidate" as const : "accepted" as const,
      origin: "human" as const, rationale: "Synthetic fixture author specification; not a real human-reviewed business memory", createdAt: "2026-11-04T00:00:00.000Z",
      lifecycle: task.form === "no-eligible" || memory.gate === "archived" ? "archived" as const : "active" as const,
      ...(scenarioRule ? { scenarioRule } : {}) };
    if (memory.kind === "K") {
      const revision: KnowledgeRevision = { ...metadata, kind: "rule", title: memory.title, statement: body, evidence, uncertainties: [], anchors: bindEvidence(index, evidence) };
      if (memory.gate === "stale") revision.anchors[0]!.fingerprint = hash("older-source-version");
      knowledge.push(revision); inputHashes.set(hash(`rule\n${memory.title}\n${body}`), reference);
    } else {
      const draft = { title: memory.title, problem: "Inspect the implementation", conditions: ["Current observed source revision"], solution: body,
        contraindications: ["Unobserved or unrelated implementation"], repositories: memory.crossRepo ? ["api", "worker"] : ["api"], sourceEvents: [events[memory.crossRepo ? 1 : 0]!.id], evidence };
      const revision: ExperienceRevision = { ...draft, ...bindExperience(draft, index, cfg), ...metadata, project: cfg.projectId! };
      if (memory.gate === "stale") revision.anchors[0]!.fingerprint = hash("older-source-version");
      experiences.push(revision); inputHashes.set(hash(`${draft.title}\n${draft.problem}\n${draft.conditions.join("\n")}\n${draft.solution}\n${draft.contraindications.join("\n")}`), reference);
    }
  }
  saveKnowledgeLedger(cfg, { version: 2, revisions: knowledge, appliedOperations: [] }); saveExperiences(cfg, { version: 2, revisions: experiences, appliedOperations: [] });
  return { cfg, index, priority: [primary], inputHashes, markers: corpus.memories.map(memory => controlMarker(memory.slot)) };
}

function empty(task: ControlTask, arm: EvaluationArm): MemoryControlObservation {
  return { version: 1, taskId: task.id, arm, status: "failed", error: null, eligible: [], classifications: [], selected: [], material: [], presentMarkers: [], candidates: [],
    sourceHash: null, corpusHash: null, scopeHash: null, taskHash: null, resultHash: null, contextChars: null, budget: task.contextChars, elapsedMs: 0,
    embedding: { requests: 0, inputBytes: 0, inputHashes: [], encodedReferences: [], cacheHits: 0, cacheReferences: [], kind: arm === "lexical" ? "none" : "fixed-local-feature-v1" }, quarantine: "not-run" };
}

export interface MemoryEvaluationHooks { point?: (point: "before-arm" | "after-arm" | "before-publish", taskId?: string, arm?: EvaluationArm) => void }

/**
 * 按精确任务包执行本地四组对照，Gold 仅交给最后的独立评分器。
 * @param options 原任务包、所见 planHash 和独立运行目录父目录。
 * @param hooks 仅内部失败/来源变化验收，不从 CLI/配置加载。
 * @returns 有完整覆盖和错误的运行位置、原观测及独立指标。
 * @throws 初始绑定、输出边界或最终任务包变化时拒绝，保留完整失败产物。
 * @remarks 不读取业务配置、不执行样例代码、不调用真实服务商或生成模型。
 */
export async function runMemoryEvaluation(options: { bundle: string; expectedHash: string; output: string }, hooks: MemoryEvaluationHooks = {}) {
  if (!options || typeof options !== "object" || Object.keys(options).length !== 3 || Object.keys(options).some(key => !["bundle", "expectedHash", "output"].includes(key)) ||
    typeof options.bundle !== "string" || !options.bundle.trim() || typeof options.output !== "string" || !options.output.trim() ||
    typeof options.expectedHash !== "string" || !/^[a-f0-9]{64}$/.test(options.expectedHash)) throw new Error("评测运行需要精确任务包、planHash和输出，不接受外部服务参数");
  const bundle = inspectMemoryEvaluation(options.bundle, options.expectedHash); assertCacheRoot(options.output);
  const directory = safeJoin(options.output, randomUUID());
  if (isWithin(path.resolve(options.bundle), directory)) throw new Error("评测运行目录不能写入原任务包");
  fs.mkdirSync(options.output, { recursive: true }); assertCacheRoot(options.output);
  fs.mkdirSync(directory);
  writeEvaluationArtifact(directory, "manifest-start.json", { version: 1, status: "running", planHash: bundle.planHash, bundleHash: bundle.bundleHash, startedAt: new Date().toISOString() });
  for (const [name, value] of [["corpus", bundle.corpus], ["tasks", bundle.tasks], ["gold", bundle.gold], ["plan", bundle.plan]] as const) writeEvaluationArtifact(directory, `${name}.json`, value);
  const observations: MemoryControlObservation[] = [];
  const authorities: { cfg: ProjectConfig; index: ProjectIndex; ledger: string }[] = [];
  try {
    await withLocalControlService(async (endpoint, receipts) => {
      for (const task of bundle.tasks.tasks) {
        const taskDirectory = safeJoin(directory, task.id); fs.mkdirSync(taskDirectory);
        let prepared: Awaited<ReturnType<typeof fixture>> | undefined, preparationError: string | undefined;
        try { prepared = await fixture(taskDirectory, bundle.corpus, task); authorities.push({ cfg: prepared.cfg, index: prepared.index, ledger: domainFingerprint(prepared.cfg) }); }
        catch (error) { preparationError = `synthetic-fixture-preparation-failed: ${(error as Error).message.slice(0, 800)}`; }
        for (const arm of EVALUATION_ARMS) {
          const row = empty(task, arm), started = performance.now(), receiptStart = receipts.length;
          try {
            if (!prepared) throw new Error(preparationError);
            const { index, priority } = prepared;
            const cfg = parseProjectConfig({ ...prepared.cfg, rag: { maxChunks: 2000, embedding: { baseUrl: endpoint, model: "fixed-local-feature-v1", timeoutMs: 3000 },
              memory: { enabled: arm !== "lexical", maxEntries: 64, minSimilarity: 0.35 } } });
            const ledger = domainFingerprint(cfg);
            if (arm === "fixed-rebuilt") {
              const cold = observations.find(row => row.taskId === task.id && row.arm === "fixed-cold");
              if (cold?.status !== "completed") throw new Error("cold-control-unavailable");
              if (!cold.embedding.cacheReferences.length) row.quarantine = "not-needed";
              else {
                const plan = await planCacheMaintenance(cfg);
                const reviewed = await reviewCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, decision: "accept", note: "Isolated synthetic fixture query cache; no real project authorization" });
                const applied = await applyCacheMaintenance(cfg, { id: plan.plan.id, expectedHash: plan.planHash, approvalHash: reviewed.reviews.at(-1)!.approvalHash, operationId: plan.plan.id });
                if (applied.journal.status !== "complete") throw new Error("synthetic-query-quarantine-incomplete"); row.quarantine = "query-isolated";
              }
            }
            hooks.point?.("before-arm", task.id, arm);
            const session = createScenarioSession(index, cfg, task.task, task.query);
            const { chunks, oversizedLines } = sourceChunks(index), ranked = lexicalChunks(chunks, task.query);
            const scope = retrievalScope(index, cfg, ranked, priority), options = { priorityFiles: priority, task: task.task, scenarioSession: session };
            const eligibility = prepareMemoryContext(index, task.query, cfg, [], ranked, chunks.length, oversizedLines, options);
            const candidates = [...knowledgeMemoryCandidates(index, cfg, task.query, eligibility), ...experienceMemoryCandidates(index, cfg, task.query, scope.repositories, eligibility)];
            const memory = await rankMemories(cfg, task.query, candidates);
            eligibility.assert(index, cfg, task.query, scope.repositories); await session.verify();
            const context = assembleContext(index, task.query, cfg, [], ranked, chunks.length, oversizedLines, { ...options, memory, memoryEligibility: eligibility });
            hooks.point?.("after-arm", task.id, arm); await session.verify();
            if (domainFingerprint(cfg) !== ledger) throw new Error("synthetic-authority-changed");
            Object.assign(row, { status: "completed", sourceHash: hash(JSON.stringify(context.trace.selected)), corpusHash: ledger,
              scopeHash: hash(JSON.stringify([...scope.repositories].sort())), taskHash: hash(JSON.stringify(task)), resultHash: hash(context.text),
              contextChars: context.text.length, eligible: [...session.trace().eligibleReferences].sort(),
              classifications: session.trace().evaluations.map(evaluation => ({ reference: evaluation.memoryRef, result: evaluation.result })),
              selected: [...context.evidence].filter(reference => /^[KX]:/.test(reference)).sort(),
              material: [...new Set([...context.text.matchAll(/^\[([KX]:[a-f0-9]{24}:[1-9]\d*)\]/gm)].map(match => match[1]!))].sort(),
              presentMarkers: prepared.markers.filter(marker => context.text.includes(marker)),
              candidates: candidates.map(candidate => ({ reference: candidate.reference, textHash: hash(candidate.text), lexicalScore: candidate.lexicalScore })).sort((a, b) => a.reference.localeCompare(b.reference)) });
            row.embedding.cacheHits = memory?.trace.cacheHits ?? 0; row.embedding.cacheReferences = memory?.trace.cacheReferences ?? [];
            writeEvaluationArtifact(taskDirectory, `${arm}-context.json`, { text: context.text, trace: context.trace });
          } catch (error) { row.error = (error as Error).message.slice(0, 1000); row.status = "failed"; }
          finally {
            const calls = receipts.slice(receiptStart), hashes = [...new Set(calls.flatMap(call => call.hashes))].sort();
            row.embedding.requests = calls.length; row.embedding.inputBytes = calls.reduce((sum, call) => sum + call.inputBytes, 0); row.embedding.inputHashes = hashes;
            row.embedding.encodedReferences = [...new Set(hashes.map(hash => prepared?.inputHashes.get(hash)).filter((reference): reference is string => !!reference))].sort();
            row.elapsedMs = performance.now() - started; observations.push(row); writeEvaluationArtifact(taskDirectory, `${arm}-observation.json`, row);
          }
        }
      }
    });
    hooks.point?.("before-publish");
    if (inspectMemoryEvaluation(options.bundle, options.expectedHash).bundleHash !== bundle.bundleHash) throw new Error("评测任务包在运行期间变化，不能发布成功");
    for (const authority of authorities) {
      await assertIndexedBaseline(authority.index, authority.cfg);
      if (domainFingerprint(authority.cfg) !== authority.ledger) throw new Error("评测权威材料在运行期间变化，不能发布成功");
    }
    const summary = scoreMemoryControl(observations, bundle.gold);
    writeEvaluationArtifact(directory, "observations.json", observations); writeEvaluationArtifact(directory, "metrics.json", summary);
    const status = summary.failedObservations || summary.validPairs !== summary.cases ? "failed" : "completed";
    writeEvaluationArtifact(directory, "manifest.json", { version: 1, status, finishedAt: new Date().toISOString(), planHash: bundle.planHash, bundleHash: bundle.bundleHash, cases: bundle.tasks.tasks.length, realEmbedding: "not-run", realTasks: "not-provided" });
    return { directory, status, summary };
  } catch (error) {
    writeEvaluationArtifact(directory, "failure.json", { version: 1, status: "failed", message: (error as Error).message.slice(0, 1000), observations: observations.length }); throw error;
  }
}
