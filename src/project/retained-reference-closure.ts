/** E2 只读保护闭包；Java 对照：有界图查询，不能把解析失败解释成没有引用。 */
import * as path from "node:path";
import { hash, relativePath, validateOutput } from "./paths";
import { projectIdentity } from "./identity";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { loadEvents } from "./events";
import { cacheSettings } from "./cache-config";
import { assertCacheRoot, cacheInventory, readCacheFile } from "./cache-storage";
import { parseCacheManifest, validManagedVector, VECTOR_CACHE_PATH } from "./cache-manifest-store";
import type { CacheFileView, CacheManifest, CacheReferenceEdge, CacheReport } from "./cache-types";
import type { ProjectConfig } from "./types";
import { readQuarantineReplay } from "./cache-quarantine-replay";
import {WebCommandStore} from "./web-command-store";
import {inspectCacheWebMetadata} from "./cache-web-store";

export const CACHE_PROTECTED_ROOTS = Object.freeze([
  "knowledge/", "runs/", "reviews/", "audits/", "service-jobs/", "service-submissions/", "service-commands/", "curated.md", "index.json", "latest-*.json",
  "rag/cache-manifests/", "maintenance/cache-plans/", "maintenance/quarantine/", "maintenance/cache-web/", "SQLite/WAL/SHM",
]);
const retained = (file: string): boolean => /^(knowledge|runs|reviews|audits|service-jobs|service-submissions|service-commands)\//.test(file) ||
  file === "index.json" || file === "curated.md" || /^latest-[^/]+\.json$/.test(file);
const manifestPath = /^rag\/cache-manifests\/([a-f0-9]{64})\.json$/;
const vectorLiteral = /rag\/vectors\/[a-f0-9]{64}\/[a-f0-9]{64}\.json/g;

/**
 * 扫描完整输出快照，解析原生保留资料、向量清单和递归产物引用，再复读来源确认稳定。
 * @param cfg 真实项目配置；报告在关闭治理时仍可只读运行。
 * @param beforeVerify 仅测试注入的扫描中变化点，不进入配置或 CLI。
 * @returns managed/unmanaged/protected/invalid、完整引用边及阻断原因；无任何写入。
 * @throws 输出边界或身份损坏时拒绝；预算、格式与内容变化保存为不完整报告。
 * @remarks 不执行脚本、模型、向量请求或 SQLite 查询；首版保留全部运行资料。
 */
export function inspectCacheMaintenance(cfg: ProjectConfig, beforeVerify?: () => void): CacheReport {
  return inspectCacheSnapshot(cfg, beforeVerify);
}

/**
 * 内部应用服务从真实隔离记录回放本操作基线。
 * @param cfg 当前项目和扫描预算。
 * @param operationId 精确操作 ID，不能自报字节或保护图。
 * @returns 原逻辑视图的安全报告；Java 对照：事务基线查询。
 * @throws 输出边界或身份无效时拒绝，其他损坏记入阻断。
 */
export function inspectCacheForOperation(cfg: ProjectConfig, operationId: string): CacheReport {
  return inspectCacheSnapshot(cfg, undefined, operationId);
}

