/**
 * namespace维护应用服务：真实库存/保护→完整备份→精确计划→独立人审→预写事务意图→固定worker。
 * 复用原生维护窗口、数据库校验与完整备份；不提供直接SQL或跳过保护的force参数。
 * 普通apply遇到既有操作只读返回。回执缺失时observe重新读数据，不重放事务或补造成功。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { randomUUID } from "node:crypto";
import { runExpect, ExecError } from "../exec";
import { taskSignal } from "../cancellation";
import { hash, safeJoin, validateOutput } from "./paths";
import { readCacheFile } from "./cache-storage";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { writeStorageRecord } from "./storage-maintenance-store";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { inspectNativeNamespaces, namespaceInventorySnapshot } from "./namespace-inventory-execution";
import { inspectNamespaceProtection } from "./namespace-retirement-protection";
import { selectNamespaceRetirement, parseNamespaceSelection } from "./namespace-retirement-selection";
import { parseNamespaceRetentionPolicy } from "./namespace-retirement-policy";
import { inspectNamespaceIsolation } from "./namespace-isolation";
import { registerNamespaceIsolation } from "./namespace-isolation-register";
import { parseNamespaceMaintenanceRecord, appendNamespaceMaintenanceReview } from "./namespace-maintenance-plan";
import { loadNamespacePlan, namespacePlanPath, namespacePlanIsolation, namespaceOperationDirectory, prepareNamespaceOperation, readNamespaceOperation, appendNamespaceOperation, readNamespaceJson } from "./namespace-maintenance-store";
import { backupIdentity, snapshotProjectBackup, inspectBackupClosure } from "./project-backup-snapshot";
import { verifyBackup } from "./storage-maintenance";
import { backupProtocolHash, loadCompleteBackup } from "./project-backup";
import { BackupBudget } from "./project-backup-files";
import { sameVectorFiles } from "./vector-database-files";
import { semanticEnvironment } from "./semantic-tools";
import { sourceVectorIdentity } from "./vector-namespace-identity";
import { observeNamespaceRetirement } from "./namespace-retirement-observe";
import type { ProjectConfig } from "./types";
import type { NamespaceMaintenanceRecord, NamespaceMaintenancePlan } from "./namespace-maintenance-plan";
import type { describeNamespaceInventory } from "./vector-namespace-inventory";

/**
 * TypeScript interface 只定义编译期形状，输入仍须在函数内检查完整字段和摘要。
 * id 选择计划，expectedHash 防止计划被替换，approvalHash 绑定最后一次明确批准。
 * operationId 必须等于计划 ID：调用超时后不得换一个 ID 将同一计划再次执行。
 */
export interface NamespaceApplyInput { id: string; expectedHash: string; approvalHash: string; operationId: string }
/** point 仅供内部故障注入测试使用；CLI/HTTP 不接受它，也不能提供任意待执行函数。 */
export interface NamespaceMaintenanceHooks { signal?: AbortSignal; timeoutMs?: number; point?: (phase: "before-prepared"|"before-worker"|"after-intent"|"after-worker"|"after-result") => void }
const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
function authorize(cfg:ProjectConfig){const settings=storageMaintenanceSettings(cfg);if(!settings.enabled||settings.allowNamespaceRetirement!==true)throw new Error("namespace-maintenance-default-disabled");validateOutput(cfg.root,cfg.output);return settings;}
const identity=(cfg:ProjectConfig)=>readCacheFile(cfg.output,"knowledge/project-identity.json",4096).hash;
const effects={physicalFreedBytes:null,vacuum:false,isolationPreserved:true,knowledgeChanged:false} as const;

/**
 * 先证明整个当前引用闭包完整，再排除本计划和操作日志计算稳定守卫。
 * 隔离包、其他计划/报告及其引用都留在集合中；不能借自己的日志增长忽略业务资料变化。
 */
