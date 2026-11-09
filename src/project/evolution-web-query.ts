/** 工作台演进治理查询：使用原生只读接口，双次结果核对和外层预算；不生成建议/提案或回放操作。 */
import { inspectEvolutionSuggestion, statusEvolutionConversion } from "./evolution-governance";
import { evolutionGovernanceHash } from "./evolution-governance-validation";
import { QuerySnapshot, QueryError } from "./query-snapshot";
import { evolutionDirectory } from "./evolution-store";
import { evolutionReviewPath, evolutionConversionDirectory } from "./evolution-governance-store";
/** 固定原生目录/结果集合参与响应前复核，不能把客户端任意路径交给快照。 */
export async function queryEvolutionGovernance(snapshot: QuerySnapshot, route: string, params: Record<string, string>) {
    const account = (n: number) => snapshot.accountNativeReads(n);
    if (!snapshot.projectId)
        throw new QueryError(409, "project-identity-required");
    if (route === "evolution-suggestion") {
        if (!params.analysisId || !params.id)
            throw new QueryError(400, "evolution-suggestion-selection-required");
        const read = () => inspectEvolutionSuggestion(snapshot.cfg, params.analysisId!, params.id!, { accountRead: account, includePreview: true });
        const result = await read(), dir = evolutionDirectory(params.analysisId);
        for (const name of snapshot.list(dir, 7))
            snapshot.read(`${dir}/${name}`, 32000000);
        snapshot.read(evolutionReviewPath(params.analysisId, params.id), 1000000);
        // 转换列表缺失/新增也影响按钮资格，纳入目录集合和每份有界记录。
        for (const id of snapshot.list("evolution/conversions", 1000, "directory")) {
            const prefix = evolutionConversionDirectory(id);
            for (const name of snapshot.list(prefix, 2))
                snapshot.read(`${prefix}/${name}`, 1100000);
        }
        snapshot.bind("evolution-suggestion-result", evolutionGovernanceHash(result), async () => evolutionGovernanceHash(await read()));
        return { data: { ...result } };
    }
    if (!params.operationId)
        throw new QueryError(400, "evolution-operation-required");
    const read = () => statusEvolutionConversion(snapshot.cfg, params.operationId!, account), result = await read();
    snapshot.bind("evolution-conversion-result", evolutionGovernanceHash(result), async () => evolutionGovernanceHash(await read()));
    return { data: { ...result } };
}
