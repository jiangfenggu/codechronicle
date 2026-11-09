/** 演进应用服务：有界只读分析、前后复核、不可变发布；GET 不生成建议、不写 K/X 或维护提案。 */
import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { hash, safeJoin, withProjectLock } from "./paths";
import { assertCacheRoot, readCacheFile } from "./cache-storage";
import { readEvolutionInput, evolutionProtocolHash, evolutionConfigHash } from "./evolution-input";
import { analyzeEvolution } from "./evolution-analysis";
import { parseEvolutionConfig, parseEvolutionOptions, EVOLUTION_DEFAULTS } from "./evolution-config";
import { evolutionDirectory, loadEvolution, writeEvolution, saveEvolutionBundle, publishEvolutionPointer } from "./evolution-store";
import { parseEventLedger } from "./events";
import { evolutionExact, EVOLUTION_NATIVE_FILES } from "./evolution-validation";
import { projectIdentity } from "./identity";
import { QuerySnapshot, QueryError } from "./query-snapshot";
import { taskSignal } from "../cancellation";
import { recordEvolutionArtifact } from "./evolution-artifact";
import type { ProjectConfig } from "./types";
import type { EvolutionOptions, EvolutionHooks, EvolutionStart } from "./evolution-types";
/**
 * 显式分析写入独立目录；不调用 planMemoryMaintenance，不改变 K/X、事件或旧审核。
 * Java 对照：应用服务负责锁和发布顺序，领域分析器返回数据，Repository 负责固定格式写入。
 * await 会等待异步核验；try/catch 保留失败尝试，不能把“文件已写”直接当成功。
 * @returns 本次独立 analysisId、输入 basisHash、清单摘要与覆盖统计。
 * @throws 配置关闭、来源过期、预算不足或取消；已开始的尝试保留 failure，latest 不前移。
 */
export async function planEvolution(cfg: ProjectConfig, raw: EvolutionOptions = {}, hooks: EvolutionHooks = {}) {
    const options = parseEvolutionOptions(raw), settings = parseEvolutionConfig(cfg.memoryEvolution) ?? EVOLUTION_DEFAULTS;
    if (!settings.enabled)
        throw new Error("memoryEvolution 默认关闭，请显式开启本地分析");
    assertCacheRoot(cfg.output);
    const signal = taskSignal();
    signal?.throwIfAborted();
    return withProjectLock(cfg.output, async () => {
        const read = await readEvolutionInput(cfg, options), analysisId = randomUUID(), createdAt = new Date().toISOString();
        const start: EvolutionStart = { version: 1, kind: "evolution-start", analysisId, projectId: read.input.projectId, basisHash: read.input.basisHash, createdAt }, dir = evolutionDirectory(analysisId);
        const analyses = safeJoin(cfg.output, "evolution/analyses");
        if (fs.existsSync(analyses)) {
            const handle = fs.opendirSync(analyses);
            let count = 0;
            try {
                for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
                    if (++count >= 1000 || !entry.isDirectory() || entry.isSymbolicLink())
                        throw new Error("演进历史容量或目录类型无效");
                }
            }
            finally {
                handle.closeSync();
            }
        }
        fs.mkdirSync(safeJoin(cfg.output, dir), { recursive: true });
        writeEvolution(cfg.output, `${dir}/start.json`, start, 16000);
        publishEvolutionPointer(cfg.output, "last-attempt", start);
        try {
            const analysis = analyzeEvolution(read, cfg, analysisId, createdAt);
            signal?.throwIfAborted();
            await hooks.beforePublish?.();
            await read.snapshot.verify();
            signal?.throwIfAborted();
            const saved = saveEvolutionBundle(cfg.output, start, read.input, analysis, settings.maxOutputBytes);
            await read.snapshot.verify();
            signal?.throwIfAborted();
            recordEvolutionArtifact(cfg.output, analysisId);
            publishEvolutionPointer(cfg.output, "latest", start);
            return { analysisId, directory: safeJoin(cfg.output, dir), basisHash: start.basisHash, manifestHash: saved.manifestHash, status: "complete", coverage: analysis.coverage, suggestions: analysis.suggestions.length, execution: "local-analysis-only-no-knowledge-write" };
        }
        catch (error) {
            writeEvolution(cfg.output, `${dir}/failure.json`, { version: 1, kind: "evolution-failure", analysisId, basisHash: start.basisHash, status: signal?.aborted ? "interrupted" : "failed", reason: "analysis-not-published" }, 16000);
            throw error;
        }
    });
}
/**
 * 查询最近尝试或明确 analysisId，只读保存产物；输入不符标 stale，不改写旧文件。
 * @param accountRead 内部预算委托，复读会再次计量；身份/指针采用固定上限预留，不作为精确 I/O 指标。
 * @returns 保存结果与当前性。status 与 attemptStatus 分开，过去成功不意味着现在仍可复用。
 */
