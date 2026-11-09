/** 5a 保存产物的严格解码。类型断言不等于 JSON 校验；完整引用和覆盖数字分别验收。 */
import { evolutionExact } from "./evolution-validation";
import { relativePath } from "./paths";
import type { TriggerAccepted, TriggerAnalysis, TriggerDraft } from "./commit-trigger-types";
const sha = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const commit = (v: unknown) => typeof v === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
function strings(value: unknown, maximum = 10000): string[] {
    if (!Array.isArray(value) || value.length > maximum || value.some(item => typeof item !== "string") || new Set(value).size !== value.length) throw new Error("trigger-list-invalid");
    return value as string[];
}
export function validateTriggerAnalysis(raw: unknown, accepted: TriggerAccepted): TriggerAnalysis {
    const row = evolutionExact(raw, "commits,changes,diff,sources,events,coverage");
    const commits = strings(row.commits, accepted.budget.maxCommits);
    if (!commits.length || commits.some(c => !commit(c)) || !commits.includes(accepted.commitSHA) || typeof row.diff !== "string" || row.diff.length > accepted.budget.maxDiffChars || !Array.isArray(row.changes) || row.changes.length > 100000) throw new Error("trigger-analysis-invalid");
    const paths = new Set<string>();
    for (const change of row.changes) {
        const c = evolutionExact(change, Object.hasOwn(change, "previousPath") ? "status,path,previousPath" : "status,path");
        if (typeof c.path !== "string" || typeof c.status !== "string" || !/^(?:[ADMTUXB]|[RC][0-9]{1,3})$/.test(c.status) || paths.has(c.path)) throw new Error("trigger-change-invalid");
        relativePath(c.path); paths.add(c.path);
        if (c.previousPath !== undefined) { if (typeof c.previousPath !== "string" || !/^[RC]/.test(c.status)) throw new Error("trigger-rename-invalid"); relativePath(c.previousPath); }
    }
    for (const [key, max] of [["sources", 110000], ["events", 50000]] as const) {
        const list = row[key];
        if (!Array.isArray(list) || list.length > max) throw new Error("trigger-evidence-budget");
        const refs = new Set<string>();
        for (const item of list) {
            const source = evolutionExact(item, "reference,hash");
            if (!sha(source.hash) || typeof source.reference !== "string" || refs.has(source.reference)) throw new Error("trigger-evidence-invalid");
            if (key === "events" ? !/^E:[a-f0-9]{32}$/.test(source.reference) : !(source.reference.startsWith(`F:${accepted.repository}/`) && paths.has(source.reference.slice(accepted.repository.length + 3)) || commits.some(c => source.reference === `C:${accepted.repository}:${c}`))) throw new Error("trigger-evidence-scope-invalid");
            refs.add(source.reference);
        }
    }
    const coverage = evolutionExact(row.coverage, "excluded,binary,submodules,notIndexed,diffTruncated,missingCommits,comparisons,comparisonsOmitted,draftsOmitted");
    for (const key of ["excluded", "comparisons", "comparisonsOmitted", "draftsOmitted"]) if (!Number.isSafeInteger(coverage[key]) || Number(coverage[key]) < 0 || Number(coverage[key]) > 1000000) throw new Error("trigger-coverage-invalid");
    if (typeof coverage.diffTruncated !== "boolean") throw new Error("trigger-coverage-invalid");
    for (const key of ["binary", "submodules", "notIndexed"]) if (strings(coverage[key], 100000).some(p => !paths.has(p))) throw new Error("trigger-coverage-path-invalid");
    if (strings(coverage.missingCommits).some(c => !commits.includes(c))) throw new Error("trigger-coverage-commit-invalid");
    return raw as TriggerAnalysis;
}
export function validateTriggerDrafts(raw: unknown, accepted: TriggerAccepted, analysisRaw: unknown): TriggerDraft[] {
    const analysis = validateTriggerAnalysis(analysisRaw, accepted);
    if (!Array.isArray(raw) || raw.length > 100 || Buffer.byteLength(JSON.stringify(raw)) > accepted.budget.maxDraftBytes) throw new Error("trigger-drafts-budget");
    const refs = new Set<string>(), paths = new Set(analysis.changes.flatMap(c => [c.path, ...(c.previousPath ? [c.previousPath] : [])]).map(p => `F:${accepted.repository}/${p}`));
    for (const item of raw) {
        const d = evolutionExact(item, "reference,recordHash,action,state,evidence,reason");
        if (typeof d.reference !== "string" || !/^[KX]:[a-f0-9]{24}:[1-9][0-9]{0,8}$/.test(d.reference) || refs.has(d.reference) || !sha(d.recordHash) || d.action !== "needs-revalidation" || d.state !== "independent-draft" || typeof d.reason !== "string" || !d.reason || d.reason.length > 1000) throw new Error("trigger-draft-invalid");
        const evidence = strings(d.evidence, 100);
        if (!evidence.length || evidence.some(ref => !paths.has(ref))) throw new Error("trigger-draft-evidence-invalid");
        refs.add(d.reference);
    }
    return raw as TriggerDraft[];
}
