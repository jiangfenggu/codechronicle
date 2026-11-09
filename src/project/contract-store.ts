/** 契约不可变产物存储：manifest 最后发布，指针只在原生基线再次核验后更新；历史失败不覆盖。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin, atomicWrite } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { assertWritableStorage } from "./storage-compatibility";
import type { ContractGraph, ContractManifest, ContractArtifact } from "./contract-types";
export const CONTRACT_PAYLOADS = ["operations.json", "schemas.json", "relations.json", "coverage.json", "context.json"] as const;
/** v1 保持原文件集合，v2 额外保存可复核 Java 事实与 HTTP 结果。 */
const payloadNames = (version: number): string[] => [...CONTRACT_PAYLOADS, ...(version >= 2 ? ["http.json"] : []), ...(version === 3 ? ["messages.json"] : [])];
const exact = (raw: unknown, keys: string) => !!raw && typeof raw === "object" && !Array.isArray(raw) && Object.keys(raw).sort().join(",") === keys;
const digest = (raw: unknown): raw is string => typeof raw === "string" && /^[a-f0-9]{64}$/.test(raw);
export const CONTRACT_MANIFEST_PATH = /^contracts\/([a-f0-9]{64})\/([a-f0-9-]{36})\/manifest\.json$/;
/** 独占写普通文件并 fsync；本模块只能在固定 contracts 和 ownership 路径落盘。 */
export function writeContractFile(output: string, relative: string, value: unknown, limit = 128000000): void {
  assertWritableStorage(output);
  assertCacheRoot(output);
  if (!/^(?:contracts\/[a-f0-9]{64}\/[a-f0-9-]{36}\/(?:start|failure|manifest|operations|schemas|relations|coverage|context|http|messages)\.json|storage\/artifacts\/[a-f0-9]{64}\.json)$/.test(relative))
    throw new Error("contract-write-path");
  const text = JSON.stringify(value, null, 2) + "\n";
  if (Buffer.byteLength(text) > limit)
    throw new Error("contract-write-budget");
  const file = safeJoin(output, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  safeJoin(output, relative);
  const fd = fs.openSync(file, "wx", 0o600);
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  }
  finally {
    fs.closeSync(fd);
  }
}
/** 每份文件拒绝硬链接和非 UTF-8；缓存读取不改变其内容或 mtime。 */
export function readContractFile(output: string, relative: string, max = 128000000, accountRead?: (bytes: number) => void) {
  const stat = fs.lstatSync(safeJoin(output, relative));
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error("contract-file-invalid-or-budget");
  // 可选内部预算先于分配；多读1字节用于发现读取中增长，普通调用省略保持原接口。
  accountRead?.(stat.size + 1);
  const body = readCacheFile(output, relative, Math.min(max, stat.size));
  if (body.bytes.length !== stat.size || fs.lstatSync(safeJoin(output, relative)).nlink !== 1)
    throw new Error("contract-hardlink");
  return { ...body, value: JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes)) as unknown };
}
/** 严格识别固定负载清单，未知字段/版本不能只因摘要相同被采纳。 */
export function parseContractManifest(raw: unknown): ContractManifest {
  if (!exact(raw, "basisHash,files,kind,projectId,status,version"))
    throw new Error("contract-manifest-shape");
  const value = raw as ContractManifest;
  if (![1, 2, 3].includes(value.version) || value.kind !== "contract-manifest" || !digest(value.basisHash) || typeof value.projectId !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) || !["complete", "partial"].includes(value.status) || !Array.isArray(value.files) || value.files.length !== payloadNames(value.version).length)
    throw new Error("contract-manifest-identity");
  let bytes = 0;
  value.files.forEach((file, i) => {
    if (!exact(file, "bytes,path,sha256") || file.path !== payloadNames(value.version)[i] || !digest(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || (bytes += file.bytes) > 128000000)
      throw new Error("contract-manifest-files");
  });
  return value;
}
/**
 * 组装已封存图；这里先验证实际字节，来源语义由 live 读取器使用原生索引再核对。
 * @param output 固定原生输出根，拒绝链接路径。
 * @param manifestPath 固定 contracts/basis/attempt/manifest.json 相对路径。
 * @param expectedHash 指针或所有权保存的 manifest 字节摘要。
 * @param accountRead 可选父请求字节预算；快照封存将本层每次实际复读纳入相同额度。
 * @returns 历史图、清单和是否存在失败记录；失败负载可备份但不得作为 current 缓存。
 * @throws 缺文件、多文件、版本未知或任何字节不符时拒绝；不修复原材料。
 */