export async function inspectEvolution(cfg: ProjectConfig, analysisId?: string, accountRead?: (bytes: number) => void) {
    assertCacheRoot(cfg.output);
    const settings = parseEvolutionConfig(cfg.memoryEvolution) ?? EVOLUTION_DEFAULTS;
    let id = analysisId, pointer: ReturnType<typeof readCacheFile> | undefined;
    if (!id) {
        try {
            accountRead?.(16000);
            pointer = readCacheFile(cfg.output, "evolution/last-attempt.json", 16000);
        }
        catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ENOENT")
                return { status: "not-built", analysis: null, input: null };
            throw e;
        }
        if (fs.lstatSync(safeJoin(cfg.output, "evolution/last-attempt.json")).nlink !== 1)
            throw new Error("演进指针拒绝硬链接");
        const p = evolutionExact(JSON.parse(pointer.bytes.toString("utf8")), "version,analysisId,projectId,basisHash");
        if (p.version !== 1 || p.projectId !== projectIdentity(cfg) || typeof p.analysisId !== "string")
            throw new Error("演进指针身份无效");
        id = p.analysisId;
    }
    accountRead?.(4096);
    const loaded = loadEvolution(cfg.output, id, settings.maxOutputBytes + 64000, accountRead);
    if (loaded.start.projectId !== projectIdentity(cfg))
        throw new Error("演进产物项目身份不符");
    if (pointer && JSON.parse(pointer.bytes.toString("utf8")).basisHash !== loaded.start.basisHash)
        throw new Error("演进指针基线不符");
    let status = loaded.status;
    if (loaded.input) {
        try {
            const current = await readEvolutionInput(cfg, loaded.input.options, accountRead);
            await current.snapshot.verify();
            if (current.input.basisHash !== loaded.input.basisHash)
                status = "stale";
        }
        catch (error) {
            if (error instanceof QueryError && [413, 503].includes(error.status))
                throw error;
            status = "stale";
        }
    }
    const reread = loadEvolution(cfg.output, id, settings.maxOutputBytes + 64000, accountRead);
    if (hash(JSON.stringify(reread)) !== hash(JSON.stringify(loaded)))
        throw new Error("查询期间演进产物变化");
    if (pointer) {
        accountRead?.(16000);
        if (readCacheFile(cfg.output, "evolution/last-attempt.json", 16000).hash !== pointer.hash)
            throw new Error("查询期间演进指针变化");
    }
    return { status, analysis: loaded.analysis, input: loaded.input, analysisId: id, basisHash: loaded.start.basisHash, attemptStatus: loaded.status };
}
/** Web 只读投影使用保存 parser，并将资料纳入最终快照，不因为页面打开而重新分析。 */
export async function queryEvolution(snapshot: QuerySnapshot, params: Record<string, string>) {
    const accountRead = (bytes: number) => snapshot.accountNativeReads(bytes);
    if (!params.analysisId)
        snapshot.read("evolution/last-attempt.json", 16000);
    const result = await inspectEvolution(snapshot.cfg, params.analysisId, accountRead);
    if (result.analysisId) {
        const observed = loadEvolution(snapshot.cfg.output, result.analysisId, 32064000, accountRead);
        snapshot.bind("evolution-bundle", hash(JSON.stringify(observed)), () => hash(JSON.stringify(loadEvolution(snapshot.cfg.output, result.analysisId!, 32064000, accountRead))));
        if (result.analysis && hash(JSON.stringify(observed.analysis)) !== hash(JSON.stringify(result.analysis)))
            throw new Error("演进查询期间产物变化");
        // 失败或中断同样绑定残留字节；不能只比较 status 而漏掉半写文件的并发改变。
        const dir = evolutionDirectory(result.analysisId);
        for (const name of snapshot.list(dir, 7))
            snapshot.read(`${dir}/${name}`, 32000000);
    }
    if (!result.analysis)
        return { data: { status: result.status }, items: [] };
    const analysis = result.analysis;
    if (!params.analysisId)
        snapshot.read("evolution/last-attempt.json", 16000);
    snapshot.bind("evolution-protocol", evolutionProtocolHash(accountRead), () => evolutionProtocolHash(accountRead));
    snapshot.bind("evolution-config", evolutionConfigHash(snapshot.cfg), () => evolutionConfigHash(snapshot.cfg));
    // 输入路径先经保存格式的固定核心/事件产物闭包验证，再参与本次只读快照。
    const currentEvents = parseEventLedger(snapshot.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, snapshot.projectId!);
    const nativePaths = new Set<string>([...EVOLUTION_NATIVE_FILES, ...currentEvents.flatMap(event => event.artifact ? [event.artifact.path] : [])]);
    for (const file of result.input!.files)
        if (nativePaths.has(file.relative))
            snapshot.read(file.relative, Math.max(file.bytes, 32000000));
    // inspect 完成到外层读取之间仍可能有写入；当前状态必须绑定响应最终采用的同一份字节。
    if (result.status === "complete" && result.input!.files.some(file => { const current = snapshot.files.get(file.relative); return !current || current.sha256 !== file.sha256 || current.bytes !== file.bytes; }))
        result.status = "stale";
    const section = params.section ?? "nodes";
    if (!["nodes", "edges", "suggestions", "events", "operations", "coverage"].includes(section))
        throw new Error("演进 section 无效");
    if (params.id && !/^[KX]:[a-f0-9]{24}(?::[1-9][0-9]*)?$/.test(params.id))
        throw new Error("演进 id 必须是完整类型化条目/修订引用");
    if (params.relation && !["revision-next", "derived-from", "supersedes", "conflicts", "operation-output"].includes(params.relation))
        throw new Error("演进 relation 无效");
    const matches = (ref: string) => !params.id || ref === params.id || ref.startsWith(params.id + ":");
    const items = section === "nodes" ? analysis.timeline.nodes.filter(n => matches(n.reference)) : section === "edges" ? analysis.timeline.edges.filter(e => (!params.relation || e.kind === params.relation) && (matches(e.from) || matches(e.to))) : section === "suggestions" ? analysis.suggestions.filter(s => s.references.some(matches)) : section === "events" ? analysis.timeline.events : section === "operations" ? analysis.timeline.operations.filter(o => o.outputRevisions.some(matches)) : [analysis.coverage];
    return { data: { status: result.status, analysisId: analysis.analysisId, basisHash: analysis.basisHash, analyzedAt: analysis.generatedAt, options: result.input!.options, section, analysisCoverage: analysis.coverage, suggestionsAre: "not-reviewed-not-converted-not-used-as-context" }, items };
}
