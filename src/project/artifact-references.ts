import { namespaceIsolationProtection, namespaceOperationProtection } from "./namespace-maintenance-protection";
import { sourceObjectRoles, sourceDocumentReferences } from "./source-object-roles";
import { compactionProtection } from "./storage-compaction-protection";
import { CandidateWebStore } from "./candidate-web-store";
import { readCandidateWebNative } from "./candidate-web-native";
import { GENERATION_RUNS, generationDirectory, readGeneration } from "./generation-store";
import { inspectMaterializations } from "./generation-materialize";
/**
 * 存储盘点的引用保护闭包。归属回答“谁产生”，引用回答“谁仍需要”，两者必须分开。
 * 这里只增加保护和阻断，不移走或删除任何文件；未知格式从不解释成“没有引用”。
 */
import { CANDIDATE_BUNDLES, CANDIDATE_IMPORTS, candidateDirectory, candidateOperationDirectory, readCandidateBundle } from "./candidate-store";
import { readCandidateOperation, parseCandidateLedger } from "./candidate-import";
import { candidateDigest } from "./candidate-validation";
import * as path from "node:path";
import { hash, relativePath } from "./paths";
import { parseArtifactManifest, verifySemanticArtifact } from "./artifact-manifest";
import { parseCacheManifest, validManagedVector } from "./cache-manifest-store";
import { validateStorageDocument } from "./storage-formats";
import { inspectStorageQuarantine } from "./storage-quarantine";
import { readStorageBody, type StorageReadBudget } from "./storage-inventory";
import type { StorageFile } from "./storage-types";
import { readMigrationOperation } from "./project-migration-store";
import { parseContractArtifact, loadContractBundle, parseContractManifest } from "./contract-store";
import {parseWebSubmission,parseServiceJob} from "./job-store";
import { readGenerationJobNative } from "./generation-job-native";
import type { GenerationJobBinding } from "./generation-job-binding";
import {WebCommandStore} from "./web-command-store";
import {parseKnowledgeLedger} from "./domain-store";
import {parseExperienceLedger} from "./experience-store";
import {readMaintenanceCommandNative} from "./maintenance-command-native";
import {readCacheWebChain} from "./cache-web-store";
import {parseCachePlanRecord} from "./cache-plan-record";
import {parseCachePrepared} from "./cache-quarantine-store";
import {parseMaintenanceProposal} from "./maintenance-store";
import {parseEvolutionArtifact} from "./evolution-artifact";
import {loadEvolution,evolutionDirectory} from "./evolution-store";
import {parseEvolutionReview,parseEvolutionConversionPrepared,parseEvolutionConversionResult,evolutionGovernanceHash} from "./evolution-governance-validation";
import {evolutionReviewPath} from "./evolution-governance-store";
import {EvolutionGovernanceBudget} from "./evolution-governance-store";
import {EvolutionWebStore} from "./evolution-web-store";
import {readEvolutionWebNative} from "./evolution-web-native";
import {readRelationRecord,readRelationConversion,relationIntentDirectory,relationConversionDirectory} from "./evolution-relation-store";
import {RelationWebStore} from "./relation-web-store";
import {readRelationWebNative} from "./relation-web-native";
import {readTermBundle,termBundleDirectory} from "./term-store";
import {parseAliasTrace} from "./term-alias-trace";
import {TermWebStore} from "./term-web-store";
import {readTermWebNative} from "./term-web-native";
import {readSemanticMemory,semanticMemoryDirectory} from "./semantic-memory-store";
import {parseSemanticReview,readSemanticConversion,semanticReviewPath,semanticSuggestionHash,semanticConversionDirectory} from "./semantic-memory-review";
import { readMemoryUpgrade, memoryUpgradeRoot, MEMORY_UPGRADES } from "./memory-upgrade-store";
import { BackupBudget } from "./project-backup-files";
import {parseTermLedger,assertTermRevisionBundle} from "./term-validation";
import { TRIGGER_ROOT, TriggerReadBudget, readTriggerGenerations, loadTriggerTarget, loadTrigger, parseTriggerBaseline, readTriggerRecord, targetKey, triggerDigest } from "./commit-trigger-store";

