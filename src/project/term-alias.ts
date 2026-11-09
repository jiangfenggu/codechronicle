/**
 * 受限本地别名评分会话：只给已合格完整候选增加分数，不改 query/正文，不生成新候选或网络请求。
 * Java 对照：Predicate 资格先完成，Comparator 评分后执行；可序列化 trace 永远不是权限对象。
 */
import { parseEventLedger } from "./events";
import { parseKnowledgeLedger, latestKnowledge } from "./domain-store";
import { parseExperienceLedger, latestExperiences } from "./experience-store";
import { maintenanceScope } from "./memory-maintenance";
import * as fs from "node:fs";
import { hash, safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { readTermBundle, termBundleDirectory } from "./term-store";
import { assertTermRevisionBundle, normalizeTerm, parseTermLedger } from "./term-validation";
import { termPolicyHash, termSourceConfig } from "./term-input";
import { evolutionConfigHash, evolutionProtocolHash } from "./evolution-input";
import { EvolutionGovernanceBudget } from "./evolution-governance-store";
import { evolutionGovernanceHash as digest } from "./evolution-governance-validation";
import type { TermRevision } from "./term-types";
import type { MemoryCandidate, ProjectConfig, ProjectIndex } from "./types";
export interface AliasUse {
    termReference: string;
    recordHash: string;
    analysisId: string;
    analysisHash: string;
    queryForms: string[];
    targetForms: string[];
}
export interface AliasTrace {
    version: 1;
    strategy: "lexical-alias-v1";
    queryHash: string;
    ledgerHash: string | null;
    candidateHash: string;
    policyHash: string;
    uses: AliasUse[];
    ignored: {
        termReference: string;
        reason: string;
    }[];
    budgetOmitted: string[];
    scores: {
        reference: string;
        base: number;
        bonus: number;
        terms: string[];
    }[];
    selected: string[];
}
const registered = new WeakSet<TermAliasSession>();
const termRef = (r: TermRevision) => `T:${r.termId}:${r.revision}`;
const tokenChar = (c: string) => !!c && /[\p{L}\p{N}_]/u.test(c);
/** NFKC 只用于本地匹配视图，Latin边界避免pay命中repayment；原query及向量输入不替换。 */
export function aliasMatches(text: string, form: string): boolean {
    const value = normalizeTerm(text), needle = normalizeTerm(form);
    if (!needle)
        return false;
    let at = -1;
    while ((at = value.indexOf(needle, at + 1)) >= 0) {
        const left = value.slice(0, at), right = value.slice(at + needle.length), first = [...needle][0]!, last = [...needle].at(-1)!;
        if ((!/[\p{Script=Latin}\p{N}_]/u.test(first) || !tokenChar([...left].at(-1) ?? "")) && (!/[\p{Script=Latin}\p{N}_]/u.test(last) || !tokenChar([...right][0] ?? "")))
            return true;
    }
    return false;
}
/** 不接受普通JSON伪造；调用方只有原生资格管线。原文与元数据快照都保持只读。 */
export class TermAliasSession {
    readonly #cfg: ProjectConfig;
    readonly #index: ProjectIndex;
    readonly #configuration: string;
    readonly #files = new Map<string, {
        root: string;
        relative: string;
        max: number;
        sha: string | null;
    }>();
    readonly #allowed: ReadonlySet<string>;
    readonly #trace: AliasTrace;
    readonly #textHashes = new Map<string, string>();
    readonly #candidateRepositories = new Map<string, string[]>();
    readonly #termRepositories = new Map<string, string[]>();
    constructor(index: ProjectIndex, cfg: ProjectConfig, query: string, repositories: ReadonlySet<string>, allowed: ReadonlySet<string>) {
        if (cfg.memoryEvolution?.enabled !== true || cfg.memoryEvolution.aliasRanking !== true)
            throw new Error("别名会话需要显式本地开关");
        this.#cfg = cfg;
        this.#index = index;
        this.#configuration = digest(cfg);
        this.#allowed = new Set(allowed);
        if (query.length > 32000 || allowed.size > 10000)
            throw new Error("别名输入或候选超过预算");
        const budget = new EvolutionGovernanceBudget(), read = (root: string, relative: string, max: number) => this.readBound(root, relative, max, budget);
        const ledgerBytes = read(cfg.output, "knowledge/terms.json", 8000000), ledger = ledgerBytes ? parseTermLedger(JSON.parse(ledgerBytes.bytes.toString("utf8")), index.projectId!) : { version: 1, projectId: index.projectId!, revisions: [], appliedOperations: [] }, policyHash = termPolicyHash(budget.charge);
        this.#trace = { version: 1, strategy: "lexical-alias-v1", queryHash: hash(query), ledgerHash: ledgerBytes?.hash ?? null, candidateHash: "", policyHash, uses: [], ignored: [], budgetOmitted: [], scores: [], selected: [] };
        const latest = [...new Map(ledger.revisions.map(r => [r.termId, r])).values()].sort((a, b) => a.termId.localeCompare(b.termId)), bundles = new Map<string, NonNullable<ReturnType<typeof readTermBundle>>>();
        const configHash = evolutionConfigHash(termSourceConfig(cfg)), protocol = evolutionProtocolHash(budget.charge);
        const kBytes = read(cfg.output, "knowledge/domain.json", 8000000), xBytes = read(cfg.output, "knowledge/experiences.json", 8000000);
        for (const r of latestKnowledge(parseKnowledgeLedger(kBytes ? JSON.parse(kBytes.bytes.toString("utf8")) : { version: 1, revisions: [] }, index.projectId!)))
            this.#candidateRepositories.set(`K:${r.id}:${r.revision}`, maintenanceScope("knowledge", r));
        for (const r of latestExperiences(parseExperienceLedger(xBytes ? JSON.parse(xBytes.bytes.toString("utf8")) : { version: 1, revisions: [] }, index.projectId!)))
            this.#candidateRepositories.set(`X:${r.id}:${r.revision}`, maintenanceScope("experience", r));
        for (const row of latest) {
            // 不在任务scope内的条目不向轨迹回显ID/原词，也不读取其候选正文。
            if (row.repositories.some(repo => !repositories.has(repo)))
                continue;
            const skip = (reason: string) => this.#trace.ignored.push({ termReference: termRef(row), reason });
            if (row.decision !== "accepted" || row.lifecycle !== "active") {
                skip("not-accepted-active");
                continue;
            }
            let stored = bundles.get(row.analysisId);
            if (!stored) {
                stored = readTermBundle(cfg.output, row.analysisId, budget) ?? undefined;
                if (!stored?.bundle)
                    throw new Error("别名来源候选包缺失或不完整");
                bundles.set(row.analysisId, stored);
                const dir = termBundleDirectory(row.analysisId);
                for (const name of ["start.json", "bundle.json", "manifest.json"])
                    read(cfg.output, `${dir}/${name}`, 32000000);
                this.#files.set(`${cfg.output}|${dir}/failure.json`, { root: cfg.output, relative: `${dir}/failure.json`, max: 16000, sha: null });
            }
            const b = stored.bundle!;
            if (b.projectId !== index.projectId)
                throw new Error("别名候选项目不符");
            assertTermRevisionBundle(row, b);
            if (b.policyHash !== policyHash || b.input.configurationHash !== configHash || b.input.protocolHash !== protocol) {
                skip("analysis-policy-stale");
                continue;
            }
            // 输入列表只能验证当前原生核心资料和原事件产物；不跟随候选JSON额外提供的磁盘路径。
            const fixed = new Set(["index.json", "knowledge/project-identity.json", "knowledge/domain.json", "knowledge/experiences.json", "knowledge/engineering-events.json", "storage-compatibility.json", ".restore-in-progress.json"]);
            const events = read(cfg.output, "knowledge/engineering-events.json", 32000000);
            if (events) {
                for (const e of parseEventLedger(JSON.parse(events.bytes.toString("utf8")), index.projectId!))
                    if (e.artifact)
                        fixed.add(e.artifact.path);
            }
            let fresh = true;
            for (const f of b.input.files) {
                if (!fixed.has(f.relative)) {
                    fresh = false;
                    continue;
                }
                const current = read(cfg.output, f.relative, Math.max(f.bytes, 32000000));
                if ((current?.hash ?? null) !== f.sha256 || (current?.bytes.length ?? 0) !== f.bytes)
                    fresh = false;
            }
            if (!fresh) {
                skip("source-input-stale");
                continue;
            }
            if (row.sourceOccurrences.some(o => !allowed.has(o.reference))) {
                skip("source-not-eligible-this-task");
                continue;
            }
            // index仍当前不代表磁盘正文未变；比较实际源字节与mode，稍后再通过任务原生基线核对。
            for (const f of index.files.filter(f => row.repositories.includes(f.repo))) {
                const repo = index.repositories.find(r => r.id === f.repo)!;
                const actual = read(repo.root, f.path, cfg.maxFileBytes);
                if (!actual || actual.hash !== f.hash || (fs.statSync(safeJoin(repo.root, f.path)).mode & 0o777) !== f.mode)
                    fresh = false;
            }
            if (!fresh) {
                skip("source-file-stale");
                continue;
            }
            const forms = [...new Set(row.originalForms.map(normalizeTerm))], queryForms = forms.filter(form => aliasMatches(query, form)), targets = forms.filter(form => !queryForms.includes(form));
            if (!queryForms.length || !targets.length) {
                skip("no-cross-form-query-match");
                continue;
            }
            if (this.#trace.uses.length >= 8) {
                this.#trace.budgetOmitted.push(termRef(row));
                continue;
            }
            this.#trace.uses.push({ termReference: termRef(row), recordHash: row.recordHash, analysisId: row.analysisId, analysisHash: row.analysisHash, queryForms, targetForms: targets });
            this.#termRepositories.set(termRef(row), row.repositories);
        }
        registered.add(this);
        Object.freeze(this);
    }
    private readBound(root: string, relative: string, max: number, budget: EvolutionGovernanceBudget) { const key = `${root}|${relative}`; let result: ReturnType<typeof readCacheFile> | null = null; try {
        const stat = fs.lstatSync(safeJoin(root, relative));
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > max)
            throw new Error("别名输入文件类型或预算无效");
        budget.charge(stat.size);
        result = readCacheFile(root, relative, stat.size);
    }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
            throw error;
    } const old = this.#files.get(key), sha = result?.hash ?? null; if (old && old.sha !== sha)
        throw new Error("别名来源读取期间变化"); this.#files.set(key, { root, relative, max, sha }); return result; }
    /** 完整候选文本必须保持，分数改动不反向赋予资格；每term固定+0.25，最多8项且同目标词不重复累计。 */
    scores(candidates: readonly MemoryCandidate[]): ReadonlyMap<string, number> {
        const result = new Map<string, number>(), started = performance.now();
        let chars = 0;
        for (const c of candidates) {
            if (performance.now() - started > 30000 || !this.#allowed.has(c.reference) || result.has(c.reference) || !Number.isFinite(c.lexicalScore) || c.lexicalScore < 0 || (chars += c.text.length) > 8000000)
                throw new Error("别名候选不在固定资格集合或超过预算");
            const old = this.#textHashes.get(c.reference);
            if (old && old !== hash(c.text))
                throw new Error("别名候选正文变化");
            this.#textHashes.set(c.reference, hash(c.text));
            const credited = new Set<string>(), used: string[] = [];
            let bonus = 0;
            for (const term of this.#trace.uses) {
                const repos = this.#candidateRepositories.get(c.reference);
                if (!repos?.length || repos.some(repo => !this.#termRepositories.get(term.termReference)!.includes(repo)))
                    continue;
                const match = term.targetForms.find(form => !credited.has(form) && aliasMatches(c.text, form));
                if (match) {
                    credited.add(match);
                    bonus += 0.25;
                    used.push(term.termReference);
                }
            }
            result.set(c.reference, c.lexicalScore + bonus);
            const row = { reference: c.reference, base: c.lexicalScore, bonus, terms: used }, at = this.#trace.scores.findIndex(r => r.reference === c.reference);
            if (at < 0)
                this.#trace.scores.push(row);
            else if (digest(this.#trace.scores[at]) !== digest(row))
                throw new Error("别名候选原分数变化");
        }
        this.#trace.candidateHash = digest([...this.#textHashes].sort());
        return result;
    }
    /** 原会话持续到任务发布。来源原字节、mode或术语撤销有变化即拒绝，不在await后悄悄重排。 */
    assert() { const budget = new EvolutionGovernanceBudget(); if (!registered.has(this) || digest(this.#cfg) !== this.#configuration || termPolicyHash(budget.charge) !== this.#trace.policyHash)
        throw new Error("别名配置/策略变化"); for (const file of [...this.#files.values()])
        this.readBound(file.root, file.relative, file.max, budget); for (const f of this.#index.files) {
        const key = `${this.#index.repositories.find(r => r.id === f.repo)!.root}|${f.path}`;
        if (this.#files.has(key) && (fs.statSync(safeJoin(this.#index.repositories.find(r => r.id === f.repo)!.root, f.path)).mode & 0o777) !== f.mode)
            throw new Error("别名来源模式变化");
    } }
    trace(selected: readonly string[] = []): AliasTrace { return structuredClone({ ...this.#trace, scores: [...this.#trace.scores].sort((a, b) => a.reference.localeCompare(b.reference)), selected: [...selected].sort() }); }
}
export function isTermAliasSession(value: unknown): value is TermAliasSession { return typeof value === "object" && value !== null && registered.has(value as TermAliasSession); }