function materialGuard(cfg:ProjectConfig,id:string):string{
    const snapshot=snapshotProjectBackup(cfg,"full-output",new BackupBudget()),closure=inspectBackupClosure(cfg.output,snapshot.projectId,snapshot.files).protection;
    const self=(name:string)=>name===namespacePlanPath(id)||name.startsWith(namespaceOperationDirectory(id)+"/");
    return hash(JSON.stringify([snapshot.files.filter(file=>!self(file.path)&&!/^rag\/vectors\.sqlite(?:-wal|-shm)?$/.test(file.path)).map(file=>[file.path,file.bytes,file.sha256]),
        closure.references.filter(edge=>!self(edge.from)&&!self(edge.to))]));
}
function space(cfg:ProjectConfig){const settings=storageMaintenanceSettings(cfg),free=fs.statfsSync(cfg.output,{bigint:true});if(free.bavail*free.bsize<BigInt(settings.minFreeBytes)+BigInt(settings.maxPlanBytes)*8n)throw new Error("namespace-maintenance-space-budget");}
/** 配置摘要包含 env 名称而非凭证值；协议摘要绑定应用实现，升级后须重新规划。 */
function planIdentity(cfg:ProjectConfig,plan:NamespaceMaintenancePlan){
    if(plan.projectId!==backupIdentity(cfg.output)||plan.identityHash!==identity(cfg)||plan.protocolHash!==backupProtocolHash()||plan.configHash!==hash(JSON.stringify(cfg))||plan.currentNamespace!==sourceVectorIdentity(cfg,plan.projectId).namespace)throw new Error("namespace-plan-identity-or-config-stale");
}
async function sealed(cfg:ProjectConfig,record:NamespaceMaintenanceRecord){
    const isolated=namespacePlanIsolation(cfg.output,record);await inspectNamespaceIsolation(isolated.directory,record.plan.isolation.manifestHash);
    const selection=parseNamespaceSelection(readNamespaceJson(isolated.directory,"selection.json",4000000).value);
    if(JSON.stringify(selection)!==JSON.stringify(record.plan.selection))throw new Error("namespace-plan-isolated-selection-changed");return isolated;
}
/**
 * 每个有副作用步骤前都读取真实资料。旧 JSON 通过类型检查不意味着今天仍然可执行。
 * retire 要重新证明每个目标仍合格；restore 要证明前序退役已完成且没有同名新数据。
 * 与数据库事务内的行摘要复核互补：这里保护业务引用，事务内部保护实际数据集合。
 */
async function verifyCurrent(cfg:ProjectConfig,record:NamespaceMaintenanceRecord,signal?:AbortSignal){
    const plan=record.plan;planIdentity(cfg,plan);signal?.throwIfAborted();
    const inventory=await inspectNativeNamespaces(cfg,{signal}),database=namespaceInventorySnapshot(inventory,cfg);
    if(!sameVectorFiles(database,plan.database)||database.contentHash!==plan.database.contentHash||database.metadataHash!==plan.database.metadataHash)throw new Error("namespace-plan-database-stale");
    await verifyBackup(cfg,plan.backup.directory,database,plan.backup.manifestHash,signal);const isolated=await sealed(cfg,record);
    if(plan.action==="retire"){
        const current=selectNamespaceRetirement(inventory,inspectNamespaceProtection(cfg,inventory),plan.policy,new Date().toISOString(),plan.selection.targets.map(row=>row.namespace));
        if(current.inventoryHash!==plan.selection.inventoryHash||current.retainedHash!==plan.selection.retainedHash||JSON.stringify(current.targets)!==JSON.stringify(plan.selection.targets))throw new Error("namespace-plan-selection-stale");
    }else{
        if(inventory.namespaces.some(row=>plan.selection.targets.some(target=>target.namespace===row.namespace)))throw new Error("namespace-restore-target-conflict");
        const previous=readNamespaceOperation(cfg.output,plan.previousOperationId),receipt=readNamespaceJson(cfg.output,`${namespaceOperationDirectory(plan.previousOperationId)}/result.json`,16000000);
        if(previous?.latest?.stage!=="committed"||previous.record.plan.action!=="retire"||receipt.hash!==plan.previousResultHash)throw new Error("namespace-restore-origin-stale");
    }
    if(materialGuard(cfg,plan.id)!==plan.guardHash)throw new Error("namespace-plan-retained-material-stale");
    return{inventory,database,isolated};
}

