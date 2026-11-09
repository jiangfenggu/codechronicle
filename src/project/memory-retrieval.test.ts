/**
 * 自有知识 K / 工程经验 X 的语义检索回归测试。
 *
 * 所有源码、账本和 HTTP 响应均由测试构造，不调用真实模型或外部服务。
 * 固定向量只用于证明检索流程和门禁正确，不能据此推断真实模型的召回质量。
 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { rankMemories } from "./memory-retrieval";
import { ragContext } from "./rag";
import {
  acceptedKnowledgeContext,
  bindEvidence,
  knowledgeId,
  saveKnowledgeLedger,
  type KnowledgeRevision,
} from "./domain-store";
import {
  acceptedExperienceContext,
  bindExperience,
  experienceId,
  saveExperiences,
  type ExperienceRevision,
} from "./experience-store";
import { loadEvents, recordArtifactEvents } from "./events";
import { projectIdentity } from "./identity";
import { hash } from "./paths";
import type { MemoryCandidate, ProjectConfig, ProjectIndex } from "./types";

/** 单个测试独占的临时工程；类似 Java 测试中的 fixture / 测试上下文对象。 */
interface Fixture {
  /** 临时工程和输出目录的共同父目录；清理范围仅限此处。 */
  base: string;
  /** 待索引的合成源码目录。 */
  root: string;
  /** 已解析的项目配置，可在测试中单独调整。 */
  cfg: ProjectConfig;
  /** 与初始合成源码对应的索引。 */
  index: ProjectIndex;
}

/** 本地模拟服务记录的调用，用于检查发送边界及缓存是否命中。 */
interface EmbeddingService {
  /** 操作系统随机分配的回环地址，不使用真实服务地址。 */
  baseUrl: string;
  /** 收到的请求数量；重复查询命中缓存时不应增加。 */
  requests: number;
  /** 所有请求中的文本输入，用于确认被过滤的记忆没有发出。 */
  inputs: string[];
}

/** 模拟向量服务的行为选项。 */
interface EmbeddingBehavior {
  /** 指定 HTTP 错误，例如 503；省略表示返回正常响应。 */
  status?: number;
  /** 生成确定性的测试向量；下标便于构造维度不一致的响应。 */
  vector?: (input: string, index: number) => number[];
  /** 请求到达后执行测试安排的并发变化，模拟 await 期间人工修改账本或产物。 */
  onRequest?: (inputs: readonly string[]) => void;
}

/**
 * 创建临时源码及索引，执行测试后统一清理。
 *
 * @param action 使用临时工程的异步测试函数。
 * @returns 测试及清理全部完成后兑现的 Promise；类似 CompletableFuture<Void>。
 * @throws 测试断言、建库或文件操作失败时向测试运行器传播异常。
 *
 * finally 相当于 Java 的 finally；删除前再次核对绝对路径及专用目录前缀，
 * 防止变量意外改变后递归删除其它目录。
 */
async function withFixture(action: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "memory-retrieval-"));
  try {
    const root = path.join(base, "source");
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, "main.ts"), "export const amount = 1;\n");
    fs.writeFileSync(path.join(root, "stale.ts"), "export const previous = 1;\n");
    const cfg = parseProjectConfig({
      root,
      output: path.join(base, "out"),
      projectId: "memory-test-project",
      contextChars: 30000,
      graph: { enabled: false },
    });
    const index = await buildProjectIndex(cfg);
    await action({ base, root, cfg, index });
  } finally {
    const target = path.resolve(base);
    assert.equal(path.dirname(target), path.resolve(os.tmpdir()));
    assert.ok(path.basename(target).startsWith("memory-retrieval-"));
    fs.rmSync(target, { recursive: true, force: true });
  }
}

/**
 * 从模拟服务收到的 JSON 中提取文本数组，同时检查运行时类型。
 *
 * @param body HTTP 请求正文。
 * @returns embedding API 中的 input 文本数组。
 * @throws 请求缺字段或字段类型错误时触发断言。
 *
 * unknown 类似“尚未验证类型的 Object”；只有完成 typeof / Array.isArray
 * 检查后才使用字段，避免把类型断言误当成 Java 的运行时类型转换。
 */
