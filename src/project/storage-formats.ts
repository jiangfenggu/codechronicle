/**
 * 保留 JSON 的固定格式识别。识别失败只影响维护资格，不改写历史文件或降低保护。
 * 权威账本复用原生 parser，其他既有报告先验证固定外壳并保守遍历全部字段中的文件引用。
 */
import { parseKnowledgeLedger } from "./domain-store";
import { parseExperienceLedger } from "./experience-store";
import { parseEventLedger } from "./events";
import { parseMaintenanceProposal } from "./maintenance-store";
import { parseCachePlanRecord } from "./cache-plan-record";
import { hash } from "./paths";
import { parseStorageCompatibilityMarker, COMPATIBILITY_FILE } from "./storage-compatibility";
import { parseMaintenancePrepared, validateMaintenanceOperation } from "./maintenance-operations";
import { parseStorageOperation, parseStoragePlanRecord } from "./storage-maintenance-validation";
import {parseWebSubmission,parseServiceJob} from "./job-store";
import {parseCommandAccepted,parseCommandRunning} from "./web-command-validation";
import {parseCacheWebAccepted,parseCacheWebRunning} from "./cache-web-validation";
import {parseTermLedger} from "./term-validation";

/** 确认保留文档属于当前实现知道如何解释的格式，不能仅凭 version=1 判已完成闭包。 */
export function validateStorageDocument(relative: string, raw: unknown, projectId: string, bytes: Buffer): void {
  // X提取的retrieval外壳与K不同：它保存原生事件+两次检索轨迹，不能按数组误拒绝完整备份。
  if (/^knowledge\/experience-extractions\/[a-f0-9-]{36}\/retrieval\.json$/.test(relative)) {
    const value = raw as Record<string, unknown> | null;
    if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "events,traces" || !Array.isArray(value.events) || value.events.length > 12 || !Array.isArray(value.traces) || value.traces.length !== 2 || value.traces.some(trace => !trace || typeof trace !== "object" || Array.isArray(trace))) throw new Error("experience-extraction-retrieval-invalid");
    parseEventLedger({ version: 1, events: value.events }, projectId); return;
  }
  if(relative==="knowledge/terms.json"){parseTermLedger(raw,projectId);return;}
  const cacheWeb=/^maintenance\/cache-web\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(relative);
  if(cacheWeb){if(cacheWeb[2]==="accepted")parseCacheWebAccepted(raw,projectId,cacheWeb[1]!);else if(cacheWeb[2]==="running")parseCacheWebRunning(raw,cacheWeb[1]!,String((raw as {previousHash?:unknown})?.previousHash));return;}
  const command=/^service-commands\/([a-f0-9-]{36})\/(accepted|running|result)\.json$/.exec(relative);
  if(command){
    if(command[2]==="accepted")parseCommandAccepted(raw,projectId,command[1]!);
    else if(command[2]==="running")parseCommandRunning(raw,command[1]!,String((raw as {previousHash?:unknown})?.previousHash));
    else if(!raw||typeof raw!=="object"||![1,2].includes(Number((raw as {version?:unknown}).version))||(raw as {kind?:unknown}).kind!=="web-command-result")throw new Error("command-result-format");
    // 整条追加链和结果目标在 artifact-references 中联合校验，单个 result 不自授成功。
    return;
  }
  const contractAttempt=/^contracts\/([a-f0-9]{64})\/[a-f0-9-]{36}\/(start|failure)\.json$/.exec(relative);
  if(contractAttempt){
    const row=raw as Record<string,unknown>|null;
    const failure=contractAttempt[2]==="failure";
    if(!row||typeof row!=="object"||Array.isArray(row)||Object.keys(row).sort().join(",")!==(failure?"basisHash,error,kind,projectId,status,version":"basisHash,kind,projectId,version")||
      row.version!==1||row.projectId!==projectId||row.basisHash!==contractAttempt[1]||row.kind!==(failure?"contract-failure":"contract-attempt")||
      failure&&(!["failed","timeout","interrupted"].includes(String(row.status))||row.error!=="contract-build-incomplete"))throw new Error("invalid-contract-attempt");
    return;
  }
  // 维护记录是永久保留的操作资料，不借由“派生目录”获得删除资格。
  const storagePlan = /^maintenance\/storage-plans\/([a-f0-9]{32})\.json$/.exec(relative);
  const storageOperation = /^maintenance\/storage-operations\/([a-f0-9]{32})\/(prepared|00000[1-3])\.json$/.exec(relative);
  if (storagePlan || storageOperation) {
    if (storagePlan || storageOperation![2] === "prepared") {
      const record = parseStoragePlanRecord(raw);
      if (record.plan.projectId !== projectId || record.plan.id !== (storagePlan?.[1] ?? storageOperation![1])) throw new Error("storage-plan-identity");
    } else {
      const row = parseStorageOperation(raw);
      if (row.projectId !== projectId || row.operationId !== storageOperation![1] || row.revision !== Number(storageOperation![2])) throw new Error("storage-operation-identity");
    }
    return;
  }
  if (relative === COMPATIBILITY_FILE) {
    if (parseStorageCompatibilityMarker(raw).projectId !== projectId) throw new Error("compatibility-project-mismatch");
    return;
  }
  const object = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  const require = (condition: unknown) => { if (!condition) throw new Error("unknown-or-invalid-retained-format"); };
  const operation = /^knowledge\/maintenance\/operations\/([a-f0-9]{32})\/(prepared|source-ledger|result)\.json$/.exec(relative);
  if (operation) {
    if (operation[2] === "prepared") {
      require(object && (object.kind === "knowledge" || object.kind === "experience"));
      parseMaintenancePrepared(raw, projectId, object!.kind as "knowledge" | "experience", operation[1]!);
    } else if (operation[2] === "source-ledger") {
      require(object && Array.isArray(object.revisions));
      if ((object!.revisions as Record<string, unknown>[]).some(item => item && Object.hasOwn(item, "project"))) parseExperienceLedger(raw, projectId);
      else parseKnowledgeLedger(raw, projectId);
    } else {
      require(object?.version === 1 && object.projectId === projectId && (object.kind === "knowledge" || object.kind === "experience") &&
        object.projection === "complete" && typeof object.ledgerHash === "string" && /^[a-f0-9]{64}$/.test(object.ledgerHash));
      validateMaintenanceOperation(object!.operation, object!.kind as "knowledge" | "experience");
    }
    return;
  }
  const migration = /^knowledge\/migrations\/[a-f0-9-]{36}\/(manifest|knowledge-v1|experience-v1)\.json$/.exec(relative);
  if (migration) {
    if (migration[1] === "knowledge-v1") parseKnowledgeLedger(raw, projectId);
    else if (migration[1] === "experience-v1") parseExperienceLedger(raw, projectId);
    else require(object?.version === 1 && object.projectId === projectId && ["knowledge", "experience"].includes(String(object.kind)) &&
      object.fromVersion === 1 && object.toVersion === 2 && typeof object.sourceHash === "string" && /^[a-f0-9]{64}$/.test(object.sourceHash) &&
      typeof object.targetHash === "string" && /^[a-f0-9]{64}$/.test(object.targetHash) && object.backup === `${object.kind}-v1.json`);
    return;
  }
  if (/^storage\/restores\/[a-f0-9-]{36}\.json$/.test(relative)) {
    require(object?.version === 1 && object.kind === "project-restore-receipt" && object.projectId === projectId &&
      ["complete", "failed", "interrupted"].includes(String(object.status)) && typeof object.manifestHash === "string" && /^[a-f0-9]{64}$/.test(object.manifestHash));
    return;
  }
  if (relative === "knowledge/domain.json") { parseKnowledgeLedger(raw, projectId); return; }
  if (relative === "knowledge/experiences.json") { parseExperienceLedger(raw, projectId); return; }
  if (relative === "knowledge/engineering-events.json") { parseEventLedger(raw, projectId); return; }
  if (relative === "knowledge/project-identity.json") {
    require(object && Object.keys(object).sort().join(",") === "createdAt,id,migrated,version" && object.version === 1 &&
      object.id === projectId && typeof object.createdAt === "string" && typeof object.migrated === "boolean"); return;
  }
  if (/^knowledge\/maintenance\/proposals\/[a-f0-9]{32}\.json$/.test(relative)) { parseMaintenanceProposal(raw, projectId); return; }
  if (/^maintenance\/cache-plans\/[a-f0-9]{32}\.json$/.test(relative)) { parseCachePlanRecord(raw); return; }
  if (relative === "index.json") {
    require(object?.version === 1 && Array.isArray(object.files) && Array.isArray(object.repositories) && Array.isArray(object.omissions) && object.history);
    if (object?.projectId !== undefined) require(object.projectId === projectId);
    for (const entry of object!.files as Record<string, unknown>[]) require(typeof entry.text === "string" && hash(entry.text) === entry.hash);
    return;
  }
  if (relative === "omissions.json") { require(Array.isArray(raw)); return; }
  if (relative === "knowledge-status.json") { require(object && typeof object.baseline === "string" && typeof object.snapshot === "string"); return; }
  if (relative === "knowledge/catalog.json") {
    require(object?.version === 1 && typeof object.baseline === "string" && Array.isArray(object.modules) && Array.isArray(object.removed)); return;
  }
  if (/^knowledge\/snapshots\/[a-f0-9-]+\.json$/.test(relative)) {
    require(object && Array.isArray(object.modules) && Array.isArray(object.omissions) &&
      ["baseline", "curated", "domain", "experiences", "events", "history"].every(key => typeof object[key] === "string"));
    if (object?.projectId !== undefined) require(object.projectId === projectId); return;
  }
  const contentObject = /^knowledge\/objects\/([a-f0-9]{64})\.json$/.exec(relative);
  if (contentObject) {
    require(hash(bytes) === contentObject[1]);
    if (object && Array.isArray(object.revisions)) {
      // 空账本的 K/X 外壳兼容；非空 X 自带 project 字段，可明确选择原生解析器。
      const revisions = object.revisions as Record<string, unknown>[];
      if (revisions.some(entry => !!entry && typeof entry === "object" && Object.hasOwn(entry, "project"))) parseExperienceLedger(raw, projectId); else parseKnowledgeLedger(raw, projectId);
    } else if (Array.isArray(raw)) {
      parseEventLedger({ version: 1, events: raw }, projectId);
    } else if (object && Array.isArray(object.files) && Array.isArray(object.commits)) {
      require(typeof object.repo === "string" && typeof object.directory === "string");
    } else {
      // 旧内容对象的历史映射按仓库保存，空映射有效；未知普通 JSON 不因摘要匹配而获得格式资格。
      require(object && Object.values(object).every(value => value && typeof value === "object" &&
        Array.isArray((value as Record<string, unknown>).entries) && typeof (value as Record<string, unknown>).complete === "boolean"));
    }
    return;
  }
  if (/^latest-[^/]+\.json$/.test(relative)) { require(object); return; }
  if (/^(runs|audits|reviews|sync|knowledge\/extractions|knowledge\/experience-extractions)\//.test(relative)) {
    const name = relative.split("/").at(-1)!;
    if (["retrieval.json", "candidates.json"].includes(name)) { require(Array.isArray(raw)); return; }
    if (["manifest.json", "scenario.json", "external.json", "report.json", "review.json", "audit.json"].includes(name)) {
      require(object); if (object!.version !== undefined) require(object!.version === 1 || object!.version === 2); return;
    }
  }
  if (/^service-jobs\/[a-f0-9-]{36}\.json$/.test(relative)) {
    require(object && ["queued", "running", "complete", "failed", "interrupted"].includes(String(object.status)) && typeof object.action === "string");
    if(object!.submission!==undefined||object!.control!==undefined||object!.native!==undefined)parseServiceJob(raw,relative.slice("service-jobs/".length,-5));return;
  }
  if(/^service-submissions\/[a-f0-9-]{36}\.json$/.test(relative)){parseWebSubmission(raw,projectId,relative.slice("service-submissions/".length,-5));return;}
  throw new Error("unknown-retained-format");
}
