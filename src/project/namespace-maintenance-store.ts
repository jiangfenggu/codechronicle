/**
 * namespace操作的持久记录边界。日志描述已发生的事实，不能代替应用层当前性/人审核验。
 * 本模块从不调用SQLite或重放事务。成功回执与提交后只读观察是不同状态，不混写。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { hash, safeJoin } from "./paths";
import { readCacheFile } from "./cache-storage";
import { parseContractJson } from "./contract-json-source";
import { writeStorageRecord } from "./storage-maintenance-store";
import { parseNamespaceMaintenanceRecord } from "./namespace-maintenance-plan";
import { inspectNamespaceIsolation } from "./namespace-isolation";
import { namespaceIsolationDirectory, namespaceIsolationRecord, parseNamespaceIsolationRegistration } from "./namespace-isolation-register";
import type { NamespaceMaintenanceRecord } from "./namespace-maintenance-plan";
import { listStorageMetadata, readStorageMetadata, type StorageMetadataObserver } from "./storage-metadata-read";

export type NamespaceOperationStage = "prepared" | "isolation-verified" | "transaction-intent" | "committed" | "failed" | "interrupted";
export interface NamespaceOperationEntry {
    version: 1;
    kind: "namespace-maintenance-journal";
    operationId: string;
    action: "retire" | "restore";
    revision: number;
    planHash: string;
    approvalHash: string;
    stage: NamespaceOperationStage;
    recordedAt: string;
    previousHash: string | null;
    /** 只有实际worker已完成且调用者复核后的回执摘要；无回执一律null。 */
    resultHash: string | null;
    error: "worker-failed" | "cancelled-or-timeout" | null;
    journalHash: string;
}
const digest=(v:unknown):v is string=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
const date=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v)&&Number.isFinite(Date.parse(v))&&new Date(v).toISOString()===v;
const exact=(v:unknown,keys:string):v is Record<string,unknown>=>!!v&&typeof v==="object"&&!Array.isArray(v)&&Object.keys(v).sort().join(",")===keys;
export const namespaceOperationDirectory=(id:string)=>{if(!/^[a-f0-9]{32}$/.test(id))throw new Error("namespace-operation-id");return`maintenance/namespace-operations/${id}`;};
export const namespacePlanPath=(id:string)=>{namespaceOperationDirectory(id);return`maintenance/namespace-plans/${id}.json`;};

/** 固定递增状态，不存在自动retry转移；结果未知只能另行观察，不能补一条伪committed。 */
function canFollow(previous:NamespaceOperationStage|null,next:NamespaceOperationStage):boolean{
    if(previous===null)return next==="prepared";
    if(["committed","failed","interrupted"].includes(previous))return false;
    if(next==="failed"||next==="interrupted")return true;
    return previous==="prepared"&&next==="isolation-verified"||previous==="isolation-verified"&&next==="transaction-intent"||previous==="transaction-intent"&&next==="committed";
}
export function parseNamespaceOperationEntry(raw:unknown,record:NamespaceMaintenanceRecord,previous:NamespaceOperationEntry|null):NamespaceOperationEntry{
    if(!exact(raw,"action,approvalHash,error,journalHash,kind,operationId,planHash,previousHash,recordedAt,resultHash,revision,stage,version"))throw new Error("namespace-journal-shape");
    const value=raw as unknown as NamespaceOperationEntry,lastReview=record.reviews.at(-1);
    if(value.version!==1||value.kind!=="namespace-maintenance-journal"||value.operationId!==record.plan.id||value.action!==record.plan.action||value.planHash!==record.planHash||lastReview?.decision!=="approved"||value.approvalHash!==lastReview.approvalHash||
        value.revision!==(previous?.revision??0)+1||value.previousHash!==(previous?.journalHash??null)||!date(value.recordedAt)||value.recordedAt<(previous?.recordedAt??lastReview.reviewedAt)||!canFollow(previous?.stage??null,value.stage))throw new Error("namespace-journal-transition-or-binding");
    if(value.stage==="committed"?!digest(value.resultHash)||value.error!==null:value.resultHash!==null)throw new Error("namespace-journal-result");
    if(value.stage==="failed"?value.error!=="worker-failed":value.stage==="interrupted"?value.error!=="cancelled-or-timeout":value.error!==null)throw new Error("namespace-journal-error");
    const {journalHash,...body}=value;if(hash(JSON.stringify(body))!==journalHash)throw new Error("namespace-journal-hash");return value;
}
export function readNamespaceJson(root:string,relative:string,limit:number,charge?:(bytes:number)=>void){
    const stat=fs.lstatSync(safeJoin(root,relative));if(!stat.isFile()||stat.nlink!==1||stat.size>limit)throw new Error("namespace-record-file-or-budget");charge?.(stat.size+1);
    const body=readCacheFile(root,relative,stat.size),text=new TextDecoder("utf-8",{fatal:true}).decode(body.bytes);parseContractJson(text,500000,64);return{value:JSON.parse(text) as unknown,hash:body.hash};
}
const readJson=readNamespaceJson;