/** 导出隔离是单独准备动作；本函数再次核当前资格和完整备份后才登记原生副本、保存未批准计划。 */
export async function planNamespaceRetirement(cfg:ProjectConfig,input:{backup:string;isolation:string;expectedHash:string;policy:unknown}){
    const settings=authorize(cfg);
    if(!input||Object.keys(input).sort().join(",")!=="backup,expectedHash,isolation,policy"||!digest(input.expectedHash))throw new Error("namespace-plan-input");
    const policy=parseNamespaceRetentionPolicy(input.policy);
    return inNamespaceMaintenance(cfg,async()=>{
        const inventory=await inspectNativeNamespaces(cfg),database=namespaceInventorySnapshot(inventory,cfg),projectId=inventory.projectId,proof=inspectNamespaceProtection(cfg,inventory);
        await inspectNamespaceIsolation(input.isolation,input.expectedHash);const selected=parseNamespaceSelection(readNamespaceJson(path.resolve(input.isolation),"selection.json",4000000).value);
        const qualified=selectNamespaceRetirement(inventory,proof,policy,new Date().toISOString(),selected.targets.map(row=>row.namespace));
        if(!qualified.targets.length||qualified.inventoryHash!==selected.inventoryHash||JSON.stringify(qualified.targets)!==JSON.stringify(selected.targets)||qualified.policyHash!==selected.policyHash||qualified.retainedHash!==selected.retainedHash)throw new Error("namespace-plan-isolation-stale");
        const backup=await verifyBackup(cfg,input.backup,database),id=randomUUID().replaceAll("-","");space(cfg);
        const registered=await registerNamespaceIsolation(cfg,input.isolation,input.expectedHash,id);
        const plan={version:1,kind:"namespace-maintenance-plan",action:"retire",id,projectId,createdAt:new Date().toISOString(),protocolHash:backupProtocolHash(),configHash:hash(JSON.stringify(cfg)),identityHash:identity(cfg),
            guardHash:materialGuard(cfg,id),database,databaseHash:hash(JSON.stringify(database)),currentNamespace:proof.current.namespace,backup,
            isolation:{directory:registered.directory,manifestHash:registered.registration.manifestHash,databaseHash:registered.registration.files.find(file=>file.path.endsWith("/isolation.sqlite"))!.sha256},selection:selected,policy,protectionHash:selected.protectionHash,effects};
        const record=parseNamespaceMaintenanceRecord({version:1,plan,planHash:hash(JSON.stringify(plan)),reviews:[]});writeStorageRecord(cfg.output,namespacePlanPath(id),record,settings.maxPlanBytes);return record;
    });
}

/** 恢复有新的基线、完整备份、计划ID与批准，不能借原退役批准覆盖后来创建的namespace。 */
export async function planNamespaceRestore(cfg:ProjectConfig,input:{operationId:string;expectedHash:string;backup:string}){
    const settings=authorize(cfg);namespaceOperationDirectory(input.operationId);
    if(Object.keys(input).sort().join(",")!=="backup,expectedHash,operationId"||!digest(input.expectedHash))throw new Error("namespace-restore-plan-input");
    return inNamespaceMaintenance(cfg,async()=>{
        const prior=readNamespaceOperation(cfg.output,input.operationId);
        if(!prior||prior.latest?.stage!=="committed"||prior.record.plan.action!=="retire"||readNamespaceJson(cfg.output,`${namespaceOperationDirectory(input.operationId)}/result.json`,16000000).hash!==input.expectedHash)throw new Error("namespace-restore-committed-origin-required");
        const isolated=await sealed(cfg,prior.record),inventory=await inspectNativeNamespaces(cfg),database=namespaceInventorySnapshot(inventory,cfg);
        if(inventory.namespaces.some(row=>prior.record.plan.selection.targets.some(target=>target.namespace===row.namespace)))throw new Error("namespace-restore-target-conflict");
        const backup=await verifyBackup(cfg,input.backup,database),id=randomUUID().replaceAll("-","");space(cfg);
        const plan={version:1,kind:"namespace-maintenance-plan",action:"restore",id,projectId:inventory.projectId,createdAt:new Date().toISOString(),protocolHash:backupProtocolHash(),configHash:hash(JSON.stringify(cfg)),identityHash:identity(cfg),
            guardHash:materialGuard(cfg,id),database,databaseHash:hash(JSON.stringify(database)),currentNamespace:sourceVectorIdentity(cfg,inventory.projectId).namespace,backup,
            isolation:{...prior.record.plan.isolation,directory:isolated.directory},selection:prior.record.plan.selection,previousOperationId:input.operationId,previousResultHash:input.expectedHash,effects};
        const record=parseNamespaceMaintenanceRecord({version:1,plan,planHash:hash(JSON.stringify(plan)),reviews:[]});writeStorageRecord(cfg.output,namespacePlanPath(id),record,settings.maxPlanBytes);return record;
    });
}

