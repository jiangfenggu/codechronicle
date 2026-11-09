/**
 * 原生只读适配：绑定完整修订及真实索引，绝不建库、迁移、提取或审核。
 * Java 对照：只读 Repository；读取权威配置与派生缓存配置必须保持分离。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { loadProjectConfig } from "./config";
import { assertIndexedBaseline, fingerprint } from "./baseline";
import { domainFingerprint, knowledgeMemoryText, loadKnowledgeLedger } from "./domain-store";
import { experienceMemoryText, loadExperiences } from "./experience-store";
import { loadEvents } from "./events";
import { projectIdentity } from "./identity";
import { taskPolicy } from "./policies";
import { hash, isWithin, safeJoin } from "./paths";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { benchmarkJson, benchmarkUtf8 } from "./memory-benchmark-storage";
import { scenarioGovernance } from "./scenario-config";
import { fileKind, sourceHints } from "./scan";
import { identifyFileLanguage } from "../languages/registry";
import type { BenchmarkDataset, BenchmarkProvider, BenchmarkTask } from "./memory-benchmark-types";
import type { BenchmarkNativeSnapshot } from "./memory-benchmark-runtime-types";
import type { ProjectConfig, ProjectIndex } from "./types";

/** 严格读单个权威文件；原生文件也不能用硬链接绕过输出互斥。 */
export function readNativeFile(file: string, limit: number) {
  const full = path.resolve(file);
  if (fs.lstatSync(full).nlink > 1) throw new Error("E4b 原生文件拒绝硬链接别名");
  return readCacheFile(path.dirname(full), path.basename(full), limit);
}

/** 输出必须与资料、原生源码、原生输出及配置所在文件相互分离。 */
export function assertBenchmarkOutput(output: string, roots: readonly string[]): void {
  const target = path.resolve(output); assertCacheRoot(target);
  if (roots.some(root => isWithin(path.resolve(root), target) || isWithin(target, path.resolve(root)))) {
    throw new Error("E4b 输出必须为独立新目录，不能包含或写入原生项目及资料");
  }
}

/**
 * 读取并验证原生绑定的全部权威来源。
 * @param configPath 显式原生配置文件。
 * @param dataset 已封存 R1 资料；不接受 Gold。
 * @returns 原生索引、只读配置及可序列化摘要。
 * @throws 身份、正文、修订、证据、规则或源码基线不一致时拒绝。
 */
