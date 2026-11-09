/**
 * 新派生产物的归属 Repository。发布时登记本次新文件，历史文件不能因为“长得像”而被自动认领。
 * SHA-256 用于一致性核对，不是存储管理员不可伪造的签名；物理维护仍需要独立计划和当前引用核验。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin, validateOutput } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { parseProjectId, projectIdentity } from "./identity";
import type { ArtifactManifest } from "./storage-types";
import type { ProjectConfig } from "./types";
import type { SemanticGraph } from "./semantic-types";
import { assertWritableStorage } from "./storage-compatibility";

const semanticPath = /^graph\/semantic\/([a-f0-9]{64})\/[a-f0-9-]{36}\/graph\.json$/;
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const date = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) && new Date(value).toISOString() === value;

/** 严格字段集合使格式演进必须显式版本化。 */
function exact(raw: unknown, keys: string[]): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).length !== keys.length || keys.some(key => !Object.hasOwn(raw, key))) {
    throw new Error("产物清单字段无效");
  }
  return raw as Record<string, unknown>;
}

/** 身份绑定生产者、输入基线和实际文件；时间与物理目录别名不能改变所有权对象。 */
function artifactId(projectId: string, basisHash: string, files: ArtifactManifest["files"]): string {
  return hash(JSON.stringify(["native-semantic-graph", "semantic-artifact-v1", projectId, basisHash, files]));
}

/**
 * 只解析已实现生产者，不接受用户自报的新 kind 或任意文件目录。
 * @param raw 有界读取并解析的原始 JSON。
 * @returns 经校验的清单；不读取其声明路径、不探测工具。
 */
export function parseArtifactManifest(raw: unknown): ArtifactManifest {
  const value = exact(raw, ["version", "projectId", "artifactId", "producer", "producerVersion", "kind", "createdAt", "lastCompletedAt",
    "basisHash", "files", "dependencies", "rebuild", "retentionClass", "state"]);
  const projectId = parseProjectId(value.projectId);
  if (value.version !== 1 || !projectId || value.producer !== "native-semantic-graph" || value.producerVersion !== "semantic-artifact-v1" ||
    value.kind !== "semantic-graph" || value.retentionClass !== "derived" || !digest(value.basisHash) || !digest(value.artifactId) ||
    !date(value.createdAt) || !["complete", "partial"].includes(String(value.state)) || !Array.isArray(value.files) || value.files.length !== 1 ||
    !Array.isArray(value.dependencies) || value.dependencies.length !== 1) throw new Error("产物清单身份或版本无效");
  if (value.state === "complete" ? value.lastCompletedAt !== value.createdAt : value.lastCompletedAt !== null) throw new Error("产物完成时间与状态不符");
  const item = exact(value.files[0], ["path", "sha256", "bytes", "mediaType"]);
  if (typeof item.path !== "string" || semanticPath.exec(item.path)?.[1] !== value.basisHash || !digest(item.sha256) ||
    !Number.isSafeInteger(item.bytes) || (item.bytes as number) < 1 || (item.bytes as number) > 128000000 || item.mediaType !== "application/json") throw new Error("产物文件范围无效");
  const dependency = exact(value.dependencies[0], ["kind", "reference", "sha256"]);
  if (dependency.kind !== "source-snapshot" || !digest(dependency.reference) || dependency.sha256 !== dependency.reference) throw new Error("产物来源依赖无效");
  const rebuild = exact(value.rebuild, ["mode", "network", "toolAvailability"]);
  if (rebuild.mode !== "on-index-replay" || rebuild.network !== false || rebuild.toolAvailability !== "not-probed" ||
    value.artifactId !== artifactId(projectId, value.basisHash, value.files as ArtifactManifest["files"])) throw new Error("产物归属摘要或重建声明无效");
  return value as unknown as ArtifactManifest;
}

/** 将归属声明和实际图文件关联；历史图不需要冒充当前源码，也不能把声明当重建已成功。 */
export function verifySemanticArtifact(manifest: ArtifactManifest, bytes: Buffer): boolean {
  const file = manifest.files[0]!;
  if (file.bytes !== bytes.length || file.sha256 !== hash(bytes)) return false;
  try {
    const graph = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as SemanticGraph;
    return graph.version === 2 && graph.kind === "semantic-graph" && graph.projectId === manifest.projectId &&
      graph.basisHash === manifest.basisHash && graph.inputHash === manifest.dependencies[0]!.sha256 && graph.status === manifest.state &&
      hash(JSON.stringify([graph.inputHash, graph.providers])) === graph.basisHash && Array.isArray(graph.nodes) && Array.isArray(graph.edges) && Array.isArray(graph.files);
  } catch { return false; }
}

/**
 * 在已通过语义校验的新图发布之后，独占登记其归属。调用方持有项目操作锁。
 * @param cfg 固定项目输出；不能与源码互相包含。
 * @param relative 本次新建的 graph.json 相对路径。
 * @param graph 已经校验的图对象；磁盘字节仍再次比对。
 * @returns 独占保存的 manifest 相对路径。
 * @throws 目标已存在、文件内容变化或身份不符时保留现场并失败。
 */
export function recordSemanticArtifact(cfg: ProjectConfig, relative: string, graph: SemanticGraph): string {
  assertWritableStorage(cfg.output, cfg.projectId);
  validateOutput(cfg.root, cfg.output); assertCacheRoot(cfg.output);
  const body = readCacheFile(cfg.output, relative, 128000000);
  if (fs.lstatSync(safeJoin(cfg.output, relative)).nlink !== 1 || body.hash !== hash(JSON.stringify(graph, null, 2) + "\n")) throw new Error("新语义产物字节或物理归属不符");
  const files: ArtifactManifest["files"] = [{ path: relative, sha256: body.hash, bytes: body.bytes.length, mediaType: "application/json" }];
  const createdAt = new Date().toISOString(), projectId = projectIdentity(cfg);
  const manifest = parseArtifactManifest({ version: 1, projectId, artifactId: artifactId(projectId, graph.basisHash, files),
    producer: "native-semantic-graph", producerVersion: "semantic-artifact-v1", kind: "semantic-graph", createdAt,
    lastCompletedAt: graph.status === "complete" ? createdAt : null, basisHash: graph.basisHash, files,
    dependencies: [{ kind: "source-snapshot", reference: graph.inputHash, sha256: graph.inputHash }],
    rebuild: { mode: "on-index-replay", network: false, toolAvailability: "not-probed" }, retentionClass: "derived", state: graph.status });
  if (!verifySemanticArtifact(manifest, body.bytes)) throw new Error("新语义产物与清单不符");
  const target = `storage/artifacts/${manifest.artifactId}.json`, full = safeJoin(cfg.output, target);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const fd = fs.openSync(full, "wx");
  try { fs.writeFileSync(fd, JSON.stringify(manifest, null, 2) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  return target;
}