/**
 * 人审记录不能来自执行器自动补造。accept 必须重新核当前资格；reject 保存明确驳回理由。
 * 开始执行后计划审核被冻结，避免执行期间把当前批准替换成另一份记录。
 */
export async function reviewNamespaceMaintenance(cfg:ProjectConfig,input:{id:string;expectedHash:string;decision:"accept"|"reject";note:string}){
    const settings=authorize(cfg);namespacePlanPath(input.id);
    if(Object.keys(input).sort().join(",")!=="decision,expectedHash,id,note"||!digest(input.expectedHash)||!["accept","reject"].includes(input.decision))throw new Error("namespace-review-input");
    return inNamespaceMaintenance(cfg,async()=>{
        const record=loadNamespacePlan(cfg.output,input.id);
        if(record.planHash!==input.expectedHash||fs.existsSync(safeJoin(cfg.output,namespaceOperationDirectory(input.id))))throw new Error("namespace-review-stale-or-started");
        planIdentity(cfg,record.plan);if(input.decision==="accept")await verifyCurrent(cfg,record);space(cfg);
        const updated=appendNamespaceMaintenanceReview(record,input.decision==="accept"?"approved":"rejected",input.note,new Date().toISOString());writeStorageRecord(cfg.output,namespacePlanPath(input.id),updated,settings.maxPlanBytes,true);return updated;
    });
}

/** 普通状态只读文件，不取得SQLite写连接。可观察结果必须显式调用observe，不自动回放执行。 */
export function statusNamespaceMaintenance(cfg:ProjectConfig,id:string){
    validateOutput(cfg.root,cfg.output);const record=loadNamespacePlan(cfg.output,id);
    if(record.plan.projectId!==backupIdentity(cfg.output))throw new Error("namespace-status-project");const op=readNamespaceOperation(cfg.output,id);
    return{status:op?.state??"not-started",operationId:id,action:record.plan.action,planHash:record.planHash,result:op?.result??null,
        resultHash:op?.result?readNamespaceJson(cfg.output,`${namespaceOperationDirectory(id)}/result.json`,16000000).hash:null,execution:"read-only-no-replay"};
}

