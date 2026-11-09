/** 只读原库→新隔离库的固定worker。仅在独立候选库移除非目标行，不删除原namespace。 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync, backup } from "node:sqlite";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import { prepareVectorRead, vectorFiles, sameVectorFiles, vectorFile } from "./vector-database-files";
import { backupIdentity } from "./project-backup-snapshot";
import { assertCacheRoot } from "./cache-storage";
import { isWithin, hash } from "./paths";
import { parseContractJson } from "./contract-json-source";
import type { NamespaceRetirementSelection } from "./namespace-retirement-selection";
import { parseNamespaceSelection } from "./namespace-retirement-selection";

async function main() {
    const chunks:Buffer[]=[];let bytes=0;
    for await(const raw of process.stdin){const part=Buffer.from(raw);if((bytes+=part.length)>4000000)throw new Error("namespace-isolation-input-budget");chunks.push(part);}
    const text=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));parseContractJson(text,200000,32);
    const input=JSON.parse(text) as {version:number;action:"create"|"inspect";output?:string;destination:string;maxBytes:number;selection:NamespaceRetirementSelection};
    if(!input||Object.keys(input).sort().join(",")!==(input.action==="create"?"action,destination,maxBytes,output,selection,version":"action,destination,maxBytes,selection,version")||input.version!==1||!["create","inspect"].includes(input.action)||typeof input.destination!=="string"||!path.isAbsolute(input.destination)||
        !Number.isSafeInteger(input.maxBytes)||input.maxBytes<1||input.maxBytes>2048000000)throw new Error("namespace-isolation-input");
    assertCacheRoot(input.destination);
    const selection=parseNamespaceSelection(input.selection);
    if(!selection||selection.version!==1||selection.kind!=="namespace-retirement-selection"||!Array.isArray(selection.targets)||!selection.targets.length||selection.targets.length>1000)throw new Error("namespace-isolation-selection");
    const {selectionHash,...selectionBody}=selection;if(hash(JSON.stringify(selectionBody))!==selectionHash)throw new Error("namespace-isolation-binding");
    const limits={maxRows:1000000,maxVectorBytes:input.maxBytes,maxNamespaces:10000};
    if(input.action==="inspect"){
        const identity=vectorFile(input.destination,"isolation.sqlite",input.maxBytes);
        for(const suffix of ["-wal","-shm","-journal"])if(fs.existsSync(path.join(input.destination,"isolation.sqlite"+suffix)))throw new Error("namespace-isolation-unsealed-sidecar");
        const db=new DatabaseSync(path.join(input.destination,"isolation.sqlite"),{readOnly:true,allowExtension:false});
        let inventory:ReturnType<typeof describeNamespaceInventory>;
        try{db.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;BEGIN;");try{inventory=describeNamespaceInventory(db,selection.projectId,limits);}finally{db.exec("ROLLBACK");}}finally{db.close();}
        if(JSON.stringify(inventory!.namespaces)!==JSON.stringify(selection.targets)||inventory!.rows!==selection.targetRows||inventory!.vectorBytes!==selection.targetVectorBytes||JSON.stringify(vectorFile(input.destination,"isolation.sqlite",input.maxBytes))!==JSON.stringify(identity))throw new Error("namespace-isolation-inspection-mismatch");
        process.stdout.write(JSON.stringify({version:1,kind:"namespace-isolation-inspection",selectionHash,identity,inventory:inventory!})+"\n");return;
    }
    if(typeof input.output!=="string"||!path.isAbsolute(input.output)||isWithin(input.output,input.destination)||isWithin(input.destination,input.output))throw new Error("namespace-isolation-source-boundary");
    assertCacheRoot(input.output);
    if(backupIdentity(input.output)!==selection.projectId)throw new Error("namespace-isolation-binding");
    const target=path.join(input.destination,"isolation.sqlite"),working=path.join(process.cwd(),"isolation-working.sqlite");if(fs.existsSync(target)||fs.existsSync(working))throw new Error("namespace-isolation-target-exists");
    const prepared=prepareVectorRead(input.output,process.cwd(),input.maxBytes),source=new DatabaseSync(prepared.file,{readOnly:!prepared.copied,allowExtension:false});
    try{
        if(prepared.copied)source.prepare("PRAGMA journal_mode=DELETE").get();
        source.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;PRAGMA busy_timeout=1000;BEGIN;");
        try{
            const current=describeNamespaceInventory(source,selection.projectId,limits);
            if(current.inventoryHash!==selection.inventoryHash||selection.targets.some(row=>row.ownership!=="managed"||!current.namespaces.some(item=>JSON.stringify(item)===JSON.stringify(row)))||new Set(selection.targets.map(row=>row.namespace)).size!==selection.targets.length)throw new Error("namespace-isolation-source-stale");
            await backup(source,working,{rate:64});
        }finally{source.exec("ROLLBACK");}
    }finally{source.close();if(prepared.copied)fs.unlinkSync(prepared.file);}
    if(!sameVectorFiles(prepared.files,vectorFiles(input.output,input.maxBytes)))throw new Error("namespace-isolation-source-drift");
    const db=new DatabaseSync(working,{allowExtension:false});let inventory:ReturnType<typeof describeNamespaceInventory>;
    try{
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA journal_mode=DELETE; BEGIN IMMEDIATE; CREATE TEMP TABLE wanted(namespace TEXT NOT NULL PRIMARY KEY);");
        try{
            const insert=db.prepare("INSERT INTO wanted VALUES(?)");for(const row of selection.targets)insert.run(row.namespace);
            // 这里只裁剪本次新建隔离库，原连接已经关闭且从未执行DELETE。
            db.exec("DELETE FROM vectors WHERE namespace NOT IN(SELECT namespace FROM wanted);DELETE FROM namespaces WHERE namespace NOT IN(SELECT namespace FROM wanted);");
            inventory=describeNamespaceInventory(db,selection.projectId,limits);
            if(JSON.stringify(inventory.namespaces)!==JSON.stringify(selection.targets)||inventory.rows!==selection.targetRows||inventory.vectorBytes!==selection.targetVectorBytes)throw new Error("namespace-isolation-target-data");
            db.exec("COMMIT;");
        }catch(error){db.exec("ROLLBACK;");throw error;}
        // DELETE后的空闲页可能仍带非目标向量原字节；只把VACUUM产生的紧凑隔离库发布到新目录。
        db.prepare("VACUUM INTO ?").run(target);
    }finally{db.close();}
    const check=new DatabaseSync(target,{readOnly:true,allowExtension:false});
    try{check.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;");const observed=describeNamespaceInventory(check,selection.projectId,limits);if(observed.inventoryHash!==inventory!.inventoryHash)throw new Error("namespace-isolation-final-content");}
    finally{check.close();}
    if(fs.existsSync(target+"-wal")||fs.existsSync(target+"-shm")||fs.existsSync(target+"-journal"))throw new Error("namespace-isolation-sidecar");
    const fd=fs.openSync(target,"r+");try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    const identity=vectorFile(input.destination,"isolation.sqlite",input.maxBytes);
    if(!sameVectorFiles(prepared.files,vectorFiles(input.output,input.maxBytes)))throw new Error("namespace-isolation-final-drift");
    fs.unlinkSync(working); // 仅成功后删除本次明确的普通工作副本；失败材料保留。
    process.stdout.write(JSON.stringify({version:1,kind:"namespace-isolation-result",selectionHash,path:"isolation.sqlite",identity,inventory:inventory!,sourceUnchanged:true})+"\n");
}
if(require.main===module)main().catch(()=>{process.stderr.write("命名空间隔离候选未完成：固定来源、选择、预算或目标校验未通过。原库未退役，现场保留。\n");process.exitCode=2;});