function embeddingInputs(body: string): string[] {
  const raw: unknown = JSON.parse(body);
  assert.ok(raw && typeof raw === "object" && "input" in raw);
  assert.ok(Array.isArray(raw.input));
  return raw.input.map((value: unknown) => {
    assert.ok(typeof value === "string");
    return value;
  });
}

/**
 * 启动仅绑定 127.0.0.1 的 OpenAI-compatible 模拟向量端点。
 *
 * @param action 使用临时端点的异步测试函数。
 * @param behavior 可选错误码及向量生成策略。
 * @returns 测试执行及 HTTP 连接清理完成后的 Promise。
 * @throws 服务无法监听或测试断言失败时传播异常。
 */
async function withEmbeddingService(
  action: (service: EmbeddingService) => Promise<void>,
  behavior: EmbeddingBehavior = {},
): Promise<void> {
  const trace: EmbeddingService = { baseUrl: "", requests: 0, inputs: [] };
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      trace.requests++;
      const inputs = embeddingInputs(Buffer.concat(chunks).toString("utf8"));
      trace.inputs.push(...inputs);
      behavior.onRequest?.(inputs);
      if (behavior.status !== undefined) {
        response.statusCode = behavior.status;
        response.end("PRIVATE_PROVIDER_RESPONSE_DO_NOT_EXPOSE");
        return;
      }
      const data = inputs.map((input, index) => ({
        index,
        embedding: behavior.vector?.(input, index) ?? [1, 0],
      }));
      // 故意逆序返回，要求生产客户端按 index 关联输入，不能依赖响应顺序。
      response.end(JSON.stringify({ data: data.reverse() }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  trace.baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  try {
    await action(trace);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/**
 * 给合成项目配置测试端点及显式记忆开关。
 * @param cfg 被修改的测试配置。
 * @param baseUrl 当前测试的本地模拟地址。
 * @param enabled 是否启用记忆语义检索，默认开启。
 */
function configureEmbedding(cfg: ProjectConfig, baseUrl: string, enabled = true): void {
  cfg.rag = {
    maxChunks: 20,
    embedding: { baseUrl, model: "memory-test-model", timeoutMs: 2000 },
    memory: { enabled, maxEntries: 2000, minSimilarity: 0.35 },
  };
}

/**
 * 构造具有真实索引证据绑定的知识修订，供检索门禁测试使用。
 * @param index 用于绑定证据的合成索引。
 * @param title 测试专用标题，同时决定稳定知识 ID。
 * @param overrides 要模拟的状态、证据或关系；仅修改此内存对象。
 * @returns 尚未落盘的完整知识修订。
 */
function knowledge(
  index: ProjectIndex,
  title: string,
  overrides: Partial<KnowledgeRevision> = {},
): KnowledgeRevision {
  const evidence = overrides.evidence ?? ["F:root/main.ts"];
  const draft = {
    kind: "rule" as const,
    title,
    statement: "Captured funds may be reimbursed once.",
    evidence,
    uncertainties: [],
  };
  return {
    ...draft,
    id: knowledgeId(draft),
    revision: 1,
    decision: "accepted",
    origin: "human",
    rationale: "Synthetic reviewer checked the source.",
    createdAt: "2026-11-03T00:00:00.000Z",
    anchors: bindEvidence(index, evidence),
    ...overrides,
  };
}

/**
 * 返回某条合成经验的依据产物路径。
 * @param cfg 当前项目配置。
 * @param title 经验标题，用哈希避免标题成为任意文件路径。
 * @returns 项目输出目录内的 JSON 产物绝对路径。
 */
function artifactPath(cfg: ProjectConfig, title: string): string {
  return path.join(cfg.output, "test-artifacts", `${hash(title)}.json`);
}

/**
 * 构造绑定源码、真实工程事件及产物哈希的经验修订。
 *
 * @param index 包含目标仓库和源码的合成索引。
 * @param cfg 项目配置，产物和工程事件写入该测试的独立输出目录。
 * @param title 用于追踪是否被发送给 embedding API 的唯一标题。
 * @param repository 经验所属仓库；默认 root。
 * @param fileId 证据文件 ID；默认使用该仓库的 main.ts。
 * @returns 尚未写入经验账本、但已绑定来源事件的完整修订。
 * @throws 证据或事件不属于指定仓库时由绑定函数拒绝。
 */
function experience(
  index: ProjectIndex,
  cfg: ProjectConfig,
  title: string,
  repository = "root",
  fileId = `${repository}/main.ts`,
): ExperienceRevision {
  const artifact = artifactPath(cfg, title);
  fs.mkdirSync(path.dirname(artifact), { recursive: true });
  fs.writeFileSync(artifact, JSON.stringify({ privateBody: `ARTIFACT_BODY_${title}` }));
  recordArtifactEvents(cfg, artifact, [{
    kind: "audit",
    repositories: [repository],
    source: "synthetic-memory-audit",
    summary: title,
    outcome: "needs-verification",
    evidence: [`F:${fileId}`],
  }]);
  const event = loadEvents(cfg).find((entry) => entry.summary === title);
  assert.ok(event);
  const draft = {
    title,
    problem: "Repeated reimbursement can return the same funds twice.",
    conditions: ["A payment was captured."],
    solution: "Check the recorded reimbursement before returning funds.",
    contraindications: ["Unsettled authorizations require a different operation."],
    repositories: [repository],
    sourceEvents: [event.id],
    evidence: [`F:${fileId}`],
  };
  return {
    ...draft,
    id: experienceId(draft),
    revision: 1,
    project: projectIdentity(cfg),
    createdAt: "2026-11-03T00:00:00.000Z",
    decision: "accepted",
    origin: "human",
    rationale: "Synthetic reviewer checked the conditions and artifact.",
    ...bindExperience(draft, index, cfg),
  };
}

/** 只供纯排序测试使用的有效候选；真实入口必须先执行账本门禁。 */
const candidates: MemoryCandidate[] = [{
  reference: `K:${"a".repeat(24)}:1`,
  kind: "knowledge",
  text: "Approved reimbursement policy",
  lexicalScore: 0,
}];

test("记忆语义开关须显式开启，参数错误在配置阶段拒绝", async () => withFixture(async (f) => {
  const base = { root: f.root, output: f.cfg.output };
  const disabled = parseProjectConfig({ ...base, rag: { memory: { enabled: false } } });
  assert.deepEqual(disabled.rag?.memory, { enabled: false, maxEntries: 2000, minSimilarity: 0.35 });
  assert.throws(() => parseProjectConfig({ ...base, rag: { memory: { enabled: true } } }), /embedding|向量/);
  for (const memory of [
    true,
    { enabled: "true" },
    { enabled: false, maxEntries: 0 },
    { enabled: false, maxEntries: 1.5 },
    { enabled: false, minSimilarity: -0.1 },
    { enabled: false, minSimilarity: 1.1 },
    { enabled: false, minSimilarity: "0.5" },
    { enabled: false, minSimilarity: null },
    { enabled: false, unsupportedOption: true },
  ]) {
    assert.throws(() => parseProjectConfig({ ...base, rag: { memory } }), /memory|记忆|语义|配置/);
  }
}));

test("缺省或关闭记忆语义检索时不发请求，旧源码向量配置不会发送 K/X 正文", async () => withFixture(async (f) => {
  const entry = knowledge(f.index, "PRIVATE_KNOWLEDGE_MARKER");
  const lesson = experience(f.index, f.cfg, "PRIVATE_EXPERIENCE_MARKER");
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson] });
  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl, false);
    assert.equal(await rankMemories(f.cfg, "退款", candidates), undefined);
    delete f.cfg.rag!.memory;
    assert.equal(await rankMemories(f.cfg, "退款", candidates), undefined);
    assert.equal(service.requests, 0);

    // 源码 embedding 原本就能联网；这里检查发送内容，不能把“总请求数非零”误判为记忆泄漏。
    await ragContext(f.index, "退款", f.cfg);
    f.cfg.rag!.memory = { enabled: false, maxEntries: 2000, minSimilarity: 0.35 };
    await ragContext(f.index, "退款", f.cfg);
    assert.ok(service.requests > 0);
    assert.ok(service.inputs.every((input) => !input.includes(entry.title) && !input.includes(lesson.title)));
  });
}));

