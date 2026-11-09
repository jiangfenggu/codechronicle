/** 合成候选测试夹具：真实临时Git→完整备份→v3副本→明确世代，绝不操作业务仓库。 */
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Git } from "../git";
import { loadProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { saveKnowledgeLedger } from "./domain-store";
import { saveExperiences } from "./experience-store";
import { planProjectBackup, runProjectBackup } from "./project-backup";
import { planMemoryUpgrade, runMemoryUpgrade } from "./memory-upgrade";
import { runCommitTriggers } from "./commit-trigger";
import { loadTrigger, triggerList, TRIGGER_ROOT } from "./commit-trigger-store";
import { previewTriggerGeneration, acceptTriggerGeneration } from "./trigger-generation";
import { projectIdentity } from "./identity";
import { loadEvents } from "./events";
import { hash } from "./paths";
import type { ProjectConfig, ProjectIndex } from "./types";
import type { CandidateRequest } from "./candidate-types";
const gitExe = process.platform === "win32" ? "C:/Program Files/Git/cmd/git.exe" : "git", git = new Git(gitExe, 30000);
export const candidateTestSnapshot = (root: string) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => { const f = path.join(e.parentPath, e.name); return [path.relative(root, f), hash(fs.readFileSync(f))]; }).sort();
export interface CandidateTestFixture { base: string; cfg: ProjectConfig; config: string; index: ProjectIndex; request: (kind?: "knowledge" | "experience", title?: string) => CandidateRequest }
export async function candidateTestFixture(action: (f: CandidateTestFixture) => Promise<void>, configure?: (cfg: ProjectConfig) => void) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "candidate-import-test-"));
    try {
        const root = path.join(base, "source"), output = path.join(base, "native"), config = path.join(base, "original.json"); fs.mkdirSync(root);
        await git.raw(root, ["init", "-b", "main"]); await git.raw(root, ["config", "user.name", "Synthetic"]); await git.raw(root, ["config", "user.email", "synthetic@example.invalid"]); await git.raw(root, ["config", "core.autocrlf", "false"]);
        const change = async (n: number) => { fs.writeFileSync(path.join(root, "app.ts"), `export const minimum=${n};\n// <script>synthetic text</script> ${"中😀".repeat(250)}\n`); await git.raw(root, ["add", "."]); await git.raw(root, ["commit", "-m", "synthetic-only"]); };
        await change(1);
        fs.writeFileSync(config, JSON.stringify({ root, output, gitExe, memoryEvolution: { enabled: true, onIndexedCommit: true, commitTrigger: { targets: [{ repository: "root", targetRef: "refs/heads/main" }], maxCommits: 20, maxDiffChars: 12000, maxDraftBytes: 1000000, maxComparisonBytes: 8000000 } } }));
        const original = loadProjectConfig(config); await buildProjectIndex(original); saveKnowledgeLedger(original, { version: 2, revisions: [], appliedOperations: [] }); saveExperiences(original, { version: 2, revisions: [], appliedOperations: [] }); await runCommitTriggers(original);
        const backupPlan = planProjectBackup({ config, kind: "full-output", output: path.join(base, "backup-plan") });
        const backup = await runProjectBackup({ plan: backupPlan.directory, expectedHash: backupPlan.planHash, output: path.join(base, "backup") });
        const upgrade = await planMemoryUpgrade({ config, kind: "both", backup: backup.directory, output: path.join(base, "upgrade-plan") });
        const upgraded = await runMemoryUpgrade({ plan: upgrade.directory, expectedHash: upgrade.planHash, output: path.join(base, "v3") });
        const cfg = { ...original, output: upgraded.directory }; configure?.(cfg);
        const v3config = path.join(base, "v3.json"); fs.writeFileSync(v3config, JSON.stringify(cfg));
        const preview = await previewTriggerGeneration(cfg, "root", "refs/heads/main"); await acceptTriggerGeneration(cfg, { repository: "root", targetRef: "refs/heads/main", expectedHash: preview.expectedHash, operationId: "1".repeat(32), reason: "合成v3副本明确新基线" });
        await change(2); const index = await buildProjectIndex(cfg); const outcomes = await runCommitTriggers(cfg); assert.equal(outcomes[0]!.status, "complete", JSON.stringify(outcomes));
        const id = triggerList(cfg.output, `${TRIGGER_ROOT}/triggers`)[0]!, trigger = loadTrigger(cfg.output, id);
        const request = (kind: "knowledge" | "experience" = "knowledge", title = "合成边界规则"): CandidateRequest => {
            const evidence = ["F:root/app.ts"], event = loadEvents(cfg).find(e => e.commit?.sha === trigger.accepted.commitSHA)!;
            const refs = kind === "experience" ? [...evidence, event.source] : evidence;
            return { version: 1, projectId: projectIdentity(cfg), kind, repository: "root", sourceTriggerId: id, sourceAcceptedHash: trigger.acceptedHash, sourceResultHash: trigger.resultHash!, evidenceReferences: refs, eventReferences: kind === "experience" ? [event.id] : [],
                drafts: kind === "knowledge" ? [{ kind: "rule", title, statement: "最小值为2；仅合成材料。", evidence, uncertainties: ["未验证业务效果"] }] : [{ title, problem: "边界变化", conditions: ["仅合成项目"], solution: "核对最小值", contraindications: ["不是部署证明"], repositories: ["root"], sourceEvents: [event.id], evidence: refs }], budget: { maxEntries: 20, maxEvidenceBytes: 1000000, maxDraftBytes: 1000000, maxInputBytes: 128000000 } };
        };
        await action({ base, cfg, config: v3config, index, request });
    } finally { assert.equal(path.dirname(base), os.tmpdir()); assert.ok(path.basename(base).startsWith("candidate-import-test-")); fs.rmSync(base, { recursive: true, force: true }); }
}