/** 固定worker结果独立校验，并以新原生库存重读实际提交内容，不能以正常退出当作所有后置条件成立。 */
function validateWorkerResult(raw:unknown,record:NamespaceMaintenanceRecord,before:ReturnType<typeof describeNamespaceInventory>,after:ReturnType<typeof describeNamespaceInventory>){
    if(!raw||typeof raw!=="object"||Array.isArray(raw))throw new Error("namespace-worker-result-shape");const result=raw as Record<string,unknown>,plan=record.plan;
    const fields=["version","kind","operationId","projectId","selectionHash","beforeInventoryHash","afterInventoryHash","retainedHash","physicalFreedBytes","after","files",...(plan.action==="retire"?["retiredNamespaces","deletedRows"]:["restoredNamespaces","insertedRows"])];
    if(Object.keys(result).sort().join(",")!==fields.sort().join(",")||result.version!==1||result.kind!==(plan.action==="retire"?"namespace-retirement-result":"namespace-restore-result")||result.operationId!==plan.id||result.projectId!==plan.projectId||result.selectionHash!==plan.selection.selectionHash||result.beforeInventoryHash!==before.inventoryHash||result.afterInventoryHash!==after.inventoryHash||result.retainedHash!==plan.selection.retainedHash||result.physicalFreedBytes!==null||JSON.stringify(result.after)!==JSON.stringify(after)||
        result[plan.action==="retire"?"deletedRows":"insertedRows"]!==plan.selection.targetRows||JSON.stringify(result[plan.action==="retire"?"retiredNamespaces":"restoredNamespaces"])!==JSON.stringify(plan.selection.targets.map(row=>row.namespace)))throw new Error("namespace-worker-result-binding");
    const targets=new Set(plan.selection.targets.map(row=>row.namespace));
    if(plan.action==="retire"?after.namespaces.some(row=>targets.has(row.namespace))||JSON.stringify(after.namespaces)!==JSON.stringify(before.namespaces.filter(row=>!targets.has(row.namespace))):JSON.stringify(after.namespaces.filter(row=>targets.has(row.namespace)))!==JSON.stringify(plan.selection.targets)||JSON.stringify(after.namespaces.filter(row=>!targets.has(row.namespace)))!==JSON.stringify(before.namespaces))throw new Error("namespace-worker-postcondition");
}

/**
 * 这是唯一公开的退役/恢复执行入口。锁窗口覆盖许可、验证、写意图、worker 与回执保存。
 * await worker 失败不能推导“事务未提交”，所以已有操作始终只读返回，不发起第二次写请求。
 * physicalFreedBytes=null 明确表示未测：DELETE 的逻辑行数不是操作系统实际释放的磁盘字节。
 */