test("开启语义检索后零关键词重合的 K/X 可进入上下文，仍保留原修订引用和预算", async () => withFixture(async (f) => {
  const entry = knowledge(f.index, "Funds reimbursement policy");
  const lesson = experience(f.index, f.cfg, "Prevent duplicate reimbursements");
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson] });
  assert.deepEqual(acceptedExperienceContext(f.index, f.cfg, "退款", new Set(["root"]), 5000).evidence, []);

  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const context = await ragContext(f.index, "退款", f.cfg);
    const expected = [`K:${entry.id}:1`, `X:${lesson.id}:1`];
    for (const reference of expected) assert.ok(context.evidence.has(reference));
    assert.ok(context.trace.memory);
    assert.equal(context.trace.memory.strategy, "lexical+embedding-rrf");
    assert.deepEqual(context.trace.memory.selected.map((rank) => rank.reference).sort(), expected.sort());
    assert.ok(context.trace.memory.selected.every((rank) => rank.lexicalScore === 0 && rank.semanticScore >= 0.35));
    assert.equal(context.text.length, context.trace.contextChars);
    assert.ok(context.text.length <= f.cfg.contextChars);
    assert.ok(service.inputs.every((input) => !input.includes("ARTIFACT_BODY_")));
    assert.ok(!JSON.stringify(context.trace.memory).includes(service.baseUrl));
  }, {
    vector: (input) => input === "退款" || /reimburs|Captured funds/i.test(input) ? [1, 0] : [0, 1],
  });
}));

