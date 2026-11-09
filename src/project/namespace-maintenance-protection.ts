/** 原生namespace隔离包的保留闭包；普通盘点/备份不执行SQLite，也不打开记录里的任意外部路径。 */
import * as fs from "node:fs";
import { safeJoin } from "./paths";
import { vectorFile } from "./vector-database-files";
import { readStorageBody, type StorageReadBudget } from "./storage-inventory";
import { parseContractJson } from "./contract-json-source";
import { parseNamespaceIsolationRegistration, namespaceIsolationRecord } from "./namespace-isolation-register";
import type { StorageFile } from "./storage-types";
import { loadNamespacePlan, namespacePlanPath, namespaceOperationDirectory, readNamespaceOperation, namespacePlanIsolation } from "./namespace-maintenance-store";

export function namespaceIsolationProtection(root:string,projectId:string,relative:string,files:StorageFile[],budget:StorageReadBudget):{path:string;expected?:string}[]|null{
    const match=/^maintenance\/(?:namespace-isolation-records\/([a-f0-9]{32})\.json|namespace-isolations\/([a-f0-9]{32})\/)/.exec(relative);if(!match)return null;
    const id=(match[1]??match[2])!,recordPath=namespaceIsolationRecord(id),byPath=new Map(files.map(file=>[file.path,file])),entry=byPath.get(recordPath);
    if(!entry||entry.links!==1)throw new Error("namespace-isolation-registration-missing");
    const bytes=readStorageBody(root,entry,budget,1000000),text=new TextDecoder("utf-8",{fatal:true}).decode(bytes);parseContractJson(text,1000,12);
    const record=parseNamespaceIsolationRegistration(JSON.parse(text));if(record.projectId!==projectId||record.id!==id)throw new Error("namespace-isolation-closure-project");
    const names:string[]=[],handle=fs.opendirSync(safeJoin(root,`maintenance/namespace-isolations/${id}`));
    try{for(let entry=handle.readSync();entry;entry=handle.readSync()){if(!entry.isFile()||names.length>=4)throw new Error("namespace-isolation-closure-layout");names.push(entry.name);}}finally{handle.closeSync();}
    if(names.sort().join(",")!=="isolation.sqlite,manifest.json,result.json,selection.json")throw new Error("namespace-isolation-closure-layout");
    for(const item of record.files){
        const file=byPath.get(item.path);if(!file||file.kind!=="file"||file.links!==1||file.bytes!==item.bytes)throw new Error("namespace-isolation-closure-file");
        let sha=file.sha256;if(sha===null){budget.charge(item.bytes+1);sha=vectorFile(root,item.path,2048000000).sha256;}if(sha!==item.sha256)throw new Error("namespace-isolation-closure-bytes");
    }
    return[{path:recordPath},...record.files.map(item=>({path:item.path,...(byPath.get(item.path)!.sha256===null?{}:{expected:item.sha256})}))];
}

/** 计划/操作只引用已登记隔离材料和精确前序操作，不读取任意backup.directory或旧绝对路径。 */
export function namespaceOperationProtection(root:string,projectId:string,relative:string,files:StorageFile[],budget:StorageReadBudget):{path:string;expected?:string}[]|null{
    const match=/^maintenance\/(?:namespace-plans\/([a-f0-9]{32})\.json|namespace-operations\/([a-f0-9]{32})\/)/.exec(relative);if(!match)return null;
    const id=(match[1]??match[2])!,record=loadNamespacePlan(root,id,n=>budget.charge(n));
    if(record.plan.projectId!==projectId)throw new Error("namespace-history-project");
    const isolated=namespacePlanIsolation(root,record),isolationId=isolated.registration.id,planPath=namespacePlanPath(id),prefix=namespaceOperationDirectory(id),byPath=new Map(files.map(f=>[f.path,f]));
    const refs:{path:string;expected?:string}[]=[{path:planPath},{path:namespaceIsolationRecord(isolationId)}];
    if(record.plan.action==="restore"){
        const previous=readNamespaceOperation(root,record.plan.previousOperationId,16000000,n=>budget.charge(n));
        const previousFile=byPath.get(`${namespaceOperationDirectory(record.plan.previousOperationId)}/result.json`);
        if(!previous||previous.record.plan.action!=="retire"||previous.latest?.stage!=="committed"||!previousFile||previousFile.sha256!==record.plan.previousResultHash||previous.record.plan.selection.selectionHash!==record.plan.selection.selectionHash)throw new Error("namespace-restore-history-unverified");
        refs.push({path:previousFile.path,expected:record.plan.previousResultHash});
    }
    if(byPath.has(`${prefix}/prepared.json`)){
        const op=readNamespaceOperation(root,id,16000000,n=>budget.charge(n));
        if(!op||JSON.stringify(op.record)!==JSON.stringify(record))throw new Error("namespace-operation-plan-mismatch");
        for(const file of files.filter(f=>f.kind==="file"&&f.path.startsWith(prefix+"/")))refs.push({path:file.path});
    }else if(match[2])throw new Error("namespace-operation-prepared-missing");
    return refs;
}