export function loadContractBundle(output: string, manifestPath: string, expectedHash?: string, accountRead?: (bytes: number) => void) {
  const match = CONTRACT_MANIFEST_PATH.exec(manifestPath);
  if (!match)
    throw new Error("contract-manifest-path");
  const raw = readContractFile(output, manifestPath, 16000, accountRead), manifest = parseContractManifest(raw.value);
  if (expectedHash !== undefined && raw.hash !== expectedHash || manifest.basisHash !== match[1])
    throw new Error("contract-manifest-digest");
  const directory = path.posix.dirname(manifestPath), values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  const names: string[] = [], handle = fs.opendirSync(safeJoin(output, directory));
  try {
    for (let item = handle.readSync(); item; item = handle.readSync()) {
      if (!item.isFile() || names.length >= 10)
        throw new Error("contract-bundle-entries");
      names.push(item.name);
    }
  }
  finally {
    handle.closeSync();
  }
  names.sort();
  const hasFailure = names.includes("failure.json");
  if (JSON.stringify(names) !== JSON.stringify(["start.json", "manifest.json", ...payloadNames(manifest.version), ...(hasFailure ? ["failure.json"] : [])].sort()))
    throw new Error("contract-bundle-files");
  const start = readContractFile(output, `${directory}/start.json`, 16000, accountRead).value as Record<string, unknown>;
  if (!exact(start, "basisHash,kind,projectId,version") || start.version !== 1 || start.kind !== "contract-attempt" || start.projectId !== manifest.projectId || start.basisHash !== manifest.basisHash)
    throw new Error("contract-attempt-identity");
  if (hasFailure) {
    const failure = readContractFile(output, `${directory}/failure.json`, 16000, accountRead).value as Record<string, unknown>;
    if (!exact(failure, "basisHash,error,kind,projectId,status,version") || failure.version !== 1 || failure.kind !== "contract-failure" || failure.projectId !== manifest.projectId ||
      failure.basisHash !== manifest.basisHash || !["failed", "interrupted", "timeout"].includes(String(failure.status)) || failure.error !== "contract-build-incomplete")
      throw new Error("contract-failure-shape");
  }
  for (const file of manifest.files) {
    const body = readContractFile(output, `${directory}/${file.path}`, file.bytes, accountRead);
    if (body.hash !== file.sha256 || body.bytes.length !== file.bytes)
      throw new Error("contract-payload-changed");
    values[file.path] = body.value;
  }
  const context = values["context.json"] as Pick<ContractGraph, "services" | "limitations">;
  if (!exact(context, "limitations,services") || !Array.isArray(context.services) || !Array.isArray(context.limitations))
    throw new Error("contract-context-shape");
  const graph: ContractGraph = { version: manifest.version, kind: "contract-graph", projectId: manifest.projectId, basisHash: manifest.basisHash, status: manifest.status,
    operations: values["operations.json"] as ContractGraph["operations"], schemas: values["schemas.json"] as ContractGraph["schemas"], relations: values["relations.json"] as ContractGraph["relations"], coverage: values["coverage.json"] as ContractGraph["coverage"], ...context, ...(manifest.version >= 2 ? { http: values["http.json"] as ContractGraph["http"] } : {}), ...(manifest.version === 3 ? { messages: values["messages.json"] as ContractGraph["messages"] } : {}) };
  if ([graph.operations, graph.schemas, graph.relations, graph.coverage].some(value => !Array.isArray(value)))
    throw new Error("contract-payload-shape");
  return { graph, manifest, manifestHash: raw.hash, failed: hasFailure };
}
/** 核对生产者、固定文件集合及来源/重建声明；不执行重建、不认领历史未知文件。 */
export function parseContractArtifact(raw: unknown): ContractArtifact {
  if (!exact(raw, "artifactId,basisHash,createdAt,dependencies,files,kind,manifestHash,manifestPath,producer,producerVersion,projectId,rebuild,version"))
    throw new Error("contract-artifact-shape");
  const value = raw as ContractArtifact, match = CONTRACT_MANIFEST_PATH.exec(value.manifestPath ?? "");
  if (![1, 2, 3].includes(value.version) || value.producer !== "native-contract-spec" || value.producerVersion !== `contract-artifact-v${value.version}` || value.kind !== "contract-graph" || !match ||
    value.basisHash !== match[1] || !digest(value.manifestHash) || typeof value.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId) || !Array.isArray(value.files) || value.files.length !== (payloadNames(value.version).length + 2) ||
    typeof value.createdAt !== "string" || !Number.isFinite(Date.parse(value.createdAt)) ||
    JSON.stringify(value.dependencies) !== JSON.stringify([{ kind: "source-snapshot", sha256: value.basisHash }]) || JSON.stringify(value.rebuild) !== JSON.stringify({ mode: "explicit-contract-build", network: false }))
    throw new Error("contract-artifact-identity");
  const names = ["start.json", ...payloadNames(value.version), "manifest.json"].map(name => `${path.posix.dirname(value.manifestPath)}/${name}`);
  let bytes = 0;
  value.files.forEach((file, i) => {
    if (!exact(file, "bytes,path,sha256") || file.path !== names[i] || !digest(file.sha256) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || (bytes += file.bytes) > 128100000)
      throw new Error("contract-artifact-files");
  });
  if (value.files.at(-1)!.sha256 !== value.manifestHash || value.artifactId !== hash(JSON.stringify([value.producer, value.projectId, value.basisHash, value.files])))
    throw new Error("contract-artifact-digest");
  return value;
}
/**
 * 在待发布图通过 live 校验之后保存各负载，再发布 manifest 与固定生产者归属。
 * @param output 已持有项目锁的输出目录。
 * @param directory 本次独占尝试路径，旧尝试不得覆盖。
 * @param graph 已经用原生索引验证的声明图。
 * @returns manifest 路径/摘要与生产者清单；调用者仍需发布前再次核对基线。
 * @throws 任一保存/读取/容量检查失败时保留现场，不伪造已完成指针。
 */