test("审核、冲突替代、仓库和有效性门禁在记忆文本发送前执行", async () => withFixture(async (f) => {
  const source = f.index.files.find((file) => file.id === "root/main.ts");
  assert.ok(source);
  const original: ProjectIndex = {
    ...f.index,
    repositories: [...f.index.repositories, { id: "other", root: path.join(f.root, "other"), git: false, head: null }],
    files: [...f.index.files, { ...source, id: "other/main.ts", repo: "other" }],
  };
  const accepted = knowledge(original, "ALLOWED_KNOWLEDGE");
  const candidate = knowledge(original, "FORBIDDEN_CANDIDATE_K", { decision: "candidate" });
  const rejected = knowledge(original, "FORBIDDEN_REJECTED_K", { decision: "rejected" });
  const replaced = knowledge(original, "FORBIDDEN_SUPERSEDED_K");
  const replacement = knowledge(original, "FORBIDDEN_STALE_REPLACEMENT_K", {
    evidence: ["F:root/stale.ts"],
    supersedes: [replaced.id],
  });
  const conflicted = knowledge(original, "FORBIDDEN_CONFLICT_K");
  const conflicting = knowledge(original, "FORBIDDEN_CONFLICTING_K", { conflicts: [conflicted.id] });
  saveKnowledgeLedger(f.cfg, {
    version: 1,
    revisions: [accepted, candidate, rejected, replaced, replacement, conflicted, conflicting],
  });

  const allowed = experience(original, f.cfg, "ALLOWED_EXPERIENCE");
  const candidateX = { ...experience(original, f.cfg, "FORBIDDEN_CANDIDATE_X"), decision: "candidate" as const };
  const rejectedX = { ...experience(original, f.cfg, "FORBIDDEN_REJECTED_X"), decision: "rejected" as const };
  const other = experience(original, f.cfg, "FORBIDDEN_OTHER_REPOSITORY_X", "other");
  const staleSource = experience(original, f.cfg, "FORBIDDEN_STALE_SOURCE_X", "root", "root/stale.ts");
  const staleArtifact = experience(original, f.cfg, "FORBIDDEN_STALE_ARTIFACT_X");
  saveExperiences(f.cfg, { version: 1, revisions: [allowed, candidateX, rejectedX, other, staleSource, staleArtifact] });
  fs.appendFileSync(artifactPath(f.cfg, staleArtifact.title), " ");
  const current: ProjectIndex = {
    ...original,
    files: original.files.map((file) => file.id === "root/stale.ts" ? { ...file, hash: hash("changed source") } : file),
  };

  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const context = await ragContext(current, "退款", f.cfg, [], { priorityFiles: ["root/main.ts"] });
    assert.ok(context.evidence.has(`K:${accepted.id}:1`));
    assert.ok(context.evidence.has(`X:${allowed.id}:1`));
    assert.equal(context.trace.memory?.eligibleKnowledge, 1);
    assert.equal(context.trace.memory?.eligibleExperiences, 1);
    assert.ok(service.inputs.some((input) => input.includes("ALLOWED_KNOWLEDGE")));
    assert.ok(service.inputs.some((input) => input.includes("ALLOWED_EXPERIENCE")));
    assert.ok(service.inputs.every((input) => !input.includes("FORBIDDEN_") && !input.includes("ARTIFACT_BODY_")));
    assert.ok(!context.text.includes("FORBIDDEN_"));
  });
}));

