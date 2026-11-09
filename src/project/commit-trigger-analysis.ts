/** 确定性本地差异分析：只产出需重新核验的独立草稿，不更新锚点、不审核 K/X。 */
import { ExecError } from "../exec";
import { taskSignal } from "../cancellation";
import { parseNameStatus } from "./history";
import { excluded } from "./scan";
import { relativePath, hash } from "./paths";
import { latestKnowledge, evidenceFingerprint } from "./domain-store";
import { latestExperiences } from "./experience-store";
import { triggerDigest, commitSha } from "./commit-trigger-store";
import type { readTriggerInput } from "./commit-trigger-input";
import type { ProjectConfig } from "./types";
import type { TriggerAccepted, TriggerAnalysis, TriggerDraft } from "./commit-trigger-types";

/**
 * 读取固定 predecessor..commit 的净差异；它不等同于 base-to-worktree，也不声称逐提交提取。
 * 读取预算耗尽时整体失败；diff 内容超限单独记录覆盖遗漏，绝不把截断片段当完整文本。
 */
export async function analyzeCommitTrigger(cfg: ProjectConfig, accepted: TriggerAccepted, input: Awaited<ReturnType<typeof readTriggerInput>>) {
    const { read, native } = input, { budget } = accepted;
    const started = performance.now();
    let remaining = budget.maxComparisonBytes;
    const git = async (args: string[], max = remaining) => {
        taskSignal()?.throwIfAborted();
        if (performance.now() - started > 30000) throw new Error("trigger-analysis-time-budget");
        if (remaining < 1) throw new Error("trigger-comparison-byte-budget");
        const text = (await native.git.triggerRead(native.repo.root, args, Math.min(max, remaining))).stdout;
        remaining -= Buffer.byteLength(text); return text;
    };
    const range = [accepted.predecessorSHA, accepted.commitSHA];
    const commits = (await git(["rev-list", "--topo-order", `--max-count=${budget.maxCommits + 1}`, `${range[0]}..${range[1]}`])).trim().split(/\r?\n/).filter(Boolean);
    if (!commits.length || commits.length > budget.maxCommits || commits.some(sha => !commitSha(sha))) throw new Error("trigger-commit-range-budget");
    const all = parseNameStatus(await git(["diff", "--no-ext-diff", "--no-textconv", "--name-status", "-z", "--find-renames", ...range, "--"]));
    const changes = all.filter(file => {
        try { for (const name of [file.path, file.previousPath].filter((p): p is string => !!p)) relativePath(name); }
        catch { return false; }
        return ![file.path, file.previousPath].filter((p): p is string => !!p).some(p => excluded(p, cfg.exclude) || excluded(`${accepted.repository}/${p}`, cfg.exclude));
    });
    const analysis: TriggerAnalysis = { commits, changes, diff: "", sources: [], events: [], coverage: {
        excluded: all.length - changes.length, binary: [], submodules: [], notIndexed: [], diffTruncated: false,
        missingCommits: commits.filter(sha => !read.index.history[accepted.repository]?.entries.some(c => c.sha === sha)), comparisons: 0, comparisonsOmitted: 0, draftsOmitted: 0,
    } };
    const refs = new Set<string>();
    for (const change of changes) {
        const paths = [change.previousPath, change.path].filter((p): p is string => !!p);
        for (const name of paths) refs.add(`F:${accepted.repository}/${name}`);
        const raw = await git(["diff", "--no-ext-diff", "--no-textconv", "--raw", "--no-abbrev", "--no-renames", "-z", ...range, "--", ...paths]);
        if (/(?:^|\0):(?:160000 [0-9]{6}|[0-9]{6} 160000) /.test(raw)) analysis.coverage.submodules.push(change.path);
        const num = await git(["diff", "--no-ext-diff", "--no-textconv", "--numstat", "--no-renames", "-z", ...range, "--", ...paths]);
        const binary = /(?:^|\0)-\t-\t/.test(num);
        if (binary) analysis.coverage.binary.push(change.path);
        const file = read.index.files.find(f => f.id === `${accepted.repository}/${change.path}`);
        if (file) analysis.sources.push({ reference: `F:${file.id}`, hash: file.hash });
        else analysis.coverage.notIndexed.push(change.path);
        if (binary || analysis.coverage.submodules.includes(change.path)) continue;
        const left = budget.maxDiffChars - analysis.diff.length;
        if (left <= 0) { analysis.coverage.diffTruncated = true; continue; }
        try {
            const diff = await git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=3", ...range, "--", ...paths], Math.min(4000000, left * 4 + 8192));
            analysis.diff += diff.slice(0, left);
            if (diff.length > left) analysis.coverage.diffTruncated = true;
        } catch (error) {
            if (!(error instanceof ExecError) || error.reason !== "output-limit") throw error;
            // 输出硬限触发仍消耗这批预留；不把失败当免费重试。
            remaining -= Math.min(remaining, Math.min(4000000, left * 4 + 8192));
            analysis.coverage.diffTruncated = true;
        }
    }
    for (const sha of commits) {
        const reference = `C:${accepted.repository}:${sha}`, value = evidenceFingerprint(read.index, reference);
        if (value) analysis.sources.push({ reference, hash: value });
    }
    for (const event of read.allEvents) {
        if (event.kind === "commit" && event.repositories.length === 1 && event.repositories[0] === accepted.repository && event.commit && commits.includes(event.commit.sha)) analysis.events.push({ reference: event.id, hash: triggerDigest(event) });
    }
    const drafts: TriggerDraft[] = [], selected = [
        ...latestKnowledge({ ...read.knowledge, revisions: read.selectedK }).map(row => ({ prefix: "K", row })),
        ...latestExperiences({ ...read.experience, revisions: read.selectedX }).map(row => ({ prefix: "X", row })),
    ];
    if (selected.length > read.settings.maxEntries) throw new Error("trigger-entry-budget");
    let used = 2;
    for (const { prefix, row } of selected) {
        taskSignal()?.throwIfAborted();
        if (analysis.coverage.comparisons >= read.settings.maxPairs) { analysis.coverage.comparisonsOmitted++; continue; }
        analysis.coverage.comparisons++;
        const evidence = row.evidence.filter(ref => refs.has(ref));
        if (!evidence.length) continue;
        const draft: TriggerDraft = { reference: `${prefix}:${row.id}:${row.revision}`, recordHash: hash(JSON.stringify(row)), action: "needs-revalidation", state: "independent-draft", evidence,
            reason: "该修订引用的文件位于已提交净变更中；需人工复核正文、条件、反例与原锚点。此提示不改变原生资格。" };
        const bytes = Buffer.byteLength(JSON.stringify(draft)) + 1;
        if (drafts.length >= read.settings.maxSuggestions || used + bytes > budget.maxDraftBytes) { analysis.coverage.draftsOmitted++; continue; }
        used += bytes; drafts.push(draft);
    }
    return { analysis, drafts };
}
