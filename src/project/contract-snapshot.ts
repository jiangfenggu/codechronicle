/**
 * 原生契约离线快照：只读当前图/索引，复制明确参与契约的正文，最后发布manifest。
 * 不运行Java、模型、git checkout或构建。历史读取只核对封存材料，不访问旧项目路径。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, relativePath, isWithin, realLocation, safeJoin } from "./paths";
import { QuerySnapshot } from "./query-snapshot";
import { parseContractConfig } from "./contract-config";
import { contractInput, contractProtocolHash, selectContractInputs } from "./contract-input";
import { contractJavaTools } from "./contract-message";
import { selectJavaContracts } from "./contract-java";
import { parseStoredContractGraph } from "./contract-validation";
import { parseContractInput } from "./contract-worker";
import { loadContractBundle, CONTRACT_MANIFEST_PATH } from "./contract-store";
import { parseContractJson } from "./contract-json-source";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { taskSignal } from "../cancellation";
import type { ProjectConfig, ProjectIndex, SourceFile } from "./types";
import type { ContractConfig } from "./contract-types";
import type { SemanticToolIdentity } from "./semantic-types";
import type { ContractComparisonSide } from "./contract-diff-types";

interface SealedFile { id: string; repo: string; path: string; hash: string; bytes: number; truncated: boolean; text: string | null }
export interface ContractSnapshot extends ContractComparisonSide {
    version: 1;
    kind: "contract-source-snapshot";
    createdAt: string;
    nativeManifestHash: string;
    config: ContractConfig;
    tools: SemanticToolIdentity[];
    files: SealedFile[];
    omissions: ProjectIndex["omissions"];
    /** 仅用于新产物的输出边界拒绝，inspect绝不读取这些历史目录。不是工具配置或凭证。 */
    originLocations: { platform: string; sourceRoot: string; nativeOutput: string };
}
const MAX_BYTES = 128000000;
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const exact = (v: unknown, keys: string): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).sort().join(",") === keys;
/** 属于快照容器的稳定安全边界，未知图协议也必须验证；不访问这些历史目录。 */
function parseOriginLocations(raw: unknown): ContractSnapshot["originLocations"] {
    if (!exact(raw, "nativeOutput,platform,sourceRoot") || typeof raw.platform !== "string" || !["win32", "linux", "darwin"].includes(raw.platform) ||
        [raw.sourceRoot, raw.nativeOutput].some(p => typeof p !== "string" || !p || p.length > 4000 || /[\x00\r\n]/.test(p) || !(raw.platform === "win32" ? path.win32 : path.posix).isAbsolute(p))) throw new Error("contract-snapshot-origin-locations");
    return raw as unknown as ContractSnapshot["originLocations"];
}
/** 配置仅保留契约选择/语言模式，不封存本机工具路径、其他模型配置或任何凭证。 */
function portable(config: ContractConfig): ContractConfig { const { java, ...rest } = config; return { ...rest, ...(java ? { java: { javaExe: "java", languageLevel: java.languageLevel } } : {}) }; }
export function contractSnapshotProtocol() {
    const files = ["contract-snapshot", "contract-diff-types", "contract-diff-core", "contract-diff-service", "contract-diff-cli", "contract-diff-execution", "contract-diff-worker"].map(name => [name, readCacheFile(__dirname, name + path.extname(__filename), 2000000).hash]);
    return hash(JSON.stringify(["contract-snapshot-v1", contractProtocolHash(), files]));
}
function requiredFiles(index: ProjectIndex, config: ContractConfig, projectId: string, basisHash: string) {
    const selected = selectContractInputs(index, config), input = { ...selected, config, projectId, basisHash };
    const ids = new Set(selected.files.map(f => f.source.id));
    for (const group of selectJavaContracts(index, input, ["spring-web", "openfeign", "spring-kafka"]).groups) for (const file of group.files) ids.add(file.id);
    return { input, ids };
}
function dialects(index: ProjectIndex, config: ContractConfig): Record<string, string> {
    const out: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const spec of config.specs) {
        const file = index.files.find(f => f.id === spec.fileId); if (!file?.text || file.truncated) continue;
        try {
            if (spec.format === "proto") out[file.id] = "proto3";
            else { const ast = parseContractJson(file.text, config.maxNodes, Math.min(128, config.maxSchemaDepth + 16)); const value = ast.root.properties?.get("openapi")?.value.scalar; if (spec.role === "definition") out[file.id] = "json-schema"; else if (typeof value === "string") out[file.id] = value; }
        } catch { /* 未解析文件仍在覆盖内，没有方言证明就不能跨快照比较。 */ }
    }
    return out;
}
/** 基于源元数据构造纯校验视图。空text仅代表未选择正文，若后来被选中必须拒绝。 */
function sealedIndex(files: SealedFile[], projectId: string, omissions: ProjectIndex["omissions"]): ProjectIndex {
    const sources: SourceFile[] = files.map(f => ({ ...f, text: f.text ?? "", language: f.path.endsWith(".java") ? "java" : "config", kind: "config", symbols: [], imports: [] }));
    return { version: 1, projectId, root: "sealed-input", generatedAt: "2000-01-01T00:00:00.000Z", files: sources, omissions, reusedFiles: 0, repositories: [...new Set(files.map(f => f.repo))].map(id => ({ id, root: "sealed-input", git: false, head: null })), history: {} };
}
/** 严格校验封存来源、原生选择、规格重算与Java纯匹配；不访问封存配置中的旧工具目录。 */
export function validateContractSnapshot(raw: unknown): ContractSnapshot {
    if (!exact(raw, "config,createdAt,dialects,files,graph,kind,nativeManifestHash,omissions,originLocations,projectId,protocolHash,scopeHash,snapshotHash,toolHash,tools,version") || raw.version !== 1 || raw.kind !== "contract-source-snapshot" || typeof raw.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw.projectId) || typeof raw.createdAt !== "string" || !Number.isFinite(Date.parse(raw.createdAt)) || ![raw.nativeManifestHash, raw.protocolHash, raw.scopeHash, raw.snapshotHash, raw.toolHash].every(digest)) throw new Error("contract-snapshot-shape");
    const value = raw as unknown as ContractSnapshot, { snapshotHash, ...body } = value;
    if (hash(JSON.stringify(body)) !== snapshotHash) throw new Error("contract-snapshot-hash");
    if (contractSnapshotProtocol() !== value.protocolHash) throw new Error("contract-snapshot-protocol-incomparable");
    parseOriginLocations(value.originLocations);
    const config = parseContractConfig(value.config)!;
    if (!config.enabled || JSON.stringify(portable(config)) !== JSON.stringify(value.config) || hash(JSON.stringify(config)) !== value.scopeHash) throw new Error("contract-snapshot-config");
    if (!Array.isArray(value.files) || value.files.length > 100000 || !Array.isArray(value.omissions) || value.omissions.length > 100000 || value.omissions.some(o => !exact(o, "path,reason") || typeof o.path !== "string" || typeof o.reason !== "string" || o.reason.length > 4000)) throw new Error("contract-snapshot-inventory");
    const ids = new Set<string>(); let bytes = 0;
    for (const f of value.files) {
        if (!exact(f, "bytes,hash,id,path,repo,text,truncated") || typeof f.id !== "string" || typeof f.path !== "string" || typeof f.repo !== "string") throw new Error("contract-snapshot-file");
        relativePath(f.id); relativePath(f.path); relativePath(f.repo);
        if (f.id !== `${f.repo}/${f.path}` || ids.has(f.id) || !digest(f.hash) || !Number.isSafeInteger(f.bytes) || f.bytes < 0 || f.bytes > 64000000 || typeof f.truncated !== "boolean" || f.text !== null && (typeof f.text !== "string" || Buffer.byteLength(f.text) !== f.bytes || hash(f.text) !== f.hash)) throw new Error("contract-snapshot-file-binding");
        ids.add(f.id); if (f.text !== null) bytes += f.bytes;
    }
    if (bytes > config.maxInputBytes || bytes > MAX_BYTES) throw new Error("contract-snapshot-source-budget");
    if (!Array.isArray(value.tools) || value.tools.length > 1000 || value.tools.some(t => !exact(t, "helperHash,providerId,providerVersion,runtimeVersion") || !digest(t.helperHash) || typeof t.providerId !== "string" || typeof t.providerVersion !== "string" || typeof t.runtimeVersion !== "string") || hash(JSON.stringify(value.tools)) !== value.toolHash) throw new Error("contract-snapshot-tools");
    const index = sealedIndex(value.files, value.projectId, value.omissions), selection = requiredFiles(index, config, value.projectId, value.graph.basisHash);
    if (value.files.some(f => selection.ids.has(f.id) !== (f.text !== null))) throw new Error("contract-snapshot-selected-body-missing-or-extra");
    if (JSON.stringify(dialects(index, config)) !== JSON.stringify(value.dialects)) throw new Error("contract-snapshot-dialect");
    const graph = parseStoredContractGraph(value.graph, selection.input, index, tool => value.tools.some(t => JSON.stringify(t) === JSON.stringify(tool)));
    const expectedTools = contractJavaTools(graph);
    if (JSON.stringify(expectedTools) !== JSON.stringify(value.tools)) throw new Error("contract-snapshot-tool-set");
    // 纯规格解析重新运行于封存原文，避免只核hash就漏掉被移走的schema约束或Proto字段。
    const specification = parseContractInput(selection.input);
    for (const key of ["operations", "schemas", "relations", "coverage", "services"] as const) if (JSON.stringify(specification[key]) !== JSON.stringify(graph[key])) throw new Error("contract-snapshot-spec-not-reproducible");
    taskSignal()?.throwIfAborted(); return value;
}
function read(root: string, name: string, max = MAX_BYTES) {
    const file = safeJoin(root, name), st = fs.lstatSync(file); if (!st.isFile() || st.nlink !== 1 || st.size > max) throw new Error("contract-snapshot-file-invalid");
    const body = readCacheFile(root, name, st.size);
    if (body.bytes.length !== st.size || fs.lstatSync(file).nlink !== 1) throw new Error("contract-snapshot-file-changed");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body.bytes);
    parseContractJson(text, 2000000, 128); return { ...body, value: JSON.parse(text) as unknown };
}
/** 只核对容器和原字节；未知历史协议只用于报告“不可比较”，绝不送入当前图解释器。 */
function readSnapshotContainer(directory: string, expectedHash?: string) {
    assertCacheRoot(directory); const entries = fs.readdirSync(directory, { withFileTypes: true });
    if (entries.length !== 3 || entries.some(e => !e.isFile() || !["start.json", "snapshot.json", "manifest.json"].includes(e.name))) throw new Error("contract-snapshot-layout");
    const manifest = read(directory, "manifest.json", 16000), start = read(directory, "start.json", 16000), m = manifest.value;
    if (expectedHash !== undefined && manifest.hash !== expectedHash || !exact(m, "bytes,kind,projectId,sha256,snapshotHash,version") || m.version !== 1 || m.kind !== "contract-snapshot-manifest" || !digest(m.sha256) || !digest(m.snapshotHash) || !Number.isSafeInteger(m.bytes) || Number(m.bytes) < 1 || Number(m.bytes) > MAX_BYTES) throw new Error("contract-snapshot-manifest");
    const file = read(directory, "snapshot.json", Number(m.bytes)), s = start.value;
    if (file.hash !== m.sha256 || file.bytes.length !== m.bytes || !exact(s, "kind,projectId,snapshotHash,version") || s.version !== 1 || s.kind !== "contract-snapshot-start" || s.projectId !== m.projectId || s.snapshotHash !== m.snapshotHash) throw new Error("contract-snapshot-file-chain");
    const raw = file.value;
    if (!exact(raw, "config,createdAt,dialects,files,graph,kind,nativeManifestHash,omissions,originLocations,projectId,protocolHash,scopeHash,snapshotHash,toolHash,tools,version") || raw.version !== 1 || raw.kind !== "contract-source-snapshot" || raw.projectId !== m.projectId || raw.snapshotHash !== m.snapshotHash || ![raw.protocolHash, raw.scopeHash, raw.toolHash, raw.nativeManifestHash].every(digest)) throw new Error("contract-snapshot-manifest-binding");
    if (typeof raw.projectId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(raw.projectId)) throw new Error("contract-snapshot-project-id");
    parseOriginLocations(raw.originLocations);
    const { snapshotHash, ...body } = raw; if (hash(JSON.stringify(body)) !== snapshotHash) throw new Error("contract-snapshot-hash");
    if (read(directory, "manifest.json", 16000).hash !== manifest.hash || read(directory, "snapshot.json", Number(m.bytes)).hash !== file.hash || read(directory, "start.json", 16000).hash !== start.hash) throw new Error("contract-snapshot-changed-during-read");
    return { directory: path.resolve(directory), manifestHash: manifest.hash, raw };
}
export function readContractSnapshot(directory: string, expectedHash?: string) {
    const loaded = readSnapshotContainer(directory, expectedHash);
    return { directory: loaded.directory, manifestHash: loaded.manifestHash, snapshot: validateContractSnapshot(loaded.raw) };
}
/** 旧协议的文件完整性可观察，语义验证明确未执行；不能把它转成current或compatible。 */
export function inspectContractSnapshot(directory: string, expectedHash?: string) {
    const loaded = readSnapshotContainer(directory, expectedHash), r = loaded.raw;
    const envelope = { directory: loaded.directory, manifestHash: loaded.manifestHash, projectId: String(r.projectId), snapshotHash: String(r.snapshotHash), protocolHash: String(r.protocolHash), scopeHash: String(r.scopeHash), toolHash: String(r.toolHash), originLocations: parseOriginLocations(r.originLocations) };
    if (r.protocolHash !== contractSnapshotProtocol()) return { ...envelope, status: "protocol-incomparable" as const, snapshot: null };
    return { ...envelope, status: "verified" as const, snapshot: validateContractSnapshot(r) };
}
function write(directory: string, name: string, value: unknown) { assertCacheRoot(directory); const body = JSON.stringify(value, null, 2) + "\n"; if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("contract-snapshot-output-budget"); const fd = fs.openSync(safeJoin(directory, name), "wx", 0o600); try { fs.writeFileSync(fd, body); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } assertCacheRoot(directory); return { hash: hash(body), bytes: Buffer.byteLength(body) }; }
export async function createContractSnapshot(cfg: ProjectConfig, output: string, hooks: { beforePublish?: () => void | Promise<void>; afterSnapshotWrite?: () => void | Promise<void> } = {}) {
    const destination = realLocation(output), protectedPaths = [cfg.root, cfg.output].map(realLocation);
    if (fs.existsSync(output) || protectedPaths.some(p => isWithin(destination, p) || isWithin(p, destination))) throw new Error("contract-snapshot-output-overlap");
    assertCacheRoot(output); const snapshot = new QuerySnapshot(cfg); await snapshot.initialize(); const index = snapshot.requireIndex(), input = contractInput(index, cfg);
    const pointer = snapshot.json("contracts/last-attempt.json", 16000);
    if (!exact(pointer, "basisHash,relative,sha256") || pointer.basisHash !== input.basisHash || typeof pointer.relative !== "string" || !CONTRACT_MANIFEST_PATH.test(pointer.relative) || !digest(pointer.sha256)) throw new Error("contract-snapshot-current-graph-required");
    const dir = path.posix.dirname(pointer.relative); const names = snapshot.list(dir, 10);
    for (const name of names) snapshot.read(`${dir}/${name}`, MAX_BYTES);
    // 内层复读同一材料也在分配前扣额度；随后snapshot.verify检查前后字节一致性。
    const bundle = loadContractBundle(cfg.output, pointer.relative, pointer.sha256, bytes => snapshot.accountNativeReads(bytes)); if (bundle.failed) throw new Error("contract-snapshot-failed-attempt");
    const graph = parseStoredContractGraph(bundle.graph, input, index), config = portable(input.config), { ids } = requiredFiles(index, config, input.projectId, graph.basisHash);
    const files = index.files.map(f => ({ id: f.id, repo: f.repo, path: f.path, hash: f.hash, bytes: f.bytes, truncated: f.truncated, text: ids.has(f.id) ? f.text : null }));
    const tools = contractJavaTools(graph);
    const body = { version: 1 as const, kind: "contract-source-snapshot" as const, projectId: input.projectId, createdAt: new Date().toISOString(), protocolHash: contractSnapshotProtocol(), scopeHash: hash(JSON.stringify(config)), toolHash: hash(JSON.stringify(tools)), tools, config, files, omissions: index.omissions, graph, nativeManifestHash: bundle.manifestHash, dialects: dialects(index, config), originLocations: { platform: process.platform, sourceRoot: realLocation(cfg.root), nativeOutput: realLocation(cfg.output) } };
    const value = validateContractSnapshot({ ...body, snapshotHash: hash(JSON.stringify(body)) });
    if (Buffer.byteLength(JSON.stringify(value, null, 2)) + 1 > MAX_BYTES) throw new Error("contract-snapshot-output-budget");
    await hooks.beforePublish?.(); await snapshot.verify(); if (contractSnapshotProtocol() !== value.protocolHash || contractInput(index, cfg).basisHash !== input.basisHash) throw new Error("contract-snapshot-source-changed"); taskSignal()?.throwIfAborted();
    fs.mkdirSync(path.dirname(output), { recursive: true }); assertCacheRoot(output); fs.mkdirSync(output);
    write(output, "start.json", { version: 1, kind: "contract-snapshot-start", projectId: value.projectId, snapshotHash: value.snapshotHash }); const saved = write(output, "snapshot.json", value);
    await hooks.afterSnapshotWrite?.();
    await snapshot.verify(); taskSignal()?.throwIfAborted();
    write(output, "manifest.json", { version: 1, kind: "contract-snapshot-manifest", projectId: value.projectId, snapshotHash: value.snapshotHash, sha256: saved.hash, bytes: saved.bytes });
    return readContractSnapshot(output);
}
