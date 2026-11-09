/** 保存可审阅隔离候选，不调用原库退役事务，也不凭保存成功授予人审资格。 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runExpect } from "../exec";
import { taskSignal } from "../cancellation";
import { readCacheFile, assertCacheRoot } from "./cache-storage";
import { hash, isWithin, safeJoin } from "./paths";
import { semanticEnvironment } from "./semantic-tools";
import { selectNamespaceRetirement, parseNamespaceSelection } from "./namespace-retirement-selection";
import { assertNamespaceProtection } from "./namespace-retirement-protection";
import { assertNativeNamespaceInventory, namespaceInventorySnapshot } from "./namespace-inventory-execution";
import { vectorFile } from "./vector-database-files";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { storageMaintenanceSettings } from "./storage-maintenance-config";
import { parseContractJson } from "./contract-json-source";
import type { NamespaceProtection } from "./namespace-retirement-protection";
import type { describeNamespaceInventory } from "./vector-namespace-inventory";
import type { ProjectConfig } from "./types";

/** 主控持锁再次核实际资格，外部JSON不能直接注入selection对象或目标SQL。 */
export async function isolateNamespaceSelection(cfg:ProjectConfig,inventory:ReturnType<typeof describeNamespaceInventory>,protection:NamespaceProtection,
    rawPolicy:unknown,selected:readonly string[],destination:string,control:{signal?:AbortSignal;timeoutMs?:number}={}) {
    // 命令层用 AsyncLocalStorage 传播 Ctrl+C；显式调用者仍可提供自己的取消信号。
    control = { ...control, signal: control.signal ?? taskSignal() };
    return inNamespaceMaintenance(cfg,async()=>{
        control.signal?.throwIfAborted();assertNativeNamespaceInventory(inventory,cfg);
        const selection=selectNamespaceRetirement(inventory,protection,rawPolicy,new Date().toISOString(),selected);
        if(!selection.targets.length)return{status:"no-targets" as const,selection,directory:null};
        const output=path.resolve(destination);assertCacheRoot(output);
        if(fs.existsSync(output)||[cfg.output,cfg.root].some(root=>isWithin(root,output)||isWithin(output,root)))throw new Error("namespace-isolation-output-boundary");
        const timeoutMs=control.timeoutMs??120000;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw new Error("namespace-isolation-time-budget");
        const worker="namespace-isolation-worker.js",workerHash=readCacheFile(__dirname,worker,1000000).hash,maxBytes=storageMaintenanceSettings(cfg).maxDatabaseBytes;
        const settings=storageMaintenanceSettings(cfg),source=namespaceInventorySnapshot(inventory,cfg),free=fs.statfsSync(path.dirname(output),{bigint:true});
        if(free.bavail*free.bsize<BigInt(source.bytes+source.wal.bytes)*2n+BigInt(settings.minFreeBytes))throw new Error("namespace-isolation-space-budget");
        const scratch=fs.mkdtempSync(path.join(os.tmpdir(),"namespace-isolation-"));
        const scratchFree=fs.statfsSync(scratch,{bigint:true});if(scratchFree.bavail*scratchFree.bsize<BigInt(source.bytes+source.wal.bytes)*2n+BigInt(settings.minFreeBytes))throw new Error("namespace-isolation-scratch-space-budget");
        fs.mkdirSync(path.dirname(output),{recursive:true});assertCacheRoot(output);fs.mkdirSync(output);
        const write=(name:string,value:unknown)=>{assertCacheRoot(output);const text=JSON.stringify(value,null,2)+"\n";if(Buffer.byteLength(text)>16000000)throw new Error("namespace-isolation-metadata-budget");const fd=fs.openSync(safeJoin(output,name),"wx",0o600);try{fs.writeFileSync(fd,text);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}return hash(text);};
        write("selection.json",selection);
        try{
            const response=await runExpect(process.execPath,["--max-old-space-size=256",path.join(__dirname,worker)],[0],{cwd:scratch,env:semanticEnvironment(scratch),envMode:"replace",signal:control.signal,timeoutMs,
                stdin:JSON.stringify({version:1,action:"create",output:cfg.output,destination:output,maxBytes,selection}),maxBuffer:16000000,maxStderrBytes:16000,strictUtf8:true});
            const result=JSON.parse(response.stdout) as {version:number;kind:string;selectionHash:string;path:string;identity:ReturnType<typeof vectorFile>;inventory:ReturnType<typeof describeNamespaceInventory>;sourceUnchanged:boolean};
            if(!result||Object.keys(result).sort().join(",")!=="identity,inventory,kind,path,selectionHash,sourceUnchanged,version"||result.version!==1||result.kind!=="namespace-isolation-result"||result.selectionHash!==selection.selectionHash||result.path!=="isolation.sqlite"||result.sourceUnchanged!==true||
                JSON.stringify(result.identity)!==JSON.stringify(vectorFile(output,result.path,maxBytes))||JSON.stringify(result.inventory.namespaces)!==JSON.stringify(selection.targets)||result.inventory.rows!==selection.targetRows||result.inventory.projectId!==selection.projectId||
                readCacheFile(__dirname,worker,1000000).hash!==workerHash)throw new Error("namespace-isolation-result-invalid");
            assertNativeNamespaceInventory(inventory,cfg);assertNamespaceProtection(protection,inventory);control.signal?.throwIfAborted();
            const resultHash=write("result.json",result),manifestHash=write("manifest.json",{version:1,kind:"namespace-isolation-manifest",projectId:selection.projectId,selectionHash:selection.selectionHash,resultHash,database:result.identity,execution:"isolated-copy-only-original-not-retired"});
            return{status:"isolated" as const,directory:output,selection,manifestHash};
        }finally{try{fs.rmdirSync(scratch);}catch{/* 失败副本保留，不递归清理。 */}}
    });
}