export async function readBenchmarkNative(configPath: string, dataset: BenchmarkDataset) {
  const configFile = readNativeFile(configPath, 1000000), cfg = loadProjectConfig(configPath);
  if(cfg.memoryEvolution?.aliasRanking)throw new Error("E4b四组协议未声明别名排名，绑定拒绝");
  assertCacheRoot(cfg.root); assertCacheRoot(cfg.output);
  const indexFile = readNativeFile(safeJoin(cfg.output, "index.json"), cfg.maxIndexBytes);
  const index = benchmarkJson(indexFile.bytes) as ProjectIndex;
  if (!index || index.version !== 1 || index.root !== cfg.root || !Array.isArray(index.files) || !Array.isArray(index.repositories) ||
    !index.history || !index.inventory || !Array.isArray(index.omissions) || new Set(index.files.map(file => file.id)).size !== index.files.length) {
    throw new Error("E4b 原生索引缺失或结构不符");
  }
  for (const file of index.files) {
    const repo = index.repositories.find(repo => repo.id === file.repo);
    if (!repo || file.id !== `${file.repo}/${file.path}` || file.truncated || typeof file.text !== "string" || hash(file.text) !== file.hash ||
      Buffer.byteLength(file.text) !== file.bytes || !Array.isArray(file.symbols) || !Array.isArray(file.imports)) throw new Error("E4b 原生索引正文与摘要不符");
    const hints = sourceHints(file.text);
    if (file.language !== identifyFileLanguage(file.path).name || file.kind !== fileKind(file.path) ||
      JSON.stringify(file.symbols) !== JSON.stringify(hints.symbols) || JSON.stringify(file.imports) !== JSON.stringify(hints.imports)) {
      throw new Error("E4b 原生索引语言或源码线索不符，请显式重新索引");
    }
  }
  await assertIndexedBaseline(index, cfg);
  const projectId = projectIdentity(cfg);
  if (index.projectId !== projectId || dataset.projectId !== projectId || dataset.repositories.some(repo => !index.repositories.some(item => item.id === repo))) {
    throw new Error("E4b 原生项目身份或仓库范围不符");
  }
  const sources = new Map(dataset.sources.map(source => {
    const file = index.files.find(file => file.id === `${source.repository}/${source.path}`);
    if (!file || file.hash !== source.sha256) throw new Error("E4b 原生源码与封存来源不符");
    const repo = index.repositories.find(repo => repo.id === file.repo)!;
    if (readNativeFile(safeJoin(repo.root, file.path), cfg.maxFileBytes).hash !== file.hash) throw new Error("E4b 原生来源已变化");
    return [source.id, file] as const;
  }));
  // 原生 loader 的业务校验之外，先核验文件物理边界，防止账本链接混入只读绑定。
  for (const relative of ["knowledge/project-identity.json", "knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json"]) {
    try { readNativeFile(safeJoin(cfg.output, relative), 32000000); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
  const knowledge = loadKnowledgeLedger(cfg), experiences = loadExperiences(cfg), events = loadEvents(cfg);
  const memories = dataset.memories.map(memory => {
    const [kind, id, revision] = memory.reference.split(":");
    const entry = (kind === "K" ? knowledge.revisions : experiences.revisions).find(entry => entry.id === id && entry.revision === Number(revision));
    if (!entry) throw new Error("E4b 完整原生修订不存在");
    const text = "statement" in entry ? knowledgeMemoryText(entry) : experienceMemoryText(entry);
    if (text !== memory.text || entry.title !== memory.title || entry.decision !== memory.decision || (entry.lifecycle ?? "active") !== memory.lifecycle) {
      throw new Error("E4b 原生记忆文本、决定或生命周期不符");
    }
    const evidenceRepos = entry.evidence.map(ref => index.repositories.find(repo => ref.startsWith(`F:${repo.id}/`) || ref.startsWith(`C:${repo.id}:`))?.id);
    const repositories = "repositories" in entry ? entry.repositories : [...new Set(evidenceRepos)];
    if (evidenceRepos.some(repo => repo === undefined) || JSON.stringify([...repositories].sort()) !== JSON.stringify([...memory.repositories].sort())) {
      throw new Error("E4b 原生记忆仓库绑定不符");
    }
    const sourceRefs = new Set(memory.evidence.map(evidence => `F:${sources.get(evidence.sourceId)!.id}`));
    if (entry.evidence.filter(ref => ref.startsWith("F:")).some(ref => !sourceRefs.has(ref)) ||
      [...sourceRefs].some(ref => !entry.evidence.includes(ref))) throw new Error("E4b 原生记忆来源集合不符");
    for (const evidence of memory.evidence) {
      const source = sources.get(evidence.sourceId)!;
      const anchor = entry.anchors.find(anchor => anchor.evidence === `F:${source.id}`);
      // 旧摘要可以匹配原生旧锚点并保留为负例，但绝不重新绑定成当前有效证据。
      if (!anchor || anchor.fingerprint !== hash(JSON.stringify([evidence.sha256, source.mode]))) throw new Error("E4b 原生证据锚点不符");
      if (evidence.sha256 === source.hash && evidence.endLine > source.text.split(/\r?\n/).length) throw new Error("E4b 原生来源行范围不符");
    }
    return { reference: memory.reference, revisionHash: hash(JSON.stringify(entry)), textHash: hash(text) };
  });
  const relatives = new Set(["index.json", "knowledge/project-identity.json", "knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json"]);
  // 绑定全部事件产物，包括失效反例及历史修订引用，缺失状态本身也是封存状态。
  for (const event of events) if (event.artifact) relatives.add(event.artifact.path);
  if (relatives.size > 16384) throw new Error("E4b 原生事件产物枚举超出预算");
  let artifactBytes = 0;
  const files = [...relatives].sort().map(relative => {
    const full = safeJoin(cfg.output, relative);
    try {
      if (relative === "index.json") return { path: relative, sha256: indexFile.hash };
      const body = readNativeFile(full, Math.min(32000000, 128000000 - artifactBytes)); artifactBytes += body.bytes.length;
      return { path: relative, sha256: body.hash };
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return { path: relative, sha256: null }; throw error; }
  });
  const policyFile = cfg.policies?.retrieval ?? path.join(__dirname, "..", "..", "policies", "retrieval.md");
  const policy = readNativeFile(policyFile, 20000);
  if (hash(benchmarkUtf8(policy.bytes)) !== taskPolicy(cfg, "retrieval").fingerprint) throw new Error("E4b 检索规范读取期间变化");
  const snapshot: BenchmarkNativeSnapshot = { configPath: path.resolve(configPath), configHash: configFile.hash,
    parsedConfigHash: hash(JSON.stringify(cfg)), root: cfg.root, output: cfg.output, projectId,
    baselineHash: fingerprint(index), indexHash: indexFile.hash, retrievalPolicyHash: policy.hash,
    ledgerHash: domainFingerprint(cfg), files, memories };
  if (readNativeFile(configPath, 1000000).hash !== configFile.hash || readNativeFile(safeJoin(cfg.output, "index.json"), cfg.maxIndexBytes).hash !== indexFile.hash) {
    throw new Error("E4b 原生配置或索引在绑定期间变化");
  }
  return { cfg, index, snapshot };
}

/** 固定对照配置；原生 output 保持只读，只把 embedding 配置用于显式 K/X 排序。 */
export function benchmarkTaskConfig(native: ProjectConfig, provider: BenchmarkProvider, task: BenchmarkTask): ProjectConfig {
  if(native.memoryEvolution?.aliasRanking)throw new Error("E4b未支持别名排名");
  return { ...native, contextChars: task.contextChars, ai: undefined, models: undefined, modelRouting: undefined,
    knowledgeServices: [], validation: {}, graph: { ...native.graph!, enabled: false },
    memoryGovernance: { scenario: { ...scenarioGovernance(native), mode: task.mode } },
    rag: { maxChunks: native.rag?.maxChunks ?? 2000, embedding: provider.embedding!,
      memory: { enabled: true, maxEntries: native.rag?.memory?.maxEntries ?? 128, minSimilarity: native.rag?.memory?.minSimilarity ?? 0.35 } } };
}