/** 权威与保留运行文件作为根；登记清单是归属元数据，不能把所有派生产物永久“自引用保护”。 */
function retained(file: StorageFile): boolean {
  return (["authority", "evidence", "run", "governance"].includes(file.category) || /^maintenance\/namespace-isolations\/[a-f0-9]{32}\//.test(file.path) || /^maintenance\/sqlite-compactions\/[a-f0-9]{32}\//.test(file.path)) && !file.path.startsWith("storage/artifacts/") &&
    !file.path.startsWith("rag/cache-manifests/");
}

/**
 * 复核已知新语义图和既有 K/X 缓存归属，再遍历保留文件及实际指针的引用。
 * @param root 项目输出根。
 * @param projectId 已只读取得的项目身份。
 * @param files 当前有界盘点记录；保护说明在原 DTO 上追加。
 * @param budget 共用读取预算，正文重读也计费。
 * @returns 引用边、完整性和阻断原因；false 不能生成任何维护计划。
 */
export function inspectArtifactReferences(root: string, projectId: string, files: StorageFile[], budget: StorageReadBudget) {
  const byPath = new Map(files.map(file => [file.path, file]));
  const quarantine = inspectStorageQuarantine(root, projectId, files, budget);
  const blockers: string[] = [...quarantine.blockers], references = [...quarantine.references];
  const objectRoles = sourceObjectRoles(root, projectId, files, budget);
  blockers.push(...objectRoles.blockers);
  const owners = new Map<string, string>(), validatedManifests = new Set<string>();
  const migrations = new Set<string>();
  const migrationHandled = new Set<string>();
  for (const file of files) if (file.kind === "file" && file.path.startsWith("storage/migrations/")) {
    const match = /^storage\/migrations\/([a-f0-9]{32})\//.exec(file.path);
    if (!match) { blockers.push(`invalid-migration-path:${file.path}`); continue; }
    migrationHandled.add(file.path); file.protected = true; file.reasons.push("migration-history-retained");
    migrations.add(match[1]!);
  }
  // 二进制旧库/候选不能按普通 JSON 遍历；固定回放器验证完整阶段和实际字节后整体保护。
  for (const id of migrations) {
    try {
      budget.check();
      const relevant = files.filter(file=>file.path.startsWith(`storage/migrations/${id}/`)&&file.kind==="file");
      budget.charge(relevant.reduce((sum,file)=>sum+(file.bytes??0)*2,0));
      if (readMigrationOperation(root,id,true,false).plan.projectId !== projectId) throw new Error("migration-project");
    } catch { blockers.push(`migration-history-unverified:${id}`); }
  }
  const json = (file: StorageFile, limit = 16000000): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readStorageBody(root, file, budget, limit)));
  const block = (reason: string, file: string) => blockers.push(`${reason}:${file}`);
  const referencedPath = (value: string) => /^(?:rag\/vectors\/|graph\/semantic\/|contracts\/|evolution\/|runs\/|reviews\/|audits\/|knowledge\/|storage\/artifacts\/)/.test(value);
  for (const file of files) {
    if (file.kind === "file" && file.category === "unknown") block("unknown-file-format-retained", file.path);
  }

  // 数据库及外部硬链接始终保护。其他派生文件只有当前已识别生产者验证通过，才有 managed 状态。
  for (const file of files) {
    if (file.kind !== "file" || !file.path.startsWith("storage/artifacts/") && !file.path.startsWith("rag/cache-manifests/")) continue;
    file.protected = true;
    try {
      if (file.path.startsWith("storage/artifacts/")) {
        const raw=json(file,1000000);
        if(raw&&typeof raw==="object"&&(raw as Record<string,unknown>).producer==="native-memory-evolution"){
          const manifest=parseEvolutionArtifact(raw);if(manifest.projectId!==projectId||file.path!==`storage/artifacts/${manifest.artifactId}.json`)throw new Error("evolution-artifact-identity");budget.charge(manifest.files.reduce((sum,item)=>sum+item.bytes,0));const bundle=loadEvolution(root,manifest.analysisId);if(!bundle.analysis||bundle.start.projectId!==projectId||bundle.start.basisHash!==manifest.basisHash)throw new Error("evolution-artifact-invalid");
          for(const item of manifest.files){const target=byPath.get(item.path);if(!target||target.links!==1||target.sha256!==item.sha256||target.bytes!==item.bytes||owners.has(item.path))throw new Error("evolution-artifact-content");owners.set(item.path,file.path);target.ownership="managed";target.producer=manifest.producer;target.protected=true;target.reasons=["evolution-history-retained","not-context-knowledge"];}
          validatedManifests.add(file.path);continue;
        }
        if(raw&&typeof raw==="object"&&(raw as Record<string,unknown>).producer==="native-contract-spec"){
          const manifest=parseContractArtifact(raw);
          if(manifest.projectId!==projectId||file.path!==`storage/artifacts/${manifest.artifactId}.json`)throw new Error("contract-ownership-identity");
          budget.charge(manifest.files.reduce((sum,item)=>sum+item.bytes,0)*2);
          const bundle=loadContractBundle(root,manifest.manifestPath,manifest.manifestHash);
          if(bundle.graph.projectId!==projectId||bundle.graph.basisHash!==manifest.basisHash)throw new Error("contract-bundle-identity");
          for(const item of manifest.files){
            const target=byPath.get(item.path);if(!target||target.links!==1||target.sha256!==item.sha256||target.bytes!==item.bytes||owners.has(item.path))throw new Error("contract-ownership-content");
            owners.set(item.path,file.path);target.ownership="managed";target.producer=manifest.producer;target.protected=false;target.reasons=["verified-contract-producer","specification-only"];
          }
          validatedManifests.add(file.path);continue;
        }
        const manifest = parseArtifactManifest(raw);
        if (manifest.projectId !== projectId || file.path !== `storage/artifacts/${manifest.artifactId}.json`) throw new Error("ownership-identity");
        const item = manifest.files[0]!, target = byPath.get(item.path);
        if (!target || target.links !== 1 || owners.has(item.path) || !verifySemanticArtifact(manifest, readStorageBody(root, target, budget, 128000000))) throw new Error("ownership-content");
        owners.set(item.path, file.path); target.ownership = "managed"; target.producer = manifest.producer;
        target.protected = false; target.reasons = ["verified-producer", "rebuild-tools-not-probed"];
      } else {
        const manifest = parseCacheManifest(json(file, 1000000));
        if (manifest.projectId !== projectId || file.path !== `rag/cache-manifests/${manifest.namespace}.json`) throw new Error("ownership-identity");
        const item = manifest.files[0]!, target = byPath.get(quarantine.aliases.get(item.path) ?? item.path);
        if (!target || target.links !== 1 || owners.has(item.path) || !validManagedVector(manifest, readStorageBody(root, target, budget, 1000000))) throw new Error("ownership-content");
        owners.set(item.path, file.path); target.ownership = "managed"; target.producer = manifest.producer;
        target.protected = quarantine.protectedPaths.has(target.path); target.reasons = ["verified-native-memory-cache",
          ...(target.protected ? ["e3-operation-retained"] : [])];
        // 现有 E2 把所有保留 K/X 修订对应向量保护；本层必须保留同样的保守语义。
        if (manifest.dependencies.some(dependency => dependency.kind === "memory-revision")) {
          target.protected = true; target.reasons.push("retained-memory-revision");
        }
      }
      validatedManifests.add(file.path);
    } catch {
      file.ownership = "invalid"; file.reasons.push("invalid-ownership-manifest"); block("invalid-ownership", file.path);
    }
  }

  const queued = new Set<string>(), queue: string[] = [];
  const semanticHandled=new Set<string>();
  const triggerHandled = new Set<string>();
  const generationHandled = new Set<string>();
  const memoryUpgradesHandled = new Set<string>();
  const enqueue = (file: StorageFile) => { if (!queued.has(file.path)) { queued.add(file.path); queue.push(file.path); } };
  files.filter(file => file.kind === "file" && retained(file) && !quarantine.handled.has(file.path) && !migrationHandled.has(file.path)).forEach(enqueue);
  for (const pointer of ["graph/semantic/latest.json", "graph/semantic/last-attempt.json", "contracts/latest.json", "contracts/last-attempt.json"]) {
    const file = byPath.get(pointer); if (file) enqueue(file);
  }
  let visitedValues = 0;
  const edge = (from: string, target: string, reason: string, expected?: string): void => {
    budget.check(); relativePath(target);
    target = quarantine.aliases.get(target) ?? target;
    if (references.length >= budget.config.maxReferences) throw new Error("reference-budget");
    const file = byPath.get(target);
    if (!file || file.kind !== "file" || file.sha256 === null && file.category !== "database" || expected !== undefined && file.sha256 !== expected) throw new Error("reference-missing-or-changed");
    references.push({ from, to: target, reason }); file.protected = true; file.reasons.push(reason);
    // 固定生产者已验证了完整负载与声明依赖，不再把向量/图 DTO 当作通用报告递归解释。
    // 其他文件仍继续遍历；未知字段格式不能通过“已经保护”而跳过校验。
    if (file.ownership !== "managed" && file.category !== "database" &&
      !quarantine.handled.has(file.path) && !validatedManifests.has(file.path)) enqueue(file);
  };
  /** 任务受理到原生事实的保护边；未开始计划可无文件，已存在材料必须完整核对。 */
  const protectGenerationJob = (binding: GenerationJobBinding, from: string) => {
    const native = readGenerationJobNative(root, projectId, binding, new EvolutionGovernanceBudget(n => budget.charge(n)));
    const prefixes = binding.kind === "candidate-plan" ? [candidateDirectory(binding.bundleId)] : [generationDirectory(binding.runId), ...(binding.kind === "generation-materialize" ? [candidateDirectory(binding.operationId)] : [])];
    for (const target of files) if (target.kind === "file" && prefixes.some(prefix => target.path.startsWith(prefix + "/"))) edge(from, target.path, "service-task-native-evidence");
    return native;
  };
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const file = byPath.get(queue[cursor]!)!;
    try {
      if (file.path.startsWith("maintenance/sqlite-compactions/") || file.path.startsWith("maintenance/sqlite-compaction-plans/")) {
        const retained = compactionProtection(root, projectId, file.path, files, budget);
        if (retained === null) throw new Error("unknown-compaction-path");
        for (const row of retained) if (row.path !== file.path) edge(file.path, row.path, "compaction-history-retained", row.expected);
        file.protected = true; continue;
      }
      if (file.path.startsWith("maintenance/namespace-isolations/") || file.path.startsWith("maintenance/namespace-isolation-records/")) {
        const kept = namespaceIsolationProtection(root, projectId, file.path, files, budget);
        if (kept === null) throw new Error("namespace-isolation-unknown-path");
        for (const row of kept) if (row.path !== file.path) edge(file.path, row.path, "namespace-isolation-history-retained", row.expected);
        file.protected = true; continue;
      }
      if (file.category === "database") continue;
      if (file.path.startsWith("maintenance/namespace-plans/") || file.path.startsWith("maintenance/namespace-operations/")) {
        const kept = namespaceOperationProtection(root, projectId, file.path, files, budget);
        if (kept === null) throw new Error("namespace-history-path-invalid");
        for (const row of kept) if (row.path !== file.path) edge(file.path, row.path, "namespace-maintenance-history", row.expected);
        file.protected = true; continue;
      }
      if(file.path.startsWith("service-candidate-commands/")) {
        const match=/^service-candidate-commands\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(file.path);if(!match)throw new Error("candidate-command-path");
        const chain=new CandidateWebStore(root,projectId).read(match[1]!,n=>budget.charge(n));if(!chain?.accepted)throw new Error("candidate-command-incomplete");
        const native=readCandidateWebNative(root,chain.accepted,new EvolutionGovernanceBudget(n=>budget.charge(n)));
        if(chain.result?.status==="completed"&&(!native||!["reviewed","committed"].includes(native.nativeState)||candidateDigest(chain.result.outcome)!==candidateDigest(native)))throw new Error("candidate-command-authority-mismatch");
        for(const name of ["accepted","running","result"]){const target=`service-candidate-commands/${match[1]}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"candidate-web-command-chain");}
        const bundle=candidateDirectory(chain.accepted.input.bundleId);edge(file.path,`${bundle}/bundle.json`,"candidate-command-source");if(byPath.has(`${bundle}/review.json`))edge(file.path,`${bundle}/review.json`,"candidate-command-review");
        if(chain.accepted.action==="candidate-import")for(const name of ["command","source-ledger","prepared","result"]){const target=`${candidateOperationDirectory(chain.accepted.input.operationId)}/${name}.json`;if(byPath.has(target))edge(file.path,target,"candidate-command-native-operation");}
        file.protected=true;continue;
      }

      if (file.path.startsWith(GENERATION_RUNS + "/")) {
        const id = file.path.split("/")[2]!, dir = generationDirectory(id);
        if (!generationHandled.has(id)) {
          const childBudget = new EvolutionGovernanceBudget(n => budget.charge(n)), run = readGeneration(root, id, childBudget);
          if (run.input.projectId !== projectId) throw new Error("generation-storage-project");
          const trigger = loadTrigger(root, run.input.request.selection.sourceTriggerId, new TriggerReadBudget(n => budget.charge(n)));
          if (trigger.acceptedHash !== run.input.request.selection.sourceAcceptedHash || trigger.resultHash !== run.input.request.selection.sourceResultHash || trigger.integrityHash !== run.input.triggerIntegrityHash) throw new Error("generation-trigger-binding");
          edge(file.path, `${TRIGGER_ROOT}/triggers/${trigger.accepted.triggerId}/accepted.json`, "generation-trigger-source", trigger.acceptedHash);
          for (const artifact of run.input.evidence.artifacts) edge(file.path, artifact.path, "generation-artifact-source", artifact.hash);
          const materialized = inspectMaterializations(root, id, childBudget);
          for (const item of materialized) if (item.status === "materialized") edge(file.path, `${candidateDirectory(item.operationId)}/bundle.json`, "generation-model-draft");
          for (const related of files.filter(f => f.kind === "file" && f.path.startsWith(dir + "/"))) { related.protected = true; related.reasons.push("generation-request-and-output-retained"); }
          generationHandled.add(id);
        }
        continue;
      }

      if (file.path.startsWith(CANDIDATE_BUNDLES + "/")) {
        const id = file.path.split("/")[2]!, dir = candidateDirectory(id);
        if (![`${dir}/bundle.json`, `${dir}/review.json`].includes(file.path)) throw new Error("candidate-bundle-storage-path");
        const saved = readCandidateBundle(root, id, new EvolutionGovernanceBudget(n => budget.charge(n))), bundle = saved.bundle;
        if (bundle.projectId !== projectId) throw new Error("candidate-bundle-storage-project");
        if (bundle.generation) edge(file.path, `${generationDirectory(bundle.generation.runId)}/result.json`, "candidate-model-generation", bundle.generation.resultHash);
        const trigger = loadTrigger(root, bundle.request.sourceTriggerId, new TriggerReadBudget(n => budget.charge(n)));
        if (trigger.acceptedHash !== bundle.request.sourceAcceptedHash || trigger.resultHash !== bundle.request.sourceResultHash || trigger.integrityHash !== bundle.triggerIntegrityHash) throw new Error("candidate-bundle-trigger-binding");
        edge(file.path, `${TRIGGER_ROOT}/triggers/${bundle.request.sourceTriggerId}/accepted.json`, "candidate-trigger-source", trigger.acceptedHash);
        for (const a of bundle.evidence.artifacts) edge(file.path, a.path, "candidate-event-artifact", a.hash);
        if (file.path.endsWith("review.json")) edge(file.path, `${dir}/bundle.json`, "candidate-reviewed-bundle", saved.bundleFileHash);
        file.protected = true; file.reasons.push("candidate-source-and-review-retained"); continue;
      }
      if (file.path.startsWith(CANDIDATE_IMPORTS + "/")) {
        const id = file.path.split("/")[2]!, dir = candidateOperationDirectory(id), op = readCandidateOperation(root, id, new EvolutionGovernanceBudget(n => budget.charge(n)));
        if (!op || ![`${dir}/command.json`, `${dir}/source-ledger.json`, `${dir}/prepared.json`, `${dir}/result.json`].includes(file.path)) throw new Error("candidate-operation-storage-path");
        if (op.command.projectId !== projectId) throw new Error("candidate-command-storage-project");
        if (op.prepared) {
          if (op.prepared.command.projectId !== projectId) throw new Error("candidate-operation-storage-project");
          const bundle = candidateDirectory(op.prepared.command.bundleId);
          edge(file.path, `${bundle}/bundle.json`, "candidate-import-bundle"); edge(file.path, `${bundle}/review.json`, "candidate-import-review");
          if (!file.path.endsWith("source-ledger.json")) edge(file.path, `${dir}/source-ledger.json`, "candidate-import-original-ledger", op.prepared.sourceHash);
          if (op.result) {
            const relative = op.prepared.command.kind === "knowledge" ? "knowledge/domain.json" : "knowledge/experiences.json", native = byPath.get(relative);
            if (!native) throw new Error("candidate-native-ledger-missing");
            const ledger = parseCandidateLedger(json(native, 8000000), op.prepared.command.kind, projectId);
            if (!ledger.candidateImports?.some(r => candidateDigest(r) === candidateDigest(op.prepared!.receipt))) throw new Error("candidate-result-without-native-receipt");
          }
        } else if (op.source) {
          const raw = op.source.value as { revisions?: unknown[] };
          if (raw.revisions?.some(r => r && typeof r === "object" && Object.hasOwn(r, "project"))) parseExperienceLedger(raw, projectId); else parseKnowledgeLedger(raw, projectId);
        }
        file.protected = true; file.reasons.push("candidate-import-history-retained"); continue;
      }

      if (file.path.startsWith(MEMORY_UPGRADES + "/")) {
        const id = file.path.split("/")[2]!, dir = memoryUpgradeRoot(id);
        if (!memoryUpgradesHandled.has(id)) {
          const relevant = files.filter(f => f.path.startsWith(dir + "/") && f.kind === "file");
          budget.charge(relevant.reduce((n, f) => n + (f.bytes ?? 0) * 4, 0) + 32000000);
          const op = readMemoryUpgrade(root, id, new BackupBudget());
          if (op.plan.projectId !== projectId) throw new Error("memory-upgrade-project");
          memoryUpgradesHandled.add(id);
        }
        file.protected = true; file.reasons.push("memory-upgrade-history-retained"); continue;
      }

      if (file.path.startsWith(TRIGGER_ROOT + "/")) {
        // 整条目标链保护；中断仍保留，损坏则阻断维护/备份，不尝试“修复成功”。
        const triggerBudget = new TriggerReadBudget(n => budget.charge(n));
        const triggerMatch = new RegExp(`^${TRIGGER_ROOT}/triggers/([a-f0-9]{64})/`).exec(file.path);
        const recordMatch = new RegExp(`^${TRIGGER_ROOT}/(targets|checks)/([a-f0-9]{64})\\.json$`).exec(file.path);
        if (triggerMatch) {
          const id = triggerMatch[1]!;
          if (!triggerHandled.has(id)) {
            const run = loadTrigger(root, id, triggerBudget);
            if (run.accepted.projectId !== projectId) throw new Error("trigger-project");
            const target = `${TRIGGER_ROOT}/targets/${targetKey(run.accepted.repository, run.accepted.targetRef)}.json`;
            if (!byPath.has(target)) throw new Error("trigger-target-missing");
            loadTriggerTarget(root, run.accepted.repository, run.accepted.targetRef, triggerBudget);
            edge(file.path, target, "trigger-watermark-chain");
            triggerHandled.add(id);
          }
        } else if (recordMatch) {
          const row = readTriggerRecord(root, file.path, 16000, triggerBudget);
          if (recordMatch[1] === "targets") {
            const target = parseTriggerBaseline(row.record.data);
            if (row.record.kind !== "baseline" || target.projectId !== projectId || targetKey(target.repository, target.targetRef) !== recordMatch[2]) throw new Error("trigger-target-identity");
            loadTriggerTarget(root, target.repository, target.targetRef, triggerBudget);
          } else if (row.record.kind !== "check" || triggerDigest(row.record.data) !== recordMatch[2]) throw new Error("trigger-check-identity");
        } else if (file.path.startsWith(TRIGGER_ROOT + "/generations/")) {
          const generation = readTriggerGenerations(root, triggerBudget).find(g => file.path.endsWith(`/${g.record.operationId}.json`));
          if (!generation || generation.record.preview.projectId !== projectId) throw new Error("trigger-generation-project");
          loadTriggerTarget(root, generation.record.preview.repository, generation.record.preview.targetRef, triggerBudget);
        } else throw new Error("trigger-storage-path");
        file.protected = true; file.reasons.push("commit-trigger-history-retained", "not-authorized-for-e3");
        continue;
      }
      if(file.path.startsWith("knowledge/semantic-memory-reviews/")||file.path.startsWith("evolution/semantic-conversions/")){
        const reviewMatch=/^knowledge\/semantic-memory-reviews\/([a-f0-9-]{36})\/[a-f0-9]{32}\.json$/.exec(file.path),opMatch=/^evolution\/semantic-conversions\/([a-f0-9]{32})\/(prepared|result)\.json$/.exec(file.path);if(!reviewMatch&&!opMatch)throw new Error("semantic-governance-path");
        const op=opMatch?readSemanticConversion({output:root,projectId} as import("./types").ProjectConfig,opMatch[1]!,new EvolutionGovernanceBudget(n=>budget.charge(n))):null;if(opMatch&&!op)throw new Error("semantic-conversion-missing");const review=op?op.prepared.review:parseSemanticReview(json(file,1000000));if(review.projectId!==projectId||reviewMatch&&semanticReviewPath(review.analysisId,review.references)!==file.path)throw new Error("semantic-review-project");
        const saved=readSemanticMemory(root,review.analysisId,new EvolutionGovernanceBudget(n=>budget.charge(n))),suggestion=saved.observation?.suggestions.find(s=>evolutionGovernanceHash(s.references)===evolutionGovernanceHash(review.references));if(!suggestion||saved.input.inputHash!==review.inputHash||semanticSuggestionHash(review.inputHash,suggestion)!==review.suggestionHash)throw new Error("semantic-review-source");edge(file.path,`${semanticMemoryDirectory(review.analysisId)}/manifest.json`,"semantic-review-analysis");
        if(op){edge(file.path,semanticReviewPath(review.analysisId,review.references),"semantic-conversion-review");for(const name of ["prepared","result"]){const target=`${semanticConversionDirectory(op.prepared.operationId)}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"semantic-conversion-history");}const target=`knowledge/maintenance/proposals/${op.prepared.proposal.id}.json`,found=byPath.get(target);if(found){const p=parseMaintenanceProposal(json(found,1000000),projectId);if(evolutionGovernanceHash(p.revisions[0])!==evolutionGovernanceHash(op.prepared.proposal.revisions[0]))throw new Error("semantic-target-conflict");edge(file.path,target,"semantic-native-target");}}
        file.protected=true;continue;
      }
      if(file.path.startsWith("evolution/semantic-analyses/")){
        const id=file.path.split("/")[2]!,dir=semanticMemoryDirectory(id);if(semanticHandled.has(id))continue;
        const run=readSemanticMemory(root,id,new EvolutionGovernanceBudget(n=>budget.charge(n)));if(run.input.projectId!==projectId)throw new Error("semantic-memory-project");semanticHandled.add(id);
        if(run.input.cacheSource)edge(file.path,`${semanticMemoryDirectory(run.input.cacheSource.analysisId)}/manifest.json`,"semantic-cache-source",run.input.cacheSource.manifestHash);
        for(const row of run.files){const target=byPath.get(`${dir}/${row.path}`);if(!target||target.sha256!==row.sha256||target.bytes!==row.bytes||target.links!==1)throw new Error("semantic-memory-file-binding");target.protected=true;target.reasons.push("semantic-memory-history-retained");if(row.path.startsWith("cache/")){target.ownership="managed";target.producer="semantic-memory-vector-v1";target.reasons.push("not-authorized-for-e3");}if(target.path!==file.path)edge(file.path,target.path,"semantic-memory-analysis-closure");}
        continue;
      }
      if(file.path.startsWith("service-term-commands/")){
        const match=/^service-term-commands\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(file.path);if(!match)throw new Error("term-command-path");const chain=new TermWebStore(root,projectId).read(match[1]!,n=>budget.charge(n));if(!chain?.accepted)throw new Error("term-command-incomplete");const native=readTermWebNative(root,chain.accepted,new EvolutionGovernanceBudget(n=>budget.charge(n)));if(chain.result?.status==="completed"&&!native||chain.result?.outcome&&evolutionGovernanceHash(chain.result.outcome)!==evolutionGovernanceHash(native))throw new Error("term-command-native-invalid");
        for(const name of ["accepted","running","result"]){const target=`service-term-commands/${match[1]}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"term-command-chain");}if(native)edge(file.path,"knowledge/terms.json","term-command-ledger");const input=chain.accepted.input;if("analysisId"in input)for(const name of ["start.json","bundle.json","manifest.json"])edge(file.path,`${termBundleDirectory(input.analysisId)}/${name}`,"term-command-source");file.protected=true;continue;
      }
      if(file.path==="knowledge/terms.json"){
        const ledger=parseTermLedger(json(file,8000000),projectId),analyses=new Map<string,NonNullable<ReturnType<typeof readTermBundle>>>();
        for(const revision of ledger.revisions){let stored=analyses.get(revision.analysisId);if(!stored){stored=readTermBundle(root,revision.analysisId,new EvolutionGovernanceBudget(n=>budget.charge(n)))??undefined;if(!stored)throw new Error("term-analysis-missing");analyses.set(revision.analysisId,stored);}if(!stored.bundle||stored.bundle.projectId!==projectId)throw new Error("term-analysis-invalid");assertTermRevisionBundle(revision,stored.bundle);}
        for(const id of analyses.keys())for(const name of ["start.json","bundle.json","manifest.json"])edge(file.path,`${termBundleDirectory(id)}/${name}`,"term-source-analysis-retained");file.protected=true;continue;
      }
      if(file.path.startsWith("evolution/term-candidates/")){
        const match=/^evolution\/term-candidates\/([a-f0-9-]{36})\/(start|failure|bundle|manifest)\.json$/.exec(file.path);if(!match)throw new Error("term-artifact-path");const stored=readTermBundle(root,match[1]!,new EvolutionGovernanceBudget(n=>budget.charge(n)));if(!stored||stored.start.projectId!==projectId)throw new Error("term-artifact-identity");const dir=termBundleDirectory(match[1]!);for(const target of files.filter(row=>row.kind==="file"&&row.path.startsWith(dir+"/"))){target.protected=true;if(target.path!==file.path)edge(file.path,target.path,"term-analysis-history");}continue;
      }
      if(file.path.startsWith("service-relation-commands/")){
        const match=/^service-relation-commands\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(file.path);if(!match)throw new Error("relation-command-path");const chain=new RelationWebStore(root,projectId).read(match[1]!,n=>budget.charge(n));if(!chain?.accepted)throw new Error("relation-command-incomplete");
        const a=chain.accepted,native=readRelationWebNative(root,a,new EvolutionGovernanceBudget(n=>budget.charge(n)));if(chain.result?.status==="completed"&&(!native||!["saved","reviewed","converted"].includes(native.nativeState))||chain.result?.outcome&&native&&evolutionGovernanceHash({...native,nativeState:chain.result.outcome.nativeState})!==evolutionGovernanceHash(chain.result.outcome))throw new Error("relation-command-native-invalid");
        for(const name of ["accepted","running","result"]){const target=`service-relation-commands/${match[1]}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"relation-command-chain");}
        const input=a.input,id="selection"in input?input.expectedPreviewHash.slice(0,32):input.intentId;
        for(const name of ["intent","review"]){const target=`${relationIntentDirectory(id)}/${name}.json`;if(byPath.has(target))edge(file.path,target,"relation-command-intent");}
        if("selection"in input)edge(file.path,`${evolutionDirectory(input.selection.analysisId)}/manifest.json`,"relation-command-analysis");
        if(a.action==="relation-convert"&&"operationId"in input)for(const name of ["prepared","result"]){const target=`${relationConversionDirectory(input.operationId)}/${name}.json`;if(byPath.has(target))edge(file.path,target,"relation-command-conversion");}
        file.protected=true;continue;
      }
      if(file.path.startsWith("knowledge/evolution-relations/")||file.path.startsWith("evolution/relation-conversions/")){
        const intentMatch=/^knowledge\/evolution-relations\/([a-f0-9]{32})\/(intent|review)\.json$/.exec(file.path),opMatch=/^evolution\/relation-conversions\/([a-f0-9]{32})\/(prepared|result)\.json$/.exec(file.path);
        if(!intentMatch&&!opMatch)throw new Error("relation-governance-path");const shared=new EvolutionGovernanceBudget(n=>budget.charge(n));
        const operation=opMatch?readRelationConversion(root,opMatch[1]!,shared):null;if(opMatch&&!operation)throw new Error("relation-conversion-missing");
        const id=intentMatch?.[1]??operation!.prepared.intentId,record=readRelationRecord(root,id,shared);if(!record||record.intent.preview.projectId!==projectId)throw new Error("relation-intent-project");const preview=record.intent.preview,selection=preview.selection;
        const analysisDir=evolutionDirectory(selection.analysisId),bundle=loadEvolution(root,selection.analysisId,32064000,n=>budget.charge(n)),suggestion=bundle.analysis?.suggestions.find(s=>s.id===selection.suggestionId);
        if(!bundle.analysis||bundle.start.projectId!==projectId||preview.basisHash!==bundle.start.basisHash||suggestion?.type!=="relation-anomaly"||suggestion.suggestionHash!==selection.expectedHash||preview.plan.sources.some(source=>{const node=bundle.analysis!.timeline.nodes.find(n=>n.reference===source.reference);return !node||!node.latest||node.omittedLinks>0||node.recordHash!==source.contentHash||!suggestion.references.includes(source.reference);}))throw new Error("relation-intent-analysis-binding");
        edge(file.path,`${analysisDir}/manifest.json`,"relation-analysis",preview.manifestHash);for(const related of files.filter(item=>item.kind==="file"&&item.path.startsWith(analysisDir+"/")))edge(file.path,related.path,"relation-analysis-retained");
        for(const name of ["intent","review"]){const target=`${relationIntentDirectory(id)}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"relation-intent-history");}
        if(operation){for(const name of ["prepared","result"]){const target=`${relationConversionDirectory(operation.prepared.operationId)}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"relation-conversion-history");}
          const target=`knowledge/maintenance/proposals/${operation.prepared.proposal.id}.json`,found=byPath.get(target);if(found){const proposal=parseMaintenanceProposal(json(found,1000000),projectId);if(evolutionGovernanceHash(proposal.revisions[0])!==evolutionGovernanceHash(operation.prepared.proposal.revisions[0]))throw new Error("relation-native-target-conflict");edge(file.path,target,"relation-native-target");}}
        file.protected=true;continue;
      }
      if(file.path.startsWith("service-evolution-commands/")){
        const match=/^service-evolution-commands\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(file.path);if(!match)throw new Error("evolution-command-path");
        const store=new EvolutionWebStore(root,projectId),chain=store.read(match[1]!,n=>budget.charge(n));if(!chain?.accepted)throw new Error("evolution-command-incomplete");
        const a=chain.accepted,native=readEvolutionWebNative(root,a,new EvolutionGovernanceBudget(n=>budget.charge(n)));
        if(chain.result?.status==="completed"&&(!native||!["reviewed","converted"].includes(native.nativeState))||chain.result?.outcome&&native&&evolutionGovernanceHash({...native,nativeState:chain.result.outcome.nativeState})!==evolutionGovernanceHash(chain.result.outcome))throw new Error("evolution-command-native-invalid");
        for(const name of ["accepted","running","result"]){const target=`service-evolution-commands/${match[1]}/${name}.json`;if(target!==file.path&&byPath.has(target))edge(file.path,target,"evolution-command-chain");}
        const analysis=evolutionDirectory(a.target.analysisId);edge(file.path,`${analysis}/manifest.json`,"evolution-command-analysis");
        const review=evolutionReviewPath(a.target.analysisId,a.target.suggestionId);if(byPath.has(review))edge(file.path,review,"evolution-command-review");
        if(a.action==="evolution-convert")for(const name of ["prepared","result"]){const target=`evolution/conversions/${a.target.operationId}/${name}.json`;if(byPath.has(target))edge(file.path,target,"evolution-command-conversion");}
        file.protected=true;continue;
      }
      if(file.path.startsWith("knowledge/evolution-reviews/")||file.path.startsWith("evolution/conversions/")){
        const reviewFile=file.path.startsWith("knowledge/evolution-reviews/");
        let prepared:ReturnType<typeof parseEvolutionConversionPrepared>|null=null;
        let review:ReturnType<typeof parseEvolutionReview>;
        if(reviewFile){review=parseEvolutionReview(json(file,1000000));if(file.path!==evolutionReviewPath(review.analysisId,review.suggestionId))throw new Error("evolution-review-path");}
        else{
          const match=/^evolution\/conversions\/([a-f0-9]{32})\/(prepared|result)\.json$/.exec(file.path);if(!match)throw new Error("evolution-conversion-path");
          const preparedPath=`evolution/conversions/${match[1]}/prepared.json`,preparedFile=byPath.get(preparedPath);if(!preparedFile)throw new Error("evolution-prepared-missing");
          prepared=parseEvolutionConversionPrepared(json(preparedFile,1100000));if(prepared.operationId!==match[1])throw new Error("evolution-operation-id");
          const reviewPath=evolutionReviewPath(prepared.analysisId,prepared.suggestionId),reviewRecord=byPath.get(reviewPath);if(!reviewRecord)throw new Error("evolution-review-missing");
          review=parseEvolutionReview(json(reviewRecord,1000000));edge(file.path,reviewPath,"evolution-reviewed-source");
          if(review.decision!=="accept"||review.reviewHash!==prepared.reviewHash||review.projectId!==prepared.projectId||review.manifestHash!==prepared.manifestHash||review.basisHash!==prepared.basisHash||review.suggestionHash!==prepared.suggestionHash||evolutionGovernanceHash(review.sources)!==evolutionGovernanceHash(prepared.proposal.revisions[0]!.plan.sources.map(source=>({reference:source.reference,recordHash:source.contentHash}))))throw new Error("evolution-review-binding");
          if(match[2]==="result"){parseEvolutionConversionResult(json(file,16000),prepared);edge(file.path,preparedPath,"evolution-conversion-prepared");}
          const targetPath=`knowledge/maintenance/proposals/${prepared.proposal.id}.json`,target=byPath.get(targetPath);
          if(target){const proposal=parseMaintenanceProposal(json(target,1000000),projectId);if(evolutionGovernanceHash(proposal.revisions[0])!==evolutionGovernanceHash(prepared.proposal.revisions[0]))throw new Error("evolution-target-conflict");edge(file.path,targetPath,"evolution-native-target");}
          // 目标缺失保留 prepared/result 供 outcome-unknown 查询；备份不能自动补造或丢弃这段历史。
        }
        if(review.projectId!==projectId)throw new Error("evolution-governance-project");
        const dir=evolutionDirectory(review.analysisId),manifestPath=`${dir}/manifest.json`;
        budget.charge(files.filter(item=>item.path.startsWith(dir+"/")).reduce((sum,item)=>sum+(item.bytes??0),0));
        const bundle=loadEvolution(root,review.analysisId),suggestion=bundle.analysis?.suggestions.find(item=>item.id===review.suggestionId);
        if(!bundle.analysis||bundle.start.projectId!==projectId||bundle.start.basisHash!==review.basisHash||!suggestion||suggestion.suggestionHash!==review.suggestionHash||evolutionGovernanceHash(review.sources)!==evolutionGovernanceHash(suggestion.references.map(reference=>{const node=bundle.analysis!.timeline.nodes.find(n=>n.reference===reference)!;return {reference,recordHash:node.recordHash};})))throw new Error("evolution-governance-source");
        if(prepared&&prepared.proposal.revisions[0]!.plan.action!==suggestion.type)throw new Error("evolution-action-mismatch");
        edge(file.path,manifestPath,"evolution-governance-analysis",review.manifestHash);
        for(const related of files.filter(item=>item.kind==="file"&&item.path.startsWith(dir+"/")))edge(file.path,related.path,"evolution-full-analysis-retained");
        file.protected=true;continue;
      }
      if(file.path.startsWith("evolution/")){
        let id:string;if(/^evolution\/(latest|last-attempt)\.json$/.test(file.path)){const pointer=json(file) as {version:number;analysisId:string;projectId:string;basisHash:string};if(!pointer||pointer.version!==1||pointer.projectId!==projectId)throw new Error("evolution-pointer");id=pointer.analysisId;}else{id=file.path.split("/")[2]!;}
        const prefix=evolutionDirectory(id);budget.charge(files.filter(item=>item.path.startsWith(prefix+"/")).reduce((sum,item)=>sum+(item.bytes??0),0));const bundle=loadEvolution(root,id);if(bundle.start.projectId!==projectId)throw new Error("evolution-project");
        for(const target of files.filter(item=>item.kind==="file"&&item.path.startsWith(prefix+"/"))){target.protected=true;if(target.path!==file.path)edge(file.path,target.path,"evolution-analysis-retained");}
        continue;
      }
      if(/^contracts\/(latest|last-attempt)\.json$/.test(file.path)){
        const pointer=json(file) as {basisHash:string;relative:string;sha256:string};
        if(!pointer||Object.keys(pointer).sort().join(",")!=="basisHash,relative,sha256"||!/^contracts\/[a-f0-9]{64}\/[a-f0-9-]{36}\/manifest\.json$/.test(pointer.relative)||
          pointer.relative.split("/")[1]!==pointer.basisHash||!/^[a-f0-9]{64}$/.test(pointer.sha256))throw new Error("contract-pointer");
        edge(file.path,pointer.relative,"contract-current-manifest",pointer.sha256);
        const manifest=parseContractManifest(json(byPath.get(pointer.relative)!));
        for(const payload of manifest.files)edge(file.path,path.posix.join(path.posix.dirname(pointer.relative),payload.path),"contract-current-payload",payload.sha256);
        edge(file.path,path.posix.join(path.posix.dirname(pointer.relative),"start.json"),"contract-current-attempt");continue;
      }
      if (/^graph\/semantic\/(latest|last-attempt)\.json$/.test(file.path)) {
        const pointer = json(file) as { inputHash?: unknown; relative?: unknown; sha256?: unknown };
        if (!pointer || Object.keys(pointer).sort().join(",") !== "inputHash,relative,sha256" ||
          typeof pointer.inputHash !== "string" || !/^[a-f0-9]{64}$/.test(pointer.inputHash) || typeof pointer.relative !== "string" || !/^[a-f0-9]{64}\/[a-f0-9-]{36}\/graph\.json$/.test(pointer.relative) ||
          typeof pointer.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(pointer.sha256)) throw new Error("semantic-pointer");
        edge(file.path, `graph/semantic/${pointer.relative}`, "semantic-current-pointer", pointer.sha256);
        continue;
      }
      if (file.path === "answer.md" || file.path === "understanding.md") {
        const kind = file.path === "answer.md" ? "ask" : "explain", pointerPath = "latest-" + kind + ".json", pointerFile = byPath.get(pointerPath);
        if (!pointerFile) throw new Error("run-projection-pointer-missing");
        const pointer = json(pointerFile) as { id?: unknown; file?: unknown; baseline?: unknown; curated?: unknown; domain?: unknown; task?: unknown };
        if (!pointer || typeof pointer.id !== "string" || !/^[A-Za-z0-9-]{20,100}$/.test(pointer.id) || pointer.file !== "runs/" + pointer.id + "/" + file.path) throw new Error("run-projection-pointer-invalid");
        const target = byPath.get(String(pointer.file)), manifestPath = "runs/" + pointer.id + "/manifest.json", manifestFile = byPath.get(manifestPath);
        if (!target || !manifestFile || target.sha256 !== file.sha256) throw new Error("run-projection-content-mismatch");
        const manifest = json(manifestFile) as { id?: unknown; projectId?: unknown; kind?: unknown; status?: unknown; baseline?: unknown; curated?: unknown; domain?: unknown; task?: unknown };
        if (!manifest || manifest.id !== pointer.id || manifest.projectId !== projectId || manifest.kind !== kind || manifest.status !== "completed" ||
          ["baseline", "curated", "domain", "task"].some(key => manifest[key as keyof typeof manifest] !== pointer[key as keyof typeof pointer])) throw new Error("run-projection-manifest-mismatch");
        edge(file.path, pointerPath, "native-run-projection-pointer"); edge(file.path, String(pointer.file), "native-run-projection-body", file.sha256!); edge(file.path, manifestPath, "native-run-projection-manifest");
      }
      const bytes = readStorageBody(root, file, budget);
      // 已由完整模块锚点证明的源码只保留原文，不把README相对链接或代码里的路径示例当输出产物。
      // 若同一对象也是历史curated说明，仍继续解析，不能以源码角色取消人工引用保护。
      if (objectRoles.sourceText.has(file.path) && !objectRoles.curatedText.has(file.path)) continue;
      // develop 产物里的补丁是相对源码快照的 diff 原文：整体保留，不按输出目录解释其中出现的路径。
      if (/^reviews\/[^/]+\/patches\/[^/]+\.patch$/.test(file.path)) { file.protected = true; file.reasons.push("review-patch-retained"); continue; }
      if (/\.(json|md|txt)$/.test(file.path) || file.path === "curated.md") {
        const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        // 计划和提案是模型输出的原文记录（实施分析、补读范围、编辑内容）。其中的 file/path 指向源码，
        // 代码片段里也可能出现形似输出路径的字符串；它们是数据而不是产物依赖，只要求是 JSON 对象并原样保留。
        if (/^reviews\/[^/]+\/(plan|proposal)\.json$/.test(file.path)) {
          const raw: unknown = JSON.parse(text);
          if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("review-model-output-invalid");
          file.protected = true; file.reasons.push("review-model-output-retained"); continue;
        }
        if (!file.path.endsWith(".json")) {
          for (const match of text.matchAll(/rag\/vectors\/[a-f0-9]{64}\/[a-f0-9]{64}\.json/g)) edge(file.path, match[0], "retained-text-reference");
          for (const match of text.matchAll(/!?\[[^\]]*\]\((?:<([^>]+)>|([^\s)]+))(?:\s+[^)]*)?\)/g)) {
            const value = (match[1] ?? match[2]!).split("#")[0]!;
            if (!value || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(value)) continue;
            if (value.startsWith("/")) throw new Error("absolute-artifact-reference");
            const base = objectRoles.curatedText.has(file.path) ? "." : path.posix.dirname(file.path);
            edge(file.path, path.posix.normalize(path.posix.join(base, value)), "retained-markdown-reference");
          }
          continue;
        }
        const raw: unknown = JSON.parse(text);
        validateStorageDocument(file.path, raw, projectId, bytes);
        const sourceReferences = sourceDocumentReferences(file.path, raw);
        if (sourceReferences !== null) {
          for (const reference of sourceReferences) edge(file.path, reference.path, "native-source-content-object", reference.hash);
          continue;
        }
        if(file.path.startsWith("maintenance/cache-web/")){
          const id=file.path.split("/")[2]!,prefix=`maintenance/cache-web/${id}/`,chain=readCacheWebChain(root,projectId,id,bytes=>budget.charge(bytes));if(!chain?.accepted)throw new Error("cache-web-accepted-missing");
          for(const name of ["accepted.json","running.json","result.json"])if(byPath.has(prefix+name)&&prefix+name!==file.path)edge(file.path,prefix+name,"cache-web-journal");
          const result=chain.result?.result,targetId=result?.id??chain.accepted.target.id;
          if(targetId){const plan=`maintenance/cache-plans/${targetId}.json`,prepared=`maintenance/quarantine/${targetId}/prepared.json`;if(byPath.has(plan))edge(file.path,plan,"cache-web-plan");else if(result)throw new Error("cache-web-plan-missing");if(byPath.has(prepared))edge(file.path,prepared,"cache-web-operation");else if(result?.bindingHash)throw new Error("cache-web-operation-missing");
            if(result){const record=parseCachePlanRecord(json(byPath.get(plan)!,1000000));if(record.plan.projectId!==projectId||record.planHash!==result.planHash||result.approvalHash&&!record.reviews.some(row=>row.approvalHash===result.approvalHash))throw new Error("cache-web-result-plan-mismatch");
              if(result.bindingHash){const native=parseCachePrepared(json(byPath.get(prepared)!,16000000));if(native.bindingHash!==result.bindingHash||native.record.planHash!==result.planHash||native.approvalHash!==result.approvalHash)throw new Error("cache-web-result-operation-mismatch");}}
          }
          continue;
        }
        if(file.path.startsWith("service-commands/")){
          const id=file.path.split("/")[1]!,prefix=`service-commands/${id}/`;
          budget.charge(files.filter(row=>row.path.startsWith(prefix)).reduce((sum,row)=>sum+(row.bytes??0)*2,0));
          const chain=new WebCommandStore({output:root}).read(id,projectId);
          if(!chain?.accepted)throw new Error("command-accepted-missing");
          for(const name of ["accepted.json","running.json","result.json"])if(byPath.has(prefix+name)&&prefix+name!==file.path)edge(file.path,prefix+name,"web-command-journal");
          const ledger=chain.accepted.target.kind==="knowledge"?"knowledge/domain.json":"knowledge/experiences.json";
          if(byPath.has(ledger))edge(file.path,ledger,"web-command-native-ledger");
          else if(chain.result?.status==="completed")throw new Error("command-native-ledger-missing");
          if(chain.accepted.version===2){
            const outcome=chain.result?.version===2?chain.result.outcome:null;
            if(chain.accepted.commandType==="maintenance-review"){
              const proposal=`knowledge/maintenance/proposals/${chain.accepted.target.id}.json`;
              if(byPath.has(proposal))edge(file.path,proposal,"web-command-proposal");
              else if(chain.result?.status==="completed")throw new Error("command-native-proposal-missing");
            }
            if(chain.result?.status==="completed"){
              const nativePath=chain.accepted.commandType==="maintenance-review"?`knowledge/maintenance/proposals/${chain.accepted.target.id}.json`:ledger;
              budget.charge((byPath.get(nativePath)?.bytes??0)*2);
              readMaintenanceCommandNative(root,projectId,chain.accepted,outcome);
            }
          }else if(chain.result?.version===1&&chain.result.status==="completed"){
            const output=chain.result.output!;
            const rawLedger=json(byPath.get(ledger)!,8000000),records=chain.accepted.target.kind==="knowledge"?parseKnowledgeLedger(rawLedger, projectId):parseExperienceLedger(rawLedger,projectId);
            const target=records.revisions.find(row=>row.id===output.id&&row.revision===output.revision);
            if(!target||hash(JSON.stringify(target))!==output.recordHash)throw new Error("command-native-record-mismatch");
          }
          continue;
        }
        if(file.path.startsWith("service-submissions/")){
          const receipt=parseWebSubmission(raw,projectId,file.path.slice("service-submissions/".length,-5)),target=`service-jobs/${receipt.jobId}.json`,found=byPath.get(target);
          if(receipt.native) protectGenerationJob(receipt.native, file.path);
          // 受理后崩溃可合法缺任务：保留为结果未知的历史，不补造任务也不以此证明执行成功。
          if(!found){file.reasons.push("submission-outcome-unknown-retained");continue;}
          const job=parseServiceJob(json(found),receipt.jobId);
          if(job.submission?.requestId!==receipt.requestId||job.submission.projectId!==projectId||job.submission.requestHash!==receipt.requestHash||job.action!==receipt.action||job.createdAt!==receipt.acceptedAt||job.submission.version!==receipt.version||receipt.version===2&&hash(JSON.stringify(job.native?.binding))!==hash(JSON.stringify(receipt.native)))throw new Error("submission-job-binding");
          edge(file.path,target,"web-submission-task");continue;
        }
        if(file.path.startsWith("service-jobs/")&&(raw as {native?:unknown}).native){
          const job=parseServiceJob(raw,file.path.slice("service-jobs/".length,-5));
          if(job.native!.projectId!==projectId)throw new Error("job-native-project-mismatch");
          const observed=protectGenerationJob(job.native!.binding,file.path);
          if(job.status==="complete"&&!observed.complete)throw new Error("job-native-completion-unproven");
        }
        if(file.path.startsWith("service-jobs/")&&(raw as {submission?:unknown}).submission){
          const job=parseServiceJob(raw,file.path.slice("service-jobs/".length,-5));
          edge(file.path,`service-submissions/${job.submission!.requestId}.json`,"web-task-submission");
        }
        // SQLite 维护记录中的 database.path 是历史快照标签，不是要求原库永远保持旧摘要的引用。
        // 它们随 authority 备份整体保留，外部完整备份仍由执行入口重新核验，盘点不访问包外路径。
        if (/^maintenance\/storage-(plans|operations)\//.test(file.path)) continue;
        if (/^knowledge\/maintenance\/operations\/[a-f0-9]{32}\/prepared.json$/.test(file.path)) {
          const prepared = raw as { sourceHash: string };
          edge(file.path, path.posix.join(path.posix.dirname(file.path), "source-ledger.json"), "maintenance-original-ledger", prepared.sourceHash);
        }
        if (/^knowledge\/migrations\/[a-f0-9-]{36}\/manifest.json$/.test(file.path)) {
          const migration = raw as { backup: string; sourceHash: string };
          edge(file.path, path.posix.join(path.posix.dirname(file.path), migration.backup), "migration-original-ledger", migration.sourceHash);
        }
        if (/^latest-[^/]+\.json$/.test(file.path) && !/^latest-(successful-)?sync\.json$/.test(file.path)) {
          const pointer = raw as { file?: unknown } | null;
          if (!pointer || typeof pointer.file !== "string") throw new Error("unknown-latest-pointer");
          edge(file.path, pointer.file, "latest-result-pointer");
        }
        if (raw && typeof raw === "object" && !Array.isArray(raw) && Array.isArray((raw as { candidateImports?: unknown }).candidateImports)) {
          const ledger = raw as { candidateImports: import("./types").MemoryCandidateImport[] };
          for (const receipt of ledger.candidateImports) {
            const op = readCandidateOperation(root, receipt.operationId, new EvolutionGovernanceBudget(n => budget.charge(n)));
            if (!op?.prepared || candidateDigest(op.prepared.receipt) !== candidateDigest(receipt)) throw new Error("candidate-receipt-origin-unverified");
            edge(file.path, `${candidateOperationDirectory(receipt.operationId)}/prepared.json`, "native-candidate-import-origin");
          }
        }
        const visit = (value: unknown, depth: number): void => {
          budget.check();
          if (++visitedValues > budget.config.maxReferences * 16 || depth > 64) throw new Error("reference-depth-budget");
          if (typeof value === "string") {
            if (byPath.has(value) && byPath.get(value)!.kind === "file") edge(file.path, value, "retained-existing-path");
            for (const match of value.matchAll(/rag\/vectors\/[a-f0-9]{64}\/[a-f0-9]{64}\.json/g)) edge(file.path, match[0], "retained-cache-reference");
            return;
          }
          if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
          if (!value || typeof value !== "object") return;
          const object = value as Record<string, unknown>;
          if (depth === 0 && object.version !== undefined && object.version !== 1 && object.version !== 2 && !(object.version === 3 && Array.isArray(object.revisions) && (/^knowledge\/(domain|experiences)\.json$/.test(file.path) || /^knowledge\/objects\/[a-f0-9]{64}\.json$/.test(file.path) || /^knowledge\/maintenance\/operations\/[a-f0-9]{32}\/source-ledger\.json$/.test(file.path)))) throw new Error("unknown-retained-version");
          if(object.strategy==="lexical-alias-v1"){
            const terms=byPath.get("knowledge/terms.json"),ledger=terms?parseTermLedger(json(terms,8000000),projectId):null;const trace=parseAliasTrace(object,ledger);if(trace.ledgerHash!==null){if(!terms)throw new Error("alias-ledger-missing");edge(file.path,"knowledge/terms.json","retained-term-revisions");}
            for(const use of trace.uses)for(const name of ["start.json","bundle.json","manifest.json"])edge(file.path,`${termBundleDirectory(use.analysisId)}/${name}`,"retained-alias-source");
          }
          if (object.artifact !== undefined) {
            const artifact = object.artifact as { path?: unknown; hash?: unknown } | null;
            if (!artifact || typeof artifact.path !== "string" || typeof artifact.hash !== "string") throw new Error("invalid-artifact-reference");
            edge(file.path, artifact.path, "retained-event-artifact", artifact.hash);
          }
          if (object.cacheReferences !== undefined) {
            if (object.cacheReferenceVersion !== 1 || !Array.isArray(object.cacheReferences) || object.cacheReferences.some(item => typeof item !== "string")) throw new Error("unknown-cache-reference-version");
            for (const item of object.cacheReferences as string[]) edge(file.path, item, "retained-retrieval-cache");
          }
          // 固定字段声明了输出路径却丢失时，不能像普通自由文本一样忽略。
          for (const key of ["file", "path", "manifestPath", "relative", "object", "record", "snapshot", "curated", "domain", "experiences", "events", "history"]) {
            const target = object[key];
            if (typeof target === "string" && referencedPath(target)) edge(file.path, target, "retained-path-field");
          }
          for (const item of Object.values(object)) visit(item, depth + 1);
        };
        visit(raw, 0);
        // latest-sync 的旧格式只存 run ID，需要按固定生产规则恢复实际报告路径。
        if (/^latest-(successful-)?sync\.json$/.test(file.path)) {
          const pointer = raw as { id?: unknown };
          if (typeof pointer?.id !== "string" || !/^[a-f0-9-]{36}$/.test(pointer.id)) throw new Error("invalid-sync-pointer");
          edge(file.path, `sync/${pointer.id}/report.json`, "latest-sync-pointer");
        }
      } else {
        // 运行副本源码和二进制可能含未登记依赖；保留它们，不能根据解析器读不懂推断可回收。
        block("opaque-retained-format", file.path);
      }
    } catch { block("retained-reference-unverified", file.path); }
  }
  for (const file of files) file.reasons = [...new Set(file.reasons)];
  const unique = [...new Map(references.map(reference => [JSON.stringify(reference), reference])).values()]
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return { references: unique, blockers: [...new Set(blockers)], closure: { complete: blockers.length === 0, hash: hash(JSON.stringify(unique)) } };
}