export async function applyNamespaceMaintenance(cfg:ProjectConfig,input:NamespaceApplyInput,hooks:NamespaceMaintenanceHooks={}){
    const settings=authorize(cfg);namespacePlanPath(input.id);
    if(Object.keys(input).sort().join(",")!=="approvalHash,expectedHash,id,operationId"||input.operationId!==input.id||!digest(input.expectedHash)||!digest(input.approvalHash))throw new Error("namespace-apply-input");
    const signal=hooks.signal??taskSignal(),timeoutMs=hooks.timeoutMs??120000;signal?.throwIfAborted();if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw new Error("namespace-worker-time-budget");
    return inNamespaceMaintenance(cfg,async()=>{
        const record=loadNamespacePlan(cfg.output,input.id),plan=record.plan;
        if(record.planHash!==input.expectedHash||record.reviews.at(-1)?.decision!=="approved"||record.reviews.at(-1)?.approvalHash!==input.approvalHash)throw new Error("namespace-apply-approval");
        const prior=readNamespaceOperation(cfg.output,input.id);if(prior){if(JSON.stringify(prior.record)!==JSON.stringify(record))throw new Error("namespace-operation-rebound");return statusNamespaceMaintenance(cfg,input.id);}
        const point=(phase:Parameters<NonNullable<NamespaceMaintenanceHooks["point"]>>[0])=>{hooks.point?.(phase);signal?.throwIfAborted();};
        await verifyCurrent(cfg,record,signal);space(cfg);point("before-prepared");prepareNamespaceOperation(cfg.output,record);appendNamespaceOperation(cfg.output,plan.id,"prepared",new Date().toISOString());
        try{
            const current=await verifyCurrent(cfg,record,signal);appendNamespaceOperation(cfg.output,plan.id,"isolation-verified",new Date().toISOString());point("before-worker");
            // hook/异步等待后再次核验，事务intent落盘后才允许发送一次真实写请求。
            const fresh=await verifyCurrent(cfg,record,signal),worker="namespace-retirement-worker.js",workerHash=readCacheFile(__dirname,worker,1000000).hash;
            appendNamespaceOperation(cfg.output,plan.id,"transaction-intent",new Date().toISOString());
            // 覆盖最后一次核验与事务启动之间的竞争窗口；真实worker仍独立核文件与事务基线。
            point("after-intent");
            const scratch=fs.mkdtempSync(path.join(os.tmpdir(),"namespace-maintenance-run-"));let response;
            try{response=await runExpect(process.execPath,["--max-old-space-size=256",path.join(__dirname,worker)],[0],{cwd:scratch,env:semanticEnvironment(scratch),envMode:"replace",signal,timeoutMs,maxBuffer:16000000,maxStderrBytes:16000,strictUtf8:true,
                stdin:JSON.stringify({version:1,action:plan.action,output:cfg.output,projectId:plan.projectId,operationId:plan.id,maxBytes:settings.maxDatabaseBytes,selection:plan.selection,expected:fresh.database,isolationDirectory:current.isolated.directory,isolationManifestHash:plan.isolation.manifestHash})});}finally{try{fs.rmdirSync(scratch);}catch{/* 失败材料保留。 */}}
            point("after-worker");const after=await inspectNativeNamespaces(cfg,{signal});validateWorkerResult(JSON.parse(response.stdout),record,fresh.inventory,after);
            if(readCacheFile(__dirname,worker,1000000).hash!==workerHash)throw new Error("namespace-worker-changed");planIdentity(cfg,plan);
            await sealed(cfg,record);loadCompleteBackup(plan.backup.directory,plan.backup.manifestHash);
            if(materialGuard(cfg,plan.id)!==plan.guardHash||JSON.stringify(loadNamespacePlan(cfg.output,plan.id))!==JSON.stringify(record))throw new Error("namespace-publish-material-changed");
            const receipt={version:1,kind:"namespace-maintenance-receipt",action:plan.action,operationId:plan.id,planHash:record.planHash,selectionHash:plan.selection.selectionHash,isolationManifestHash:plan.isolation.manifestHash,
                beforeInventoryHash:fresh.inventory.inventoryHash,afterInventoryHash:after.inventoryHash,rows:plan.selection.targetRows,physicalFreedBytes:null};
            writeStorageRecord(cfg.output,`${namespaceOperationDirectory(plan.id)}/result.json`,receipt,settings.maxPlanBytes);point("after-result");
            appendNamespaceOperation(cfg.output,plan.id,"committed",new Date().toISOString(),readNamespaceJson(cfg.output,`${namespaceOperationDirectory(plan.id)}/result.json`,settings.maxPlanBytes).hash);
        }catch(error){
            const state=readNamespaceOperation(cfg.output,plan.id);if(state&&state.journals.length<4&&!state.result)try{appendNamespaceOperation(cfg.output,plan.id,signal?.aborted||error instanceof ExecError&&error.reason==="timeout"?"interrupted":"failed",new Date().toISOString());}catch{/* 日志无法写入时保留prepared/intent，不补造成功。 */}throw error;
        }
        return statusNamespaceMaintenance(cfg,plan.id);
    });
}

/** 提交后结果未知仅观察，不更改原日志或重发SQL。恢复观察同时核对原基线与隔离目标集合。 */
export async function observeNamespaceMaintenance(cfg:ProjectConfig,id:string){
    return inNamespaceMaintenance(cfg,async()=>{
        const record=loadNamespacePlan(cfg.output,id),plan=record.plan,op=readNamespaceOperation(cfg.output,id);if(plan.projectId!==backupIdentity(cfg.output))throw new Error("namespace-observe-project");
        if(!op)return{status:"not-started",operationId:id,execution:"read-only-no-replay"};
        const current=await inspectNativeNamespaces(cfg);
        const observed=plan.action==="retire"?observeNamespaceRetirement(cfg,current,plan.selection):{state:current.database.contentHash===plan.database.contentHash&&current.database.metadataHash===plan.database.metadataHash?"not-restored":
            current.inventoryHash===plan.selection.inventoryHash?"restored-original-inventory-observed":"conflict-or-unproven",inventoryHash:current.inventoryHash};
        return{operationId:id,action:plan.action,recordedStatus:op.state,observation:observed,execution:"read-only-no-replay"};
    });
}