test("错误项目身份的经验账本拒绝读取，不能作为语义候选发送", async () => withFixture(async (f) => {
  const lesson = experience(f.index, f.cfg, "FOREIGN_PROJECT_MEMORY");
  // 正常保存入口现在提前拒绝错误身份；直接污染磁盘，仍验证检索不会发送损坏账本。
  const ledgerFile = path.join(f.cfg.output, "knowledge", "experiences.json");
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.writeFileSync(ledgerFile, JSON.stringify({ version: 1, revisions: [{ ...lesson, project: "another-project" }] }));
  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    await assert.rejects(() => ragContext(f.index, "退款", f.cfg), /作用域|项目|身份/);
    assert.ok(service.inputs.every((input) => !input.includes(lesson.title)));
  });
}));

test("记忆排序按 K/X 独立融合，相似度阈值不能当成自动适用判断", async () => withFixture(async (f) => {
  const inputs: MemoryCandidate[] = [
    { reference: `K:${"1".repeat(24)}:1`, kind: "knowledge", text: "lexical match", lexicalScore: 3 },
    { reference: `K:${"2".repeat(24)}:1`, kind: "knowledge", text: "semantic positive", lexicalScore: 0 },
    { reference: `X:${"3".repeat(24)}:1`, kind: "experience", text: "semantic positive", lexicalScore: 0 },
    { reference: `X:${"4".repeat(24)}:1`, kind: "experience", text: "below threshold", lexicalScore: 0 },
    { reference: `X:${"5".repeat(24)}:1`, kind: "experience", text: "negative similarity", lexicalScore: 0 },
  ];
  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const result = await rankMemories(f.cfg, "query", inputs);
    assert.ok(result);
    const byId = new Map(result.ranks.map((rank) => [rank.reference, rank]));
    assert.ok(byId.get(inputs[0]!.reference)!.score > 0);
    assert.ok(byId.get(inputs[1]!.reference)!.score > 0);
    assert.equal(byId.get(inputs[1]!.reference)!.score, byId.get(inputs[2]!.reference)!.score);
    assert.equal(byId.get(inputs[3]!.reference)!.score, 0);
    assert.equal(byId.get(inputs[4]!.reference)!.score, 0);
    assert.deepEqual(result.trace.selected, []);
  }, {
    vector: (input) => input === "query" || input === "semantic positive" ? [1, 0]
      : input === "below threshold" ? [0.2, 0.98]
        : input === "negative similarity" ? [-1, 0] : [0, 1],
  });
}));

test("相同记忆文本复用缓存，项目身份、模型或正文改变后重新计算", async () => withFixture(async (f) => {
  await withEmbeddingService(async (service) => {
    // 不写项目身份账本，仅用显式 projectId 检查同一个缓存根下的命名空间隔离。
    const cfg = { ...f.cfg, output: path.join(f.base, "cache-only"), projectId: "first-project" };
    configureEmbedding(cfg, service.baseUrl);
    const first = await rankMemories(cfg, "refund", candidates);
    assert.ok(first);
    assert.equal(service.requests, 1);
    const cached = await rankMemories(cfg, "refund", candidates);
    assert.ok(cached);
    assert.equal(service.requests, 1);
    assert.ok(cached.trace.cacheHits >= 2);

    cfg.rag!.embedding!.model = "second-fixed-model";
    await rankMemories(cfg, "refund", candidates);
    assert.equal(service.requests, 2);
    cfg.projectId = "second-project";
    await rankMemories(cfg, "refund", candidates);
    assert.equal(service.requests, 3);
    await rankMemories(cfg, "refund", [{ ...candidates[0]!, text: "Changed approved policy" }]);
    assert.equal(service.requests, 4);
  });
}));

