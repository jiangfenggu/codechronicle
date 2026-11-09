/** 原生术语来源：完整修订白名单、单仓库、最新已接受/未归档/来源当前。没有任务时不声明场景资格。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { readCacheFile } from "./cache-storage";
import { readEvolutionInput, evolutionProtocolHash } from "./evolution-input";
import { latestKnowledge, knowledgeIsCurrent } from "./domain-store";
import { latestExperiences, experienceIsCurrent } from "./experience-store";
import { maintenanceScope } from "./memory-maintenance";
import { hash } from "./paths";
import { parseTermRequest } from "./term-validation";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import type { TermRequest, TermSource } from "./term-types";
import type { ProjectConfig } from "./types";
export function termPolicyHash(account?: (n: number) => void): string {
    const modules = ["term-alias", "term-alias-trace","term-types", "term-validation", "term-input", "term-store", "terms"], ext = path.extname(__filename);
    return digest(["terms-v1-nfkc-unicode-lower-utf16-no-alias-ranking", process.version, evolutionProtocolHash(account), modules.map(name => { const size = fs.statSync(path.join(__dirname, name + ext)).size; if (size > 2000000)
            throw new Error("术语协议文件过大"); account?.(size); return [name, readCacheFile(__dirname, name + ext, size).hash]; })]);
}
/** 排名开关不改变术语提取策略；使用独立规范化配置，原 cfg 的其余字段仍参与原生绑定。 */
export function termSourceConfig(cfg:ProjectConfig):ProjectConfig{return cfg.memoryEvolution?{...cfg,memoryEvolution:{...cfg.memoryEvolution,aliasRanking:false}}:cfg;}
/** 提取完整字段快照，数组每项保留独立原始区间，规范化不改变出处坐标。 */
export async function readTermSources(cfg: ProjectConfig, raw: TermRequest, account?: (n: number) => void) {
    const request = parseTermRequest(raw), read = await readEvolutionInput(termSourceConfig(cfg), { scope: request.scope }, account);
    const entries = [...latestKnowledge(read.knowledge).map(record => ({ kind: "knowledge" as const, record, reference: `K:${record.id}:${record.revision}` })), ...latestExperiences(read.experience).map(record => ({ kind: "experience" as const, record, reference: `X:${record.id}:${record.revision}` }))];
    const sources: TermSource[] = request.references.map(reference => {
        const e = entries.find(e => e.reference === reference);
        if (!e || e.record.decision !== "accepted" || e.record.lifecycle === "archived" || maintenanceScope(e.kind, e.record).some(repo => repo !== request.scope))
            throw new Error("术语来源必须在白名单范围内且为最新已接受未归档修订");
        const current = e.kind === "knowledge" ? knowledgeIsCurrent(e.record as typeof read.selectedK[number], read.index) : experienceIsCurrent(e.record as typeof read.selectedX[number], read.index, cfg, read.allEvents, read.input.projectId, relative => read.snapshot.files.get(relative)?.sha256 ?? null);
        if (!current)
            throw new Error("术语来源已失效，不能刷新锚点冒充原文");
        const record = e.record as unknown as Record<string, unknown>, fields: {
            field: string;
            text: string;
        }[] = [];
        for (const field of ["title", "statement", "problem", "solution", "rationale"]) {
            if (typeof record[field] === "string")
                fields.push({ field, text: record[field] as string });
        }
        for (const field of ["conditions", "contraindications"]) {
            const values = record[field];
            if (Array.isArray(values))
                values.forEach((text, i) => { if (typeof text !== "string")
                    throw new Error("术语字段原文无效"); fields.push({ field: `${field}/${i}`, text }); });
        }
        return { reference, recordHash: hash(JSON.stringify(e.record)), repositories: [request.scope], fields };
    });
    const policyHash = termPolicyHash(account);
    read.snapshot.bind("term-policy", policyHash, () => termPolicyHash(account));
    return { read, request, sources, policyHash };
}