function inspectCacheSnapshot(cfg: ProjectConfig, beforeVerify?: () => void, resumeId?: string): CacheReport {
  assertCacheRoot(cfg.output); validateOutput(cfg.root, cfg.output);
  const settings = cacheSettings(cfg), projectId = projectIdentity(cfg);
  const blockers: string[] = [], edges: CacheReferenceEdge[] = [], views = new Map<string, CacheFileView>();
  const bodies = new Map<string, { bytes: Buffer; hash: string }>();
  let scannedBytes = 0;
  const block = (message: string) => { blockers.push(message); };
  let replay: ReturnType<typeof readQuarantineReplay> | undefined;
  let webMetadata:ReturnType<typeof inspectCacheWebMetadata>|undefined;
  try{webMetadata=inspectCacheWebMetadata(cfg.output,projectId,settings.maxFiles,settings.maxScanBytes);scannedBytes+=webMetadata.bytes;}
  catch(error){block(`缓存Web管理记录无法验证: ${(error as Error).message}`);}
  try { replay = readQuarantineReplay(cfg, resumeId); scannedBytes += replay.scannedBytes; replay.blockers.forEach(block); }
  catch (error) { block(`隔离存储无法复核: ${(error as Error).message}`); }
  let inventory: ReturnType<typeof cacheInventory> = [];
  const inventoryBudget = settings.maxFiles - (replay?.enumeratedCount ?? 0)-(webMetadata?.count??0);
  try { inventory = cacheInventory(cfg.output, inventoryBudget); }
  catch (error) { block((error as Error).message); }
  for (const item of inventory) {
    if (item.kind === "protected") {
      views.set(item.path, { path: item.path, hash: null, bytes: 0, status: "protected", reasons: ["验证副本的 Git 私有存储整体保护"] });
      continue;
    }
    if (item.kind === "invalid") {
      views.set(item.path, { path: item.path, hash: null, bytes: 0, status: "invalid", reasons: ["链接或非普通文件，禁止维护"] });
      block(`未扫描的非法文件: ${item.path}`); continue;
    }
    try {
      const body = readCacheFile(cfg.output, item.path, Math.min(64000000, settings.maxScanBytes - scannedBytes));
      bodies.set(item.path, body); scannedBytes += body.bytes.length;
      const protectedFile = retained(item.path) || item.path.startsWith("rag/cache-manifests/") || /\.(sqlite|db)(-wal|-shm)?$/i.test(item.path);
      views.set(item.path, { path: item.path, hash: body.hash, bytes: body.bytes.length,
        status: protectedFile ? "protected" : "unmanaged", reasons: [protectedFile ? "权威、保留资料或未纳入维护的存储" : "没有可证明的固定生产器所有权"] });
    } catch (error) {
      block(`${item.path}: ${(error as Error).message}`);
      views.set(item.path, { path: item.path, hash: null, bytes: 0, status: "invalid", reasons: ["未完成安全读取"] });
    }
  }
  for (const [file, entry] of replay?.entries ?? []) {
    if (bodies.has(file)) { block(`隔离来源在扫描中重新出现: ${file}`); continue; }
    bodies.set(file, { bytes: entry.bytes, hash: entry.hash });
    views.set(file, { path: file, hash: entry.hash, bytes: entry.bytes.length, status: "unmanaged", reasons: [] });
  }
  const manifests = new Map<string, { manifest: CacheManifest; path: string; hash: string }[]>();
  for (const [file, body] of bodies) {
    if (!file.startsWith("rag/cache-manifests/")) continue;
    try {
      const manifest = parseCacheManifest(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)));
      if (!manifestPath.test(file) || manifestPath.exec(file)![1] !== manifest.namespace || manifest.projectId !== projectId) throw new Error("清单命名或项目身份不符");
      const source = manifest.files[0]!.path;
      const owners = manifests.get(source) ?? []; owners.push({ manifest, path: file, hash: body.hash }); manifests.set(source, owners);
    } catch (error) {
      views.get(file)!.status = "invalid"; views.get(file)!.reasons = ["所有权清单无效"];
      block(`${file}: ${(error as Error).message}`);
    }
  }
  for (const [source, owners] of manifests) {
    const body = bodies.get(source), view = views.get(source);
    if (owners.length !== 1 || !body || !view || !validManagedVector(owners[0]!.manifest, body.bytes)) {
      if (view) { view.status = "invalid"; view.reasons = ["重复所有权、断链或向量摘要／格式不符"]; }
      block(`缓存归属无法复核: ${source}`); continue;
    }
    view.status = "managed"; view.reasons = ["固定生产器新文件，完整内容绑定"];
    view.manifestPath = owners[0]!.path; view.manifestHash = owners[0]!.hash;
  }

  const memoryReferences = new Map<string, { path: string; hash: string }>();
  if (bodies.has("knowledge/engineering-events.json")) {
    try { loadEvents(cfg); } catch (error) { block((error as Error).message); }
  }
  for (const kind of ["knowledge", "experience"] as const) {
    const file = kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", body = bodies.get(file);
    if (!body) continue;
    try {
      const raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
      const ledger = kind === "knowledge" ? parseKnowledgeLedger(raw, projectId) : parseExperienceLedger(raw, projectId);
      for (const revision of ledger.revisions) memoryReferences.set(`${kind === "knowledge" ? "K" : "X"}:${revision.id}:${revision.revision}`, { path: file, hash: body.hash });
    } catch (error) { block(`${file}: ${(error as Error).message}`); }
  }
  const queue = [...bodies.keys()].filter(retained), queued = new Set(queue), visited = new Set<string>();
  let referenceNodes = 0;
  let parsedNodes = 0;
  const protect = (from: string, sourceHash: string, to: string, reason: string, expectedHash?: string): void => {
    if (++referenceNodes > settings.maxReferences) throw new Error("引用闭包预算耗尽");
    relativePath(to);
    const target = views.get(to), body = bodies.get(to);
    if (!target || !body || target.status === "invalid" || expectedHash !== undefined && expectedHash !== body.hash) throw new Error(`保护引用断链或摘要不符: ${to}`);
    edges.push({ from, sourceHash, to, reason });
    target.status = "protected"; target.reasons.push(reason);
    if (!queued.has(to)) { queue.push(to); queued.add(to); }
  };
  try {
    for (const [source, owners] of manifests) {
      if (owners.length !== 1 || views.get(source)?.status !== "managed") continue;
      for (const dependency of owners[0]!.manifest.dependencies) {
        if (dependency.kind !== "memory-revision") continue;
        const origin = memoryReferences.get(dependency.reference!);
        if (origin) protect(origin.path, origin.hash, source, `原生保留修订 ${dependency.reference}`);
      }
    }
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const file = queue[cursor]!; if (visited.has(file)) continue; visited.add(file);
      const body = bodies.get(file)!;
      if (VECTOR_CACHE_PATH.test(file)) continue;
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
      if (!file.endsWith(".json") || file.includes("/workspace/")) {
        for (const match of text.matchAll(vectorLiteral)) protect(file, body.hash, match[0], "保留文本中的缓存路径（保守保护）");
        if (file.endsWith(".md")) {
          for (const match of text.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g)) {
            const target = (match[1] ?? match[2]!).split("#")[0]!;
            if (!target || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) continue;
            if (target.startsWith("/")) throw new Error(`未登记的绝对本地产物引用: ${file}`);
            const relative = path.posix.normalize(path.posix.join(path.posix.dirname(file), target));
            protect(file, body.hash, relative, "保留 Markdown 的本地产物引用");
          }
        }
        continue;
      }
      const root = JSON.parse(text) as unknown;
      if(file.startsWith("service-commands/")){
        const id=file.split("/")[1]!;
        if(!new WebCommandStore(cfg).read(id,projectId)?.accepted)throw new Error("治理命令链缺失或损坏");
      }
      if (root && typeof root === "object" && !Array.isArray(root)) {
        const version = (root as Record<string, unknown>).version;
        if (version === 3 && Array.isArray((root as Record<string, unknown>).revisions)) {
          const revisions = (root as { revisions: Record<string, unknown>[] }).revisions;
          if (file === "knowledge/experiences.json" || revisions.some(r => Object.hasOwn(r, "project"))) parseExperienceLedger(root, projectId); else parseKnowledgeLedger(root, projectId);
        } else if (version !== undefined && version !== 1 && version !== 2) throw new Error(`保留格式版本未知: ${file}`);
        if (/^latest-[^/]+\.json$/.test(file)) {
          const data = root as Record<string, unknown>;
          const pointer = ["latest-sync.json", "latest-successful-sync.json"].includes(file) &&
            data.version === 1 && typeof data.id === "string" && /^[a-f0-9-]{36}$/.test(data.id)
            ? `sync/${data.id}/report.json` : data.file;
          if (typeof pointer !== "string") throw new Error(`最新指针格式未知: ${file}`);
          protect(file, body.hash, pointer, "latest 指针");
        }
      }
      const visit = (value: unknown, depth: number): void => {
        if (++parsedNodes > settings.maxReferences * 16 || depth > 64) throw new Error("引用解析节点或深度预算耗尽");
        if (typeof value === "string") {
          for (const match of value.matchAll(vectorLiteral)) protect(file, body.hash, match[0], "保留 JSON 中的明确缓存路径");
          if (bodies.has(value)) protect(file, body.hash, value, "保留 JSON 中的已有本地产物路径（保守保护）");
          return;
        }
        if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
        if (!value || typeof value !== "object") return;
        const object = value as Record<string, unknown>;
        if (object.strategy === "lexical+embedding-rrf" || object.cacheReferenceVersion !== undefined || object.cacheReferences !== undefined) {
          if (object.cacheReferenceVersion !== 1 || !Array.isArray(object.cacheReferences) ||
            object.cacheReferences.some(reference => typeof reference !== "string" || !VECTOR_CACHE_PATH.test(reference))) {
            throw new Error(`语义轨迹缺少可验证的缓存引用格式: ${file}`);
          }
          for (const reference of object.cacheReferences as string[]) protect(file, body.hash, reference, "保留语义轨迹 cacheReferences v1");
        }
        if (object.artifact !== undefined) {
          const artifact = object.artifact as Record<string, unknown> | null;
          if (!artifact || typeof artifact.path !== "string" || typeof artifact.hash !== "string" || !/^[a-f0-9]{64}$/.test(artifact.hash)) throw new Error(`产物引用格式未知: ${file}`);
          protect(file, body.hash, artifact.path, "原生产物引用", artifact.hash);
        }
        for (const item of Object.values(object)) visit(item, depth + 1);
      };
      visit(root, 0);
    }
  } catch (error) { block((error as Error).message); }

  try {
    beforeVerify?.();
    if (JSON.stringify(cacheInventory(cfg.output, inventoryBudget)) !== JSON.stringify(inventory)) throw new Error("扫描期间输出文件集合变化");
    const webNow=inspectCacheWebMetadata(cfg.output,projectId,settings.maxFiles,settings.maxScanBytes-scannedBytes);scannedBytes+=webNow.bytes;if(!webMetadata||webNow.hash!==webMetadata.hash)throw new Error("扫描期间缓存Web日志变化");
    for (const [file, body] of bodies) {
      const location = replay?.entries.get(file)?.location ?? file;
      if (readCacheFile(cfg.output, location, body.bytes.length).hash !== body.hash) throw new Error(`扫描期间内容变化: ${file}`);
    }
    if (replay) {
      const current = readQuarantineReplay(cfg, resumeId);
      if (current.storageHash !== replay.storageHash) throw new Error("扫描期间隔离记录变化");
      if (current.blockers.length || JSON.stringify([...current.entries.keys()]) !== JSON.stringify([...replay.entries.keys()])) throw new Error("扫描期间隔离源／目标状态变化");
    }
    if (projectIdentity(cfg) !== projectId) throw new Error("扫描期间项目身份变化");
  } catch (error) { block(`扫描期间复核失败: ${(error as Error).message}`); }
  const uniqueEdges = [...new Map(edges.map(edge => [JSON.stringify(edge), edge])).values()].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const closure = { hash: hash(JSON.stringify(uniqueEdges)), edges: uniqueEdges };
  for (const [file, entry] of replay?.entries ?? []) {
    const view = views.get(file);
    if (view && entry.protected) { view.status = "protected"; view.quarantineLocation = entry.location; view.reasons.push("已登记隔离缓存，保留实际字节并禁止再次维护"); }
  }
  for (const file of replay?.reservations ?? []) {
    const view = views.get(file);
    if (view) { view.status = "protected"; view.reasons.push("已登记隔离操作的待处理来源，禁止重复规划"); }
  }
  const files = [...views.values()].map(file => ({ ...file, reasons: [...new Set(file.reasons)].sort() })).sort((a, b) => a.path.localeCompare(b.path));
  const uniqueBlockers = [...new Set(blockers)].sort();
  return { version: 1, projectId, enabled: settings.enabled, complete: !uniqueBlockers.length, blockers: uniqueBlockers,
    files, protectedRoots: [...CACHE_PROTECTED_ROOTS], closure, scannedBytes,
    snapshotHash: hash(JSON.stringify([projectId, { enabled: settings.enabled, maxFiles: settings.maxFiles, maxScanBytes: settings.maxScanBytes,
      maxReferences: settings.maxReferences, maxPlanFiles: settings.maxPlanFiles }, files, closure, uniqueBlockers])) };
}