test("没有有效记忆时不调用向量服务，候选超过上限时在网络前明确失败", async () => withFixture(async (f) => {
  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const empty = await rankMemories(f.cfg, "refund", []);
    assert.ok(empty);
    assert.deepEqual(empty.ranks, []);
    assert.equal(service.requests, 0);
    f.cfg.rag!.memory!.maxEntries = 1;
    await assert.rejects(() => rankMemories(f.cfg, "refund", [
      ...candidates,
      { ...candidates[0]!, reference: `X:${"b".repeat(24)}:1`, kind: "experience" },
    ]), /maxEntries|上限|超过/);
    assert.equal(service.requests, 0);
    delete f.cfg.rag!.embedding;
    await assert.rejects(() => rankMemories(f.cfg, "refund", candidates), /embedding|向量/);
    assert.equal(service.requests, 0);
  });
}));

test("记忆向量服务失败不会静默降级，也不泄漏服务响应正文", async () => withFixture(async (f) => {
  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    await assert.rejects(() => rankMemories(f.cfg, "refund", candidates), (error: unknown) => {
      return error instanceof Error && error.message.includes("503") &&
        !error.message.includes("PRIVATE_PROVIDER_RESPONSE_DO_NOT_EXPOSE");
    });
    assert.equal(service.requests, 1);
  }, { status: 503 });
  for (const vector of [
    () => [0, 0],
    (_input: string, index: number) => index === 0 ? [1, 0] : [1, 0, 0],
  ]) {
    await withEmbeddingService(async (service) => {
      configureEmbedding(f.cfg, service.baseUrl);
      await assert.rejects(() => rankMemories(f.cfg, "refund", candidates), /向量|维度/);
    }, { vector });
  }
}));

test("上下文渲染重新检查证据和修订，旧语义排名不能复活失效或驳回的记忆", async () => withFixture(async (f) => {
  const entry = knowledge(f.index, "RANKED_KNOWLEDGE");
  const lesson = experience(f.index, f.cfg, "RANKED_EXPERIENCE");
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson] });
  const ranking = new Map([[`K:${entry.id}:1`, 1], [`X:${lesson.id}:1`, 1]]);
  const scope = new Set(["root"]);
  assert.equal(acceptedKnowledgeContext(f.index, f.cfg, "退款", 5000, ranking).evidence.length, 1);
  assert.equal(acceptedExperienceContext(f.index, f.cfg, "退款", scope, 5000, ranking).evidence.length, 1);

  const changed: ProjectIndex = {
    ...f.index,
    files: f.index.files.map((file) => file.id === "root/main.ts" ? { ...file, hash: hash("changed") } : file),
  };
  assert.deepEqual(acceptedKnowledgeContext(changed, f.cfg, "退款", 5000, ranking).evidence, []);
  assert.deepEqual(acceptedExperienceContext(changed, f.cfg, "退款", scope, 5000, ranking).evidence, []);
  const artifact = artifactPath(f.cfg, lesson.title);
  const originalArtifact = fs.readFileSync(artifact);
  fs.appendFileSync(artifact, " ");
  assert.deepEqual(acceptedExperienceContext(f.index, f.cfg, "退款", scope, 5000, ranking).evidence, []);
  fs.writeFileSync(artifact, originalArtifact);

  // 仍然有效的新修订也不能冒用旧修订的向量排名进入这次上下文。
  const updatedKnowledge = { ...entry, revision: 2 };
  const updatedExperience = { ...lesson, revision: 2 };
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry, updatedKnowledge] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson, updatedExperience] });
  assert.deepEqual(acceptedKnowledgeContext(f.index, f.cfg, "退款", 5000, ranking).evidence, []);
  assert.deepEqual(acceptedExperienceContext(f.index, f.cfg, "退款", scope, 5000, ranking).evidence, []);

  ranking.set(`K:${entry.id}:3`, 100);
  ranking.set(`X:${lesson.id}:3`, 100);
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry, updatedKnowledge, { ...entry, revision: 3, decision: "rejected" }] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson, updatedExperience, { ...lesson, revision: 3, decision: "rejected" }] });
  assert.deepEqual(acceptedKnowledgeContext(f.index, f.cfg, "退款", 5000, ranking).evidence, []);
  assert.deepEqual(acceptedExperienceContext(f.index, f.cfg, "退款", scope, 5000, ranking).evidence, []);
}));