export function loadNamespacePlan(root:string,id:string,charge?:(bytes:number)=>void){
    const record=parseNamespaceMaintenanceRecord(readJson(root,namespacePlanPath(id),16000000,charge).value);
    if(record.plan.id!==id)throw new Error("namespace-plan-file-id");return record;
}
/** 归属记录固定到原生目录ID，不把计划中的旧绝对路径当成恢复后可访问的外部依据。 */
export function namespacePlanIsolation(root:string,record:NamespaceMaintenanceRecord){
    const id=record.plan.action==="retire"?record.plan.id:record.plan.previousOperationId;
    const registration=parseNamespaceIsolationRegistration(readJson(root,namespaceIsolationRecord(id),1000000).value);
    if(registration.projectId!==record.plan.projectId||registration.manifestHash!==record.plan.isolation.manifestHash||registration.selectionHash!==record.plan.selection.selectionHash||
        registration.files.find(file=>file.path.endsWith("/isolation.sqlite"))?.sha256!==record.plan.isolation.databaseHash)throw new Error("namespace-plan-isolation-binding");
    return{directory:path.join(root,namespaceIsolationDirectory(id)),registration};
}
export async function inspectPlanIsolation(root:string,record:NamespaceMaintenanceRecord){
    const isolated=namespacePlanIsolation(root,record);return inspectNamespaceIsolation(isolated.directory,record.plan.isolation.manifestHash);
}
/** 只读检查全部文件与链，缺result或多余文件拒绝；没有日志不冒称未曾发送请求。 */
export function readNamespaceOperation(root:string,operationId:string,limit=16000000,charge?:(bytes:number)=>void,observer?:StorageMetadataObserver){
    const relative=namespaceOperationDirectory(operationId),entries=listStorageMetadata(root,relative,6,observer);if(entries===null)return null;
    if(entries.some(entry=>entry.kind!=="file"))throw new Error("namespace-operation-layout");
    const names=entries.map(entry=>entry.name);
    const read=(name:string)=>readStorageMetadata(root,`${relative}/${name}`,limit,charge,observer);
    names.sort();if(!names.includes("prepared.json")||names.some(name=>name!=="prepared.json"&&name!=="result.json"&&!/^00000[1-4]\.json$/.test(name)))throw new Error("namespace-operation-layout");
    const record=parseNamespaceMaintenanceRecord(read("prepared.json").value);if(record.plan.id!==operationId||record.reviews.at(-1)?.decision!=="approved")throw new Error("namespace-operation-approval");
    const journals:NamespaceOperationEntry[]=[];
    for(const name of names.filter(n=>/^000/.test(n))){if(name!==`${String(journals.length+1).padStart(6,"0")}.json`)throw new Error("namespace-operation-missing-journal");journals.push(parseNamespaceOperationEntry(read(name).value,record,journals.at(-1)??null));}
    const result=names.includes("result.json")?read("result.json"):null,last=journals.at(-1);
    if(last?.stage==="committed"&&(!result||result.hash!==last.resultHash))throw new Error("namespace-committed-result-missing");
    if(result){
        if(!exact(result.value,"action,afterInventoryHash,beforeInventoryHash,isolationManifestHash,kind,operationId,physicalFreedBytes,planHash,rows,selectionHash,version")||result.value.version!==1||result.value.kind!=="namespace-maintenance-receipt"||result.value.action!==record.plan.action||result.value.operationId!==operationId||result.value.planHash!==record.planHash||
            result.value.selectionHash!==record.plan.selection.selectionHash||result.value.isolationManifestHash!==record.plan.isolation.manifestHash||result.value.physicalFreedBytes!==null||result.value.rows!==record.plan.selection.targetRows||![result.value.beforeInventoryHash,result.value.afterInventoryHash].every(digest))throw new Error("namespace-receipt-binding");
        if(!last||!["transaction-intent","committed","interrupted","failed"].includes(last.stage))throw new Error("namespace-result-without-intent");
    }
    return{record,journals,result:result?.value??null,latest:last??null,state:last?.stage??"prepared-without-journal",execution:"read-only-no-transaction-replay"};
}

/** 上层持锁且完成原生许可校验后调用；已存在的操作只能读取，不接管部分写入目录。 */
export function prepareNamespaceOperation(root:string,raw:NamespaceMaintenanceRecord){
    const record=parseNamespaceMaintenanceRecord(raw);if(record.reviews.at(-1)?.decision!=="approved")throw new Error("namespace-operation-not-approved");
    const existing=readNamespaceOperation(root,record.plan.id);
    if(existing){if(JSON.stringify(existing.record)!==JSON.stringify(record))throw new Error("namespace-operation-rebound");return existing;}
    const relative=namespaceOperationDirectory(record.plan.id),parent=safeJoin(root,"maintenance/namespace-operations");fs.mkdirSync(parent,{recursive:true});fs.mkdirSync(safeJoin(root,relative));
    writeStorageRecord(root,`${relative}/prepared.json`,record,16000000);return readNamespaceOperation(root,record.plan.id)!;
}
/** 只追加经严格转换验证的新修订；终态后不得追加，也不从磁盘缺失猜测允许重做事务。 */
export function appendNamespaceOperation(root:string,id:string,stage:NamespaceOperationStage,recordedAt:string,resultHash:string|null=null){
    const stored=readNamespaceOperation(root,id);if(!stored)throw new Error("namespace-operation-not-prepared");const record=stored.record,previous=stored.latest;
    if(stage==="committed"&&(!stored.result||readJson(root,`${namespaceOperationDirectory(id)}/result.json`,16000000).hash!==resultHash))throw new Error("namespace-commit-receipt-not-saved");
    const body={version:1 as const,kind:"namespace-maintenance-journal" as const,operationId:id,action:record.plan.action,revision:(previous?.revision??0)+1,planHash:record.planHash,approvalHash:record.reviews.at(-1)!.approvalHash,
        stage,recordedAt,previousHash:previous?.journalHash??null,resultHash,error:stage==="failed"?"worker-failed" as const:stage==="interrupted"?"cancelled-or-timeout" as const:null};
    const journal=parseNamespaceOperationEntry({...body,journalHash:hash(JSON.stringify(body))},record,previous);
    writeStorageRecord(root,`${namespaceOperationDirectory(id)}/${String(journal.revision).padStart(6,"0")}.json`,journal,16000000);return journal;
}
