/** 历史别名使用轨迹核验：原T修订必须真实已接受，后来的撤销不删除过去引用。 */
import { evolutionExact } from "./evolution-validation";
import { normalizeTerm } from "./term-validation";
import type { TermLedger } from "./term-types";
import type { AliasTrace } from "./term-alias";
export function parseAliasTrace(raw: unknown, ledger: TermLedger | null): AliasTrace {
    const o = evolutionExact(raw, "version,strategy,queryHash,ledgerHash,candidateHash,policyHash,uses,ignored,budgetOmitted,scores,selected"), sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v), memory = (v: unknown) => typeof v === "string" && /^[KX]:[a-f0-9]{24}:[1-9][0-9]*$/.test(v);
    if (o.version !== 1 || o.strategy !== "lexical-alias-v1" || ![o.queryHash, o.candidateHash, o.policyHash].every(sha) || o.ledgerHash !== null && !sha(o.ledgerHash) || !Array.isArray(o.uses) || o.uses.length > 8 || !Array.isArray(o.ignored) || o.ignored.length > 2000 || !Array.isArray(o.budgetOmitted) || o.budgetOmitted.length > 2000 || !Array.isArray(o.scores) || o.scores.length > 10000 || !Array.isArray(o.selected) || o.selected.some(v => !memory(v)))
        throw new Error("别名轨迹格式/容量无效");
    const references = new Set<string>();
    for (const value of o.uses) {
        const u = evolutionExact(value, "termReference,recordHash,analysisId,analysisHash,queryForms,targetForms"), r = ledger?.revisions.find(r => `T:${r.termId}:${r.revision}` === u.termReference);
        if (!r || r.decision !== "accepted" || r.lifecycle !== "active" || r.recordHash !== u.recordHash || r.analysisId !== u.analysisId || r.analysisHash !== u.analysisHash || !Array.isArray(u.queryForms) || !u.queryForms.length || !Array.isArray(u.targetForms) || !u.targetForms.length || references.has(String(u.termReference)))
            throw new Error("别名轨迹原T修订无效");
        const forms = new Set(r.originalForms.map(normalizeTerm));
        if ([...u.queryForms, ...u.targetForms].some(f => typeof f !== "string" || !forms.has(f)) || u.targetForms.some(f => (u.queryForms as unknown[]).includes(f)))
            throw new Error("别名轨迹原词绑定无效");
        references.add(String(u.termReference));
    }
    for (const value of o.ignored) {
        const row = evolutionExact(value, "termReference,reason");
        if (typeof row.termReference !== "string" || !/^T:[a-f0-9]{24}:[1-9][0-9]*$/.test(row.termReference) || !["not-accepted-active", "analysis-policy-stale", "source-input-stale", "source-not-eligible-this-task", "source-file-stale", "no-cross-form-query-match"].includes(String(row.reason)))
            throw new Error("别名排除轨迹无效");
    }
    if (o.budgetOmitted.some(ref => typeof ref !== "string" || !/^T:[a-f0-9]{24}:[1-9][0-9]*$/.test(ref)))
        throw new Error("别名预算遗漏引用无效");
    const scores = new Set<string>();
    for (const value of o.scores) {
        const s = evolutionExact(value, "reference,base,bonus,terms");
        if (!memory(s.reference) || scores.has(String(s.reference)) || typeof s.base !== "number" || !Number.isFinite(s.base) || s.base < 0 || !Array.isArray(s.terms) || new Set(s.terms).size !== s.terms.length || s.terms.some(ref => !references.has(String(ref))) || s.bonus !== s.terms.length * 0.25)
            throw new Error("别名分数轨迹无效");
        scores.add(String(s.reference));
    }
    if (o.selected.some(ref => !scores.has(String(ref))))
        throw new Error("别名实际选择超出候选");
    return raw as AliasTrace;
}
