/** MEMORY-1 有界原生快照：只读身份/索引/KX/实际引用事件产物，协议摘要绑定应用实现，不保存秘密配置。 */
import * as path from "node:path";
import * as fs from "node:fs";
import { QuerySnapshot } from "./query-snapshot";
import { readCacheFile } from "./cache-storage";
import { hash } from "./paths";
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { parseEventLedger } from "./events";
import { parseEvolutionConfig, parseEvolutionOptions, EVOLUTION_DEFAULTS } from "./evolution-config";
import { maintenanceScope } from "./memory-maintenance";
import type { MaintenanceAnalysisEntry } from "./maintenance-analysis";
import type { ProjectConfig } from "./types";
import type { EvolutionInput, EvolutionOptions } from "./evolution-types";
/** 当前安装应用的协议。更新代码后旧分析仍可查看，但不能被标成当前输入。 */
export function evolutionProtocolHash(accountRead?: (bytes: number) => void): string {
    const modules = ["candidate-import-record", "memory-ledger", "relation-web-native", "relation-web-validation", "relation-web-store", "relation-web-commands","evolution-relation-types", "evolution-relation-validation", "evolution-relation-store", "evolution-relation", "maintenance-conversion-target", "evolution-types", "evolution-config", "evolution-input", "evolution-analysis", "evolution-store", "evolution-validation", "evolution-service", "evolution-artifact", "evolution-governance-types", "evolution-governance-validation", "evolution-governance-store", "evolution-governance", "evolution-web-types", "evolution-web-validation", "evolution-web-store", "evolution-web-native", "evolution-web-query", "evolution-web-commands", "maintenance-analysis", "memory-maintenance", "maintenance-store", "domain-store", "experience-store", "events", "scenario-rules", "query-snapshot", "baseline"];
    const extension = path.extname(__filename);
    return hash(JSON.stringify(["memory-evolution-v1", process.version, modules.map(name => { const filename = name + extension, size = fs.statSync(path.join(__dirname, filename)).size; if (size > 2000000)
            throw new Error("演进协议文件超过预算"); accountRead?.(size); return [name, readCacheFile(__dirname, filename, size).hash]; })]));
}
/** 仅绑定实际影响演进的配置；不将模型端点/凭证或无关 Web 开关写入独立产物。 */
export function evolutionConfigHash(cfg: ProjectConfig): string { return hash(JSON.stringify([parseEvolutionConfig(cfg.memoryEvolution) ?? EVOLUTION_DEFAULTS, cfg.root, cfg.projectId ?? null, cfg.maxFiles, cfg.maxFileBytes, cfg.maxIndexBytes, cfg.exclude])); }
export function evolutionBasis(input: Omit<EvolutionInput, "basisHash">): string { return hash(JSON.stringify(input)); }
/**
 * 取得演进使用的只读输入。它不调用 index，因此索引缺失/过期必须由操作者显式处理。
 * @param accountRead 内部 Web 调用的预算委托；类似 Java 注入 LongConsumer，普通 CLI 不必传入。
 * @returns 索引、严格账本、筛选记录以及可在发布前再次 verify 的快照。
 * TypeScript 的 Awaited<ReturnType<...>> 可从本函数推导异步返回类型，避免手写两份 DTO 失配。
 */
export async function readEvolutionInput(cfg: ProjectConfig, options: EvolutionOptions = {}, accountRead?: (bytes: number) => void) {
    const settings = parseEvolutionConfig(cfg.memoryEvolution) ?? EVOLUTION_DEFAULTS, selection = parseEvolutionOptions(options);
    // QuerySnapshot 的文件读取算法共用，但使用演进独立预算；原配置不修改。
    const snapshot = new QuerySnapshot({ ...cfg, web: { enabled: false, allowTasks: false, allowReview: false, allowApply: false, sessionIdleMs: 1000, sessionMaxMs: 1000, maxSessions: 1, maxGraphNodes: 1, maxGraphEdges: 1, maxQueryBytes: 2000000, maxReadBytes: settings.maxInputBytes } }, accountRead);
    await snapshot.initialize();
    const index = snapshot.requireIndex(), projectId = snapshot.projectId!;
    if (selection.scope && !index.repositories.some(repo => repo.id === selection.scope))
        throw new Error("演进 scope 不属于原生仓库");
    const knowledge = parseKnowledgeLedger(snapshot.json("knowledge/domain.json", 8000000) ?? { version: 1, revisions: [] }, projectId);
    const experience = parseExperienceLedger(snapshot.json("knowledge/experiences.json", 8000000) ?? { version: 1, revisions: [] }, projectId);
    const events = parseEventLedger(snapshot.json("knowledge/engineering-events.json", 32000000) ?? { version: 1, events: [] }, projectId);
    const included = (kind: "knowledge" | "experience", entry: MaintenanceAnalysisEntry) => !selection.scope || maintenanceScope(kind, entry).every(repo => repo === selection.scope) && entry.evidence.every(ref => ref.startsWith(`F:${selection.scope}/`) || ref.startsWith(`C:${selection.scope}:`)) &&
        (!("sourceEvents" in entry) || entry.sourceEvents.every(id => { const event = events.find(row => row.id === id); return !!event && event.repositories.every(repo => repo === selection.scope) && event.evidence.every(ref => ref.startsWith(`F:${selection.scope}/`) || ref.startsWith(`C:${selection.scope}:`)); }));
    const scopedK = knowledge.revisions.filter(entry => included("knowledge", entry)), scopedX = experience.revisions.filter(entry => included("experience", entry));
    const inWindow = (entry: MaintenanceAnalysisEntry) => !selection.since || Number.isFinite(Date.parse(entry.createdAt)) && Date.parse(entry.createdAt) >= Date.parse(selection.since);
    const selectedK = scopedK.filter(inWindow), selectedX = scopedX.filter(inWindow);
    if (selectedK.length + selectedX.length > settings.maxRevisions)
        throw new Error("演进历史修订超过预算");
    const eventIds = new Set(selectedX.flatMap(row => row.sourceEvents)), selectedEvents = events.filter(event => eventIds.has(event.id));
    for (const relative of new Set(selectedEvents.filter(event => event.artifact).map(event => event.artifact!.path)))
        snapshot.read(relative, 16000000);
    const protocolHash = evolutionProtocolHash(accountRead), configurationHash = evolutionConfigHash(cfg);
    snapshot.bind("evolution-protocol", protocolHash, () => evolutionProtocolHash(accountRead));
    snapshot.bind("evolution-configuration", configurationHash, () => evolutionConfigHash(cfg));
    const body: Omit<EvolutionInput, "basisHash"> = { version: 1, projectId, protocolHash, configurationHash, options: selection, files: [...snapshot.files.values()].sort((a, b) => a.relative < b.relative ? -1 : 1) };
    const input: EvolutionInput = { ...body, basisHash: evolutionBasis(body) };
    return { snapshot, index, input, settings, knowledge, experience, selectedK, selectedX, events: selectedEvents, allEvents: events,
        scopeOmitted: knowledge.revisions.length + experience.revisions.length - scopedK.length - scopedX.length, windowOmitted: scopedK.length + scopedX.length - selectedK.length - selectedX.length };
}
export type EvolutionReadInput = Awaited<ReturnType<typeof readEvolutionInput>>;
