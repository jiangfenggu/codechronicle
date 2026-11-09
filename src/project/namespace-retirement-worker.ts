/**
 * 固定namespace事务worker。仅执行已绑定选择/隔离包的精确集合，不接收SQL或任意WHERE条件。
 * 这里是应用层审核之后的内部执行边界；调用前必须保存durable intent，超时后不得自动再发相同DELETE。
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { retireNamespaceTransaction } from "./namespace-retirement-transaction";
import { restoreNamespaceTransaction } from "./namespace-restore-transaction";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import { parseContractJson } from "./contract-json-source";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { safeJoin, isWithin } from "./paths";
import { backupIdentity } from "./project-backup-snapshot";
import { assertVectorFileBoundaries, vectorFiles, sameVectorFiles, vectorFile } from "./vector-database-files";
import { parseVectorSnapshot } from "./storage-maintenance-validation";

const exact=(raw:unknown,keys:string):raw is Record<string,unknown>=>!!raw&&typeof raw==="object"&&!Array.isArray(raw)&&Object.keys(raw).sort().join(",")===keys;
const digest=(raw:unknown):raw is string=>typeof raw==="string"&&/^[a-f0-9]{64}$/.test(raw);
function readJson(root:string,name:string,max:number){
    const stat=fs.lstatSync(safeJoin(root,name));if(!stat.isFile()||stat.nlink!==1)throw new Error("namespace-retirement-artifact-identity");
    const result=readCacheFile(root,name,max),text=new TextDecoder("utf-8",{fatal:true}).decode(result.bytes);parseContractJson(text,1000000,64);
    return{hash:result.hash,value:JSON.parse(text) as unknown};
}
async function main(){
    const chunks:Buffer[]=[];let length=0;
    for await(const chunk of process.stdin){const part=Buffer.from(chunk);if((length+=part.length)>8000000)throw new Error("namespace-retirement-input-budget");chunks.push(part);}
    const text=new TextDecoder("utf-8",{fatal:true}).decode(Buffer.concat(chunks));parseContractJson(text,400000,64);
    const value:unknown=JSON.parse(text);
    if(!exact(value,"action,expected,isolationDirectory,isolationManifestHash,maxBytes,operationId,output,projectId,selection,version")||value.version!==1||!["retire","restore"].includes(String(value.action))||
        typeof value.output!=="string"||!path.isAbsolute(value.output)||typeof value.isolationDirectory!=="string"||!path.isAbsolute(value.isolationDirectory)||!digest(value.isolationManifestHash)||
        typeof value.operationId!=="string"||!/^[a-f0-9]{32}$/.test(value.operationId)||typeof value.projectId!=="string"||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(value.projectId)||
        !Number.isSafeInteger(value.maxBytes)||Number(value.maxBytes)<1||Number(value.maxBytes)>2048000000)throw new Error("namespace-retirement-input");
    const output=value.output,isolation=value.isolationDirectory,maxBytes=Number(value.maxBytes),selection=parseNamespaceSelection(value.selection),expected=parseVectorSnapshot(value.expected);
    const relativeIsolation=path.relative(output,isolation).replace(/\\/g,"/"),registered=/^maintenance\/namespace-isolations\/[a-f0-9]{32}$/.test(relativeIsolation);
    if(expected.userVersion!==2||selection.projectId!==value.projectId||!selection.targets.length||isWithin(isolation,output)||isWithin(output,isolation)&&!registered)throw new Error("namespace-retirement-scope");
    assertCacheRoot(output);assertCacheRoot(isolation);assertVectorFileBoundaries(output);
    if(backupIdentity(output)!==value.projectId||!sameVectorFiles(vectorFiles(output,maxBytes),expected))throw new Error("namespace-retirement-source-stale");
    const manifest=readJson(isolation,"manifest.json",16000),sealedSelection=readJson(isolation,"selection.json",4000000),sealedResult=readJson(isolation,"result.json",16000000);
    const m=manifest.value,r=sealedResult.value;
    if(manifest.hash!==value.isolationManifestHash||!exact(m,"database,execution,kind,projectId,resultHash,selectionHash,version")||m.version!==1||m.kind!=="namespace-isolation-manifest"||m.projectId!==value.projectId||m.selectionHash!==selection.selectionHash||
        m.execution!=="isolated-copy-only-original-not-retired"||m.resultHash!==sealedResult.hash||JSON.stringify(parseNamespaceSelection(sealedSelection.value))!==JSON.stringify(selection)||
        !exact(r,"identity,inventory,kind,path,selectionHash,sourceUnchanged,version")||r.version!==1||r.kind!=="namespace-isolation-result"||r.selectionHash!==selection.selectionHash||r.path!=="isolation.sqlite"||r.sourceUnchanged!==true)throw new Error("namespace-retirement-isolation-chain");
    const identity=vectorFile(isolation,"isolation.sqlite",maxBytes);
    if(!exact(m.database,"bytes,device,inode,mtimeNs,nlink,sha256")||m.database.sha256!==identity.sha256||m.database.bytes!==identity.bytes||JSON.stringify(m.database)!==JSON.stringify(r.identity))throw new Error("namespace-retirement-isolation-bytes");
    for(const suffix of ["-wal","-shm","-journal"])if(fs.existsSync(path.join(isolation,"isolation.sqlite"+suffix)))throw new Error("namespace-retirement-isolation-active");
    const limits={maxRows:1000000,maxNamespaces:10000,maxVectorBytes:maxBytes};
    const copy=new DatabaseSync(path.join(isolation,"isolation.sqlite"),{readOnly:true,allowExtension:false});
    try{copy.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;BEGIN;");try{
        const inventory=describeNamespaceInventory(copy,selection.projectId,limits);
        if(JSON.stringify(inventory.namespaces)!==JSON.stringify(selection.targets)||inventory.rows!==selection.targetRows||inventory.vectorBytes!==selection.targetVectorBytes)throw new Error("namespace-retirement-isolation-content");
    }finally{copy.exec("ROLLBACK");}}finally{copy.close();}
    const beforeFiles=vectorFiles(output,maxBytes);
    if(!sameVectorFiles(beforeFiles,expected))throw new Error("namespace-retirement-before-transaction-stale");
    const db=new DatabaseSync(safeJoin(output,"rag/vectors.sqlite"),{allowExtension:false});
    let before:ReturnType<typeof describeNamespaceInventory>,after:ReturnType<typeof describeNamespaceInventory>,deletedRows=0;
    try{
        db.exec("PRAGMA trusted_schema=OFF;PRAGMA busy_timeout=1000;");
        if(db.prepare("PRAGMA journal_mode").get()?.journal_mode!=="wal")throw new Error("namespace-retirement-requires-wal");
        const verifyIsolation=()=>{
            if(vectorFile(isolation,"isolation.sqlite",maxBytes).sha256!==identity.sha256||readJson(isolation,"manifest.json",16000).hash!==manifest.hash)throw new Error("namespace-retirement-isolation-drift");
        };
        if(value.action==="retire"){
            const changed=retireNamespaceTransaction(db,selection,expected,maxBytes,{beforeCommit:verifyIsolation});before=changed.before;after=changed.after;deletedRows=changed.deletedRows;
        }else{
            // 新独立恢复动作只插回隔离行；内部事务拒绝同名namespace，即使其行数恰好为0。
            const source=new DatabaseSync(path.join(isolation,"isolation.sqlite"),{readOnly:true,allowExtension:false});
            try{source.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;BEGIN;");try{
                const changed=restoreNamespaceTransaction(db,source,selection,expected,maxBytes,{beforeCommit:verifyIsolation});before=changed.before;after=changed.after;deletedRows=changed.insertedRows;
            }finally{source.exec("ROLLBACK");}}finally{source.close();}
        }
    }finally{db.close();}
    // COMMIT之后stdout可能丢失。主控先写intent，后续只读重新观察精确前/后集合，不能自动重跑本worker。
    const result={version:1,kind:value.action==="retire"?"namespace-retirement-result":"namespace-restore-result",operationId:value.operationId,projectId:value.projectId,selectionHash:selection.selectionHash,
        beforeInventoryHash:before!.inventoryHash,afterInventoryHash:after!.inventoryHash,retainedHash:selection.retainedHash,
        ...(value.action==="retire"?{retiredNamespaces:selection.targets.map(row=>row.namespace),deletedRows}:{restoredNamespaces:selection.targets.map(row=>row.namespace),insertedRows:deletedRows}),
        physicalFreedBytes:null,after:after!,files:vectorFiles(output,maxBytes)};
    const resultText=JSON.stringify(result);if(Buffer.byteLength(resultText)>16000000)throw new Error("namespace-retirement-output-budget");process.stdout.write(resultText+"\n");
}
if(require.main===module)main().catch(()=>{process.stderr.write("命名空间退役未确认完成：来源、隔离、事务或结果核验失败；请只读检查意图与实际数据，不自动重放。\n");process.exitCode=2;});
