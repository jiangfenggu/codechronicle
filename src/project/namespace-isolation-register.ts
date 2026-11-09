/**
 * 已验证外部隔离包登记为原生保留证据，供后续退役计划和完整备份引用。
 * 先复制四个固定普通文件、再重验、最后发布登记记录；失败现场保留，不认领半成品。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { inspectNamespaceIsolation } from "./namespace-isolation";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { backupIdentity } from "./project-backup-snapshot";
import { BackupBudget, transferBackupFile } from "./project-backup-files";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { hash, safeJoin, isWithin } from "./paths";
import { writeStorageRecord } from "./storage-maintenance-store";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import type { ProjectConfig } from "./types";

export interface NamespaceIsolationRegistration {
    version: 1;
    kind: "namespace-isolation-registration";
    id: string;
    projectId: string;
    manifestHash: string;
    selectionHash: string;
    createdAt: string;
    files: { path: string; sha256: string; bytes: number }[];
    registrationHash: string;
}
const names=["selection.json","result.json","isolation.sqlite","manifest.json"] as const;
export function namespaceIsolationDirectory(id:string){if(!/^[a-f0-9]{32}$/.test(id))throw new Error("namespace-isolation-registration-id");return`maintenance/namespace-isolations/${id}`;}
export function namespaceIsolationRecord(id:string){namespaceIsolationDirectory(id);return`maintenance/namespace-isolation-records/${id}.json`;}
export function parseNamespaceIsolationRegistration(raw:unknown):NamespaceIsolationRegistration{
    if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).sort().join(",")!=="createdAt,files,id,kind,manifestHash,projectId,registrationHash,selectionHash,version")throw new Error("namespace-isolation-registration-shape");
    const value=raw as NamespaceIsolationRegistration,digest=(v:unknown)=>typeof v==="string"&&/^[a-f0-9]{64}$/.test(v);
    const relative=namespaceIsolationDirectory(value.id),{registrationHash,...body}=value;
    if(value.version!==1||value.kind!=="namespace-isolation-registration"||typeof value.projectId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId)||
        ![value.manifestHash,value.selectionHash,registrationHash].every(digest)||typeof value.createdAt!=="string"||!Number.isFinite(Date.parse(value.createdAt))||!Array.isArray(value.files)||value.files.length!==4||hash(JSON.stringify(body))!==registrationHash)throw new Error("namespace-isolation-registration-binding");
    let bytes=0;
    value.files.forEach((file,i)=>{if(!file||Object.keys(file).sort().join(",")!=="bytes,path,sha256"||file.path!==`${relative}/${names[i]}`||!digest(file.sha256)||!Number.isSafeInteger(file.bytes)||file.bytes<1||(bytes+=file.bytes)>2048000000)throw new Error("namespace-isolation-registration-files");});
    if(value.files[3]!.sha256!==value.manifestHash)throw new Error("namespace-isolation-registration-manifest");return value;
}

/** 返回的是已登记副本身份；外部包后续移动不影响原生备份，登记目录不可覆盖。 */
export async function registerNamespaceIsolation(cfg:ProjectConfig,directory:string,expectedHash:string,id:string){
    return inNamespaceMaintenance(cfg,async()=>{
        const source=path.resolve(directory),relative=namespaceIsolationDirectory(id),target=safeJoin(cfg.output,relative);
        assertCacheRoot(source);if([cfg.root,cfg.output].some(root=>isWithin(root,source)||isWithin(source,root))||fs.existsSync(target)||fs.existsSync(safeJoin(cfg.output,namespaceIsolationRecord(id))))throw new Error("namespace-isolation-registration-boundary");
        const checked=await inspectNamespaceIsolation(source,expectedHash),projectId=backupIdentity(cfg.output);
        const selection=parseNamespaceSelection(JSON.parse(readCacheFile(source,"selection.json",4000000).bytes.toString("utf8")));
        if(selection.projectId!==projectId||selection.selectionHash!==checked.selectionHash)throw new Error("namespace-isolation-registration-project");
        fs.mkdirSync(path.dirname(target),{recursive:true});assertCacheRoot(target);fs.mkdirSync(target);
        const budget=new BackupBudget(),files=[];
        for(const name of names){const file=transferBackupFile(source,name,budget,target);files.push({path:`${relative}/${name}`,sha256:file.sha256,bytes:file.bytes});}
        await inspectNamespaceIsolation(target,expectedHash);await inspectNamespaceIsolation(source,expectedHash);
        const body={version:1 as const,kind:"namespace-isolation-registration" as const,id,projectId,manifestHash:expectedHash,selectionHash:checked.selectionHash,createdAt:new Date().toISOString(),files};
        const record=parseNamespaceIsolationRegistration({...body,registrationHash:hash(JSON.stringify(body))});
        writeStorageRecord(cfg.output,namespaceIsolationRecord(id),record,1000000);
        return{directory:target,registration:record,execution:"registered-isolation-only-not-retired"};
    });
}