export function saveContractBundle(output: string, directory: string, graph: ContractGraph) {
  const payloads = [graph.operations, graph.schemas, graph.relations, graph.coverage, { services: graph.services, limitations: graph.limitations }, ...(graph.version >= 2 ? [graph.http] : []), ...(graph.version === 3 ? [graph.messages] : [])];
  const files = payloadNames(graph.version).map((name, i) => { writeContractFile(output, `${directory}/${name}`, payloads[i]); const body = readCacheFile(output, `${directory}/${name}`, 128000000); return { path: name, sha256: body.hash, bytes: body.bytes.length }; });
  const manifestPath = `${directory}/manifest.json`;
  writeContractFile(output, manifestPath, { version: graph.version, kind: "contract-manifest", projectId: graph.projectId, basisHash: graph.basisHash, status: graph.status, files });
  const saved = loadContractBundle(output, manifestPath);
  const artifactFiles = ["start.json", ...payloadNames(graph.version), "manifest.json"].map(name => { const relative = `${directory}/${name}`, body = readCacheFile(output, relative, 128000000); return { path: relative, sha256: body.hash, bytes: body.bytes.length }; });
  const producer = "native-contract-spec" as const;
  const artifact = parseContractArtifact({ version: graph.version, producer, producerVersion: `contract-artifact-v${graph.version}`, kind: "contract-graph", projectId: graph.projectId, basisHash: graph.basisHash,
    artifactId: hash(JSON.stringify([producer, graph.projectId, graph.basisHash, artifactFiles])), files: artifactFiles, manifestPath, manifestHash: saved.manifestHash, createdAt: new Date().toISOString(),
    dependencies: [{ kind: "source-snapshot", sha256: graph.basisHash }], rebuild: { mode: "explicit-contract-build", network: false } });
  writeContractFile(output, `storage/artifacts/${artifact.artifactId}.json`, artifact, 1000000);
  return { manifestPath, manifestHash: saved.manifestHash, artifact };
}
/** 指针单独发布；latest 仅指向完整结果，last-attempt 允许部分结果。 */
export function publishContractPointer(output: string, graph: ContractGraph, saved: {
  manifestPath: string;
  manifestHash: string;
}): void {
  assertWritableStorage(output);
  const pointer = { basisHash: graph.basisHash, relative: saved.manifestPath, sha256: saved.manifestHash };
  for (const name of [...(graph.status === "complete" ? ["latest.json"] : []), "last-attempt.json"]) {
    const target = safeJoin(output, `contracts/${name}`);
    if (fs.existsSync(target))
      readContractFile(output, `contracts/${name}`, 16000);
    atomicWrite(safeJoin(output, `contracts/${name}`), JSON.stringify(pointer) + "\n");
  }
}