/**
 * 离线只读核隔离包原字节和实际数据库，不访问原项目路径、不修改schema或自动补manifest。
 * 该验证只证明隔离副本完整，绝不将历史资格/回执升级为当前原库退役许可。
 */
export async function inspectNamespaceIsolation(directory:string,expectedHash?:string,control:{signal?:AbortSignal;timeoutMs?:number}={}) {
    control = { ...control, signal: control.signal ?? taskSignal() };
    control.signal?.throwIfAborted();
    const root=path.resolve(directory);assertCacheRoot(root);
    const names:string[]=[],handle=fs.opendirSync(root);
    try{for(let entry=handle.readSync();entry;entry=handle.readSync()){if(!entry.isFile()||names.length>=4)throw new Error("namespace-isolation-layout");names.push(entry.name);}}finally{handle.closeSync();}
    if(names.sort().join(",")!=="isolation.sqlite,manifest.json,result.json,selection.json")throw new Error("namespace-isolation-layout");
    const read=(name:string,max:number)=>{if(fs.lstatSync(safeJoin(root,name)).nlink!==1)throw new Error("namespace-isolation-hardlink");const bytes=readCacheFile(root,name,max);const text=new TextDecoder("utf-8",{fatal:true}).decode(bytes.bytes);parseContractJson(text,1000000,64);return{hash:bytes.hash,value:JSON.parse(text)};};
    const manifest=read("manifest.json",16000),result=read("result.json",16000000),selection=read("selection.json",4000000);
    const m=manifest.value,r=result.value,s=parseNamespaceSelection(selection.value),{selectionHash,...selectionBody}=s;
    if(expectedHash!==undefined&&(!/^[a-f0-9]{64}$/.test(expectedHash)||expectedHash!==manifest.hash)||!m||Object.keys(m).sort().join(",")!=="database,execution,kind,projectId,resultHash,selectionHash,version"||m.version!==1||m.kind!=="namespace-isolation-manifest"||m.execution!=="isolated-copy-only-original-not-retired"||
        m.projectId!==s.projectId||m.selectionHash!==selectionHash||hash(JSON.stringify(selectionBody))!==selectionHash||m.resultHash!==result.hash||!r||Object.keys(r).sort().join(",")!=="identity,inventory,kind,path,selectionHash,sourceUnchanged,version"||
        r.version!==1||r.kind!=="namespace-isolation-result"||r.sourceUnchanged!==true||r.selectionHash!==selectionHash||r.path!=="isolation.sqlite"||JSON.stringify(r.identity)!==JSON.stringify(m.database))throw new Error("namespace-isolation-chain");
    const maxBytes=Number(m.database.bytes);if(!Number.isSafeInteger(maxBytes)||maxBytes<1||maxBytes>2048000000)throw new Error("namespace-isolation-size");
    const actual=vectorFile(root,"isolation.sqlite",maxBytes);if(actual.sha256!==m.database.sha256||actual.bytes!==maxBytes)throw new Error("namespace-isolation-bytes");
    const timeoutMs=control.timeoutMs??120000;if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>120000)throw new Error("namespace-isolation-time-budget");
    const scratch=fs.mkdtempSync(path.join(os.tmpdir(),"namespace-isolation-inspect-"));
    try{
        const response=await runExpect(process.execPath,["--max-old-space-size=256",path.join(__dirname,"namespace-isolation-worker.js")],[0],{cwd:scratch,env:semanticEnvironment(scratch),envMode:"replace",signal:control.signal,timeoutMs,
            stdin:JSON.stringify({version:1,action:"inspect",destination:root,maxBytes:Math.max(maxBytes,Number(r.inventory.vectorBytes)),selection:s}),maxBuffer:16000000,maxStderrBytes:16000,strictUtf8:true});
        const value=JSON.parse(response.stdout);
        if(value.version!==1||value.kind!=="namespace-isolation-inspection"||value.selectionHash!==selectionHash||JSON.stringify(value.inventory)!==JSON.stringify(r.inventory)||JSON.stringify(value.identity)!==JSON.stringify(actual))throw new Error("namespace-isolation-revalidation");
        for(const [name,expected,max] of [["manifest.json",manifest.hash,16000],["result.json",result.hash,16000000],["selection.json",selection.hash,4000000]] as const)if(read(name,max).hash!==expected)throw new Error("namespace-isolation-changed");
        return{status:"verified" as const,directory:root,manifestHash:manifest.hash,selectionHash,rows:value.inventory.rows,execution:"readonly-isolation-not-retirement-authorization"};
    }finally{try{fs.rmdirSync(scratch);}catch{/* 非空诊断目录保留。 */}}
}
