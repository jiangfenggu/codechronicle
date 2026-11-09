/** 术语工作台只读投影：不提取/审核/改排名；文件原字节和领域结果双层参与分页快照。 */
import { QuerySnapshot, QueryError } from "./query-snapshot";
import { inspectTerms, inspectTermCandidates } from "./terms";
import { termBundleDirectory } from "./term-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
export async function queryTerms(snapshot: QuerySnapshot, route: string, params: Record<string, string>) {
    if(params.latest!==undefined&&params.latest!=="true")throw new QueryError(400,"term-latest-invalid");
    const accountRead = (n: number) => snapshot.accountNativeReads(n);
    snapshot.read("knowledge/terms.json", 8000000);
    if (route === "term-candidates") {
        if (!params.analysisId)
            throw new QueryError(400, "term-analysis-required");
        const read = () => inspectTermCandidates(snapshot.cfg, params.analysisId!, { accountRead }), result = await read(), dir = termBundleDirectory(params.analysisId);
        for (const name of snapshot.list(dir, 4))
            snapshot.read(`${dir}/${name}`, 32000000);
        snapshot.bind("term-candidates", digest(result), async () => digest(await read()));
        return { data: { status: result.status, analysisId: params.analysisId, bundleHash: result.bundle?.bundleHash ?? null, request: result.bundle?.request ?? null, analysisCoverage: result.bundle?.coverage ?? null, sources: result.bundle?.sources ?? [] }, items: result.bundle?.candidates ?? [] };
    }
    const read = () => inspectTerms(snapshot.cfg, params.termId, { accountRead }), result = await read();
    for (const id of new Set(result.items.map(row => row.record.analysisId))) {
        const dir = termBundleDirectory(id);
        for (const name of snapshot.list(dir, 4))
            snapshot.read(`${dir}/${name}`, 32000000);
    }
    snapshot.bind("term-ledger-result", digest(result), async () => digest(await read()));
    return { data: { status: result.status, projectId: result.projectId, ranking: snapshot.cfg.memoryEvolution?.aliasRanking?"enabled-for-qualified-candidates":"disabled" }, items: params.latest?result.items.filter(row=>row.latest):result.items };
}