test("语义请求等待期间发生修订和产物变化，完整检索路径排除旧排名", async () => withFixture(async (f) => {
  const entry = knowledge(f.index, "ASYNC_KNOWLEDGE_CHANGE");
  const lesson = experience(f.index, f.cfg, "ASYNC_ARTIFACT_CHANGE");
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry] });
  saveExperiences(f.cfg, { version: 1, revisions: [lesson] });
  let changed = false;

  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const context = await ragContext(f.index, "退款", f.cfg);
    assert.ok(changed, "测试必须真正发生在记忆向量请求期间");
    assert.equal(context.trace.memory?.eligibleKnowledge, 1);
    assert.equal(context.trace.memory?.eligibleExperiences, 1);
    assert.deepEqual(context.trace.memory?.selected, []);
    assert.ok(!context.evidence.has(`K:${entry.id}:1`));
    assert.ok(!context.evidence.has(`K:${entry.id}:2`));
    assert.ok(!context.evidence.has(`X:${lesson.id}:1`));
  }, {
    onRequest: (inputs) => {
      if (!changed && inputs.some((input) => input.includes(entry.title))) {
        changed = true;
        // 新修订即使仍然 accepted，也不属于请求前生成的那份完整修订排名。
        saveKnowledgeLedger(f.cfg, { version: 1, revisions: [entry, { ...entry, revision: 2 }] });
        fs.appendFileSync(artifactPath(f.cfg, lesson.title), " ");
      }
    },
  });
}));

test("语义候选受独立预算和经验八条上限约束，轨迹只记录实际读入", async () => withFixture(async (f) => {
  const oversized = knowledge(f.index, "OVERSIZED_KNOWLEDGE", { statement: "Large statement ".repeat(400) });
  const compact = knowledge(f.index, "COMPACT_KNOWLEDGE");
  const lessons = Array.from({ length: 10 }, (_, i) => experience(f.index, f.cfg, `BOUNDED_EXPERIENCE_${i}`));
  saveKnowledgeLedger(f.cfg, { version: 1, revisions: [oversized, compact] });
  saveExperiences(f.cfg, { version: 1, revisions: lessons });

  await withEmbeddingService(async (service) => {
    configureEmbedding(f.cfg, service.baseUrl);
    const constrained = await ragContext(f.index, "退款", f.cfg);
    assert.equal(constrained.trace.memory?.eligibleKnowledge, 2);
    assert.equal(constrained.trace.memory?.eligibleExperiences, 10);
    assert.ok(!constrained.evidence.has(`K:${oversized.id}:1`));
    assert.ok(constrained.evidence.has(`K:${compact.id}:1`));
    assert.ok(constrained.trace.memory!.selected.every((rank) => constrained.evidence.has(rank.reference)));
    assert.ok(constrained.trace.memory!.selected.filter((rank) => rank.reference.startsWith("X:")).length < 10);
    assert.ok(constrained.text.length <= f.cfg.contextChars);

    // 放大字符预算后仍只允许八条经验，证明上限不是恰好由短预算造成的。
    f.cfg.contextChars = 100000;
    const spacious = await ragContext(f.index, "退款", f.cfg);
    assert.equal(spacious.trace.memory!.selected.filter((rank) => rank.reference.startsWith("X:")).length, 8);
    assert.ok(spacious.trace.memory!.selected.every((rank) => spacious.evidence.has(rank.reference)));
    assert.ok(spacious.text.length <= f.cfg.contextChars);
  });
}));
