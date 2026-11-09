/** 5a 原生 Git / 索引绑定。所有 Git 操作只读；不 fetch、不补齐浅历史、不解释提交消息为测试结果。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Git } from "../git";
import { realLocation } from "./paths";
import { parseEvolutionConfig } from "./evolution-config";
import { readEvolutionInput, evolutionProtocolHash } from "./evolution-input";
import { readCacheFile } from "./cache-storage";
import { triggerDigest, commitSha } from "./commit-trigger-store";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { TriggerAccepted } from "./commit-trigger-types";

export function triggerSettings(cfg: ProjectConfig) {
    const settings = parseEvolutionConfig(cfg.memoryEvolution);
    if (!settings?.enabled || !settings.onIndexedCommit || !settings.commitTrigger) throw new Error("commit-trigger-disabled");
    return { settings, budget: settings.commitTrigger };
}
/** generatedAt / reusedFiles / 历史加载计数不是语义输入，不能让重复 index 产生第二次触发。 */
export function triggerIndexHash(index: ProjectIndex, repository: string) {
    const history = index.history[repository];
    return triggerDigest({ projectId: index.projectId, sourcePolicy: index.sourcePolicy, historyPolicy: index.historyPolicy,
        repo: index.repositories.find(repo => repo.id === repository), inventory: index.inventory?.[repository],
        files: index.files.filter(file => file.repo === repository),
        history: history && { head: history.head, complete: history.complete, shallow: history.shallow, entries: history.entries } });
}
export function triggerPolicyHash(cfg: ProjectConfig, accountRead?: (bytes: number) => void) {
    const modules = ["trigger-generation-types", "trigger-generation-validation", "trigger-generation", "commit-trigger-types", "commit-trigger-input", "commit-trigger-analysis", "commit-trigger-validation", "commit-trigger-store", "commit-trigger", "evolution-config"];
    if (accountRead) for (const name of modules) accountRead(fs.statSync(path.join(__dirname, name + path.extname(__filename))).size);
    accountRead?.(fs.statSync(path.join(__dirname, "../git" + path.extname(__filename))).size);
    return triggerDigest(["memory5a-local-v1", evolutionProtocolHash(accountRead), modules.map(name => readCacheFile(__dirname, name + path.extname(__filename), 1000000).hash),
        readCacheFile(path.dirname(__dirname), "git" + path.extname(__filename), 1000000).hash,
        triggerSettings(cfg), cfg.exclude, cfg.maxFiles, cfg.maxFileBytes, cfg.maxIndexBytes, cfg.maxHistory, cfg.maxDiffChars]);
}

/** 目标分支必须正是本工作树 HEAD；拒绝 detach、busy、dirty、shallow 和历史替换。 */
export async function triggerGitBaseline(cfg: ProjectConfig, index: ProjectIndex, target: { repository: string; targetRef: string }, predecessor?: string) {
    const repo = index.repositories.find(item => item.id === target.repository);
    if (!repo?.git || !repo.head) throw new Error("trigger-repository-unavailable");
    const git = new Git(cfg.gitExe, 30000);
    const read = async (args: string[], maximum = 16000) => (await git.triggerRead(repo.root, args, maximum)).stdout.trim();
    await read(["check-ref-format", target.targetRef]);
    if (realLocation(await read(["rev-parse", "--show-toplevel"])) !== realLocation(repo.root)) throw new Error("trigger-root-mismatch");
    const common = realLocation(path.resolve(repo.root, await read(["rev-parse", "--git-common-dir"])));
    const directory = realLocation(await read(["rev-parse", "--absolute-git-dir"]));
    if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply", "sequencer", "index.lock"].some(name => fs.existsSync(path.join(directory, name)))) throw new Error("trigger-git-busy");
    if (fs.existsSync(path.join(common, "info", "grafts")) || await read(["for-each-ref", "--format=%(refname)", "refs/replace/"])) throw new Error("trigger-replaced-history");
    if (await read(["rev-parse", "--is-shallow-repository"]) !== "false") throw new Error("trigger-shallow-history");
    if (await read(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"], 1000000)) throw new Error("trigger-dirty-worktree");
    const branch = await git.triggerRead(repo.root, ["symbolic-ref", "--quiet", "HEAD"], 16000, [0, 1]);
    if (branch.code !== 0 || branch.stdout.trim() !== target.targetRef) throw new Error("trigger-target-not-checked-out");
    const sha = await read(["rev-parse", "--verify", "--end-of-options", `${target.targetRef}^{commit}`]);
    if (!commitSha(sha) || sha !== repo.head || await read(["rev-parse", "--verify", "HEAD^{commit}"]) !== sha) throw new Error("trigger-head-or-ref-changed");
    if (predecessor) {
        if (!commitSha(predecessor)) throw new Error("trigger-predecessor-invalid");
        if ((await git.triggerRead(repo.root, ["merge-base", "--is-ancestor", predecessor, sha], 16000, [0, 1])).code !== 0) throw new Error("trigger-rewritten-history");
    }
    const stat = fs.statSync(common, { bigint: true });
    return { repo, git, commitSHA: sha, repositoryHash: triggerDigest([realLocation(repo.root), common, directory, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]) };
}
export async function readTriggerInput(cfg: ProjectConfig, target: { repository: string; targetRef: string }, predecessor?: string, accountRead?: (bytes: number) => void) {
    const read = await readEvolutionInput(cfg, { scope: target.repository }, accountRead);
    const native = await triggerGitBaseline(cfg, read.index, target, predecessor);
    return { read, native, baseline: { projectId: read.input.projectId, repository: target.repository, targetRef: target.targetRef,
        repositoryHash: native.repositoryHash, commitSHA: native.commitSHA, indexHash: triggerIndexHash(read.index, target.repository), policyHash: triggerPolicyHash(cfg, accountRead) } };
}
/** 允许同源码重复索引的时间戳变化；K/X、事件、身份和其他输入必须原字节一致。 */
export function assertTriggerInput(accepted: TriggerAccepted, input: Awaited<ReturnType<typeof readTriggerInput>>) {
    const { read, baseline } = input;
    const relevant = (files: TriggerAccepted["input"]["files"]) => files.filter(file => file.relative !== "index.json");
    if (Object.entries(baseline).some(([key, value]) => accepted[key as keyof TriggerAccepted] !== value) || accepted.input.protocolHash !== read.input.protocolHash || accepted.input.configurationHash !== read.input.configurationHash || triggerDigest(relevant(accepted.input.files)) !== triggerDigest(relevant(read.input.files))) throw new Error("trigger-input-stale");
}
