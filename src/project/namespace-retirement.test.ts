/** 原生合成v2项目与本机HTTP：保护证明来自固定worker和完整闭包，不手写complete:true。 */
import { test, mock } from "node:test";
import { projectMain } from "./cli";
import { withCancellation } from "../cancellation";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import * as http from "node:http";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { parseProjectConfig } from "./config";
import { buildProjectIndex } from "./index";
import { backupIdentity } from "./project-backup-snapshot";
import { sourceVectorIdentity, legacySourceVectorNamespace, parseSourceVectorReceipt } from "./vector-namespace-identity";
import { createVectorV2Metadata, syncVectorNamespace } from "./vector-v2";
import { hash } from "./paths";
import { inspectNativeNamespaces } from "./namespace-inventory-execution";
import { inspectNamespaceProtection } from "./namespace-retirement-protection";
import { qualifyNamespaceRetirement, parseNamespaceRetentionPolicy } from "./namespace-retirement-policy";
import { answerProject } from "./model";
import { extractKnowledge, reviewKnowledge } from "./domain";
import { selectNamespaceRetirement, parseNamespaceSelection } from "./namespace-retirement-selection";
import { inspectProjectStorage } from "./storage-inspect";
import { isolateNamespaceSelection, inspectNamespaceIsolation } from "./namespace-isolation";
import { namespaceInventorySnapshot } from "./namespace-inventory-execution";
import { runExpect } from "../exec";
import { observeNamespaceRetirement } from "./namespace-retirement-observe";
import { retireNamespaceTransaction } from "./namespace-retirement-transaction";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import { restoreNamespaceTransaction } from "./namespace-restore-transaction";
import { parseNamespaceMaintenanceRecord, appendNamespaceMaintenanceReview } from "./namespace-maintenance-plan";
import { prepareNamespaceOperation, appendNamespaceOperation, readNamespaceOperation, namespaceOperationDirectory } from "./namespace-maintenance-store";
import { registerNamespaceIsolation } from "./namespace-isolation-register";
import { planProjectBackup, runProjectBackup, inspectProjectBackup } from "./project-backup";
import { planProjectRestore, runProjectRestore } from "./project-restore";
import { inNamespaceMaintenance } from "./namespace-maintenance-window";
import { acquireVectorDatabase } from "./vector-database";
import { planNamespaceRetirement, planNamespaceRestore, reviewNamespaceMaintenance, applyNamespaceMaintenance, statusNamespaceMaintenance, observeNamespaceMaintenance } from "./namespace-maintenance-service";
import type { ProjectConfig, ProjectIndex } from "./types";

interface Fixture { cfg: ProjectConfig; index: ProjectIndex; projectId: string; base: string; names: Record<string,string>; at: string; requests: () => number }
const DAY = 86400000, policy = { minimumAgeDays: 30, keepNewest: 1, maxCandidates: 20 };
async function fixture(run: (value: Fixture) => Promise<void>) {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "namespace-retirement-")); let requests = 0;
    const server = http.createServer((req,res) => { let text = ""; req.on("data", part => text += part); req.on("end", () => { requests++; const input = JSON.parse(text).input as string[]; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: input.map((_v,index)=>({index,embedding:[1,0]})) })); }); });
    try {
        await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
        const source = path.join(base,"source"); fs.mkdirSync(source); fs.writeFileSync(path.join(source,"main.py"), "def refund():\n    return True\n");
        const cfg = parseProjectConfig({ root: source, output: path.join(base,"output"), graph: {enabled:false}, rag:{ embedding:{ baseUrl:`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model:"current",timeoutMs:2000 } } });
        const index = await buildProjectIndex(cfg), projectId = backupIdentity(cfg.output), at = new Date().toISOString(), names: Record<string,string> = {};
        fs.mkdirSync(path.join(cfg.output,"rag"), {recursive:true}); const db = new DatabaseSync(path.join(cfg.output,"rag/vectors.sqlite"));
        try {
            db.exec("PRAGMA journal_mode=WAL; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;");
            const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)"), vector=Buffer.alloc(8);vector.writeFloatLE(1,0);
            insert.run("legacy","legacy",hash("legacy"),"root/main.py",hash("source"),1,1,2,vector);
            createVectorV2Metadata(db, projectId, new Date(Date.parse(at)-200*DAY).toISOString());
            for (const [model,days,empty] of [["old",100,false],["same-age",100,false],["recent",2,false],["current",90,false],["empty",80,true],["future",-1,false]] as const) {
                const candidateCfg = { ...cfg, rag:{ ...cfg.rag!, embedding:{ ...cfg.rag!.embedding!, model } } }, identity = sourceVectorIdentity(candidateCfg, projectId); names[model]=identity.namespace;
                if (!empty) insert.run(identity.namespace,model,hash(model),"root/main.py",hash("source"),1,1,2,vector);
                syncVectorNamespace(db,projectId,identity.namespace,identity.configHash,hash("generation-"+model),new Date(Date.parse(at)-days*DAY).toISOString());
            }
            db.exec("COMMIT");
        } finally {db.close();}
        await run({cfg,index,projectId,base,names,at,requests:()=>requests});
    } finally {server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve())); assert.equal(path.dirname(base),os.tmpdir());assert.ok(path.basename(base).startsWith("namespace-retirement-"));fs.rmSync(base,{recursive:true,force:true});}
}
const tree = (root:string) => fs.readdirSync(root,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>{const file=path.join(e.parentPath,e.name);return[path.relative(root,file),hash(fs.readFileSync(file)),fs.statSync(file).mtimeMs];}).sort();

test("当前配置与未归属永久保护，年龄/最少世代取并集，空历史命名空间仍进入资格分母", () => fixture(async f => {
    const before=tree(f.cfg.output), inventory=await inspectNativeNamespaces(f.cfg), protection=inspectNamespaceProtection(f.cfg,inventory);
    const result=qualifyNamespaceRetirement(inventory,protection,policy,f.at), decision=(key:string)=>result.decisions.find(row=>row.namespace=== (f.names[key]??key))!;
    assert.ok(decision("current").reasons.includes("current-configuration")); assert.ok(decision("legacy").reasons.includes("unmanaged"));
    assert.ok(decision("recent").reasons.includes("within-retention"));assert.ok(decision("recent").reasons.includes("minimum-generations"));assert.ok(decision("future").reasons.includes("unknown-clock"));
    assert.equal(decision("old").eligible,true);assert.equal(decision("empty").eligible,true);assert.equal(decision("empty").rows,0);
    const tied=qualifyNamespaceRetirement(inventory,protection,{...policy,keepNewest:4},f.at);
    assert.ok(tied.decisions.find(row=>row.namespace===f.names.old)!.reasons.includes("minimum-generations"));
    assert.ok(tied.decisions.find(row=>row.namespace===f.names["same-age"])!.reasons.includes("minimum-generations"));
    const capped=qualifyNamespaceRetirement(inventory,protection,{...policy,maxCandidates:1},f.at);assert.equal(capped.eligibleCount,1);assert.ok(capped.decisions.some(d=>d.reasons.includes("candidate-budget")));
    assert.deepEqual(tree(f.cfg.output),before);assert.equal(f.requests(),0);
    assert.throws(()=>qualifyNamespaceRetirement(inventory,structuredClone(protection),policy,f.at),/not-native/);
    assert.throws(()=>inspectNamespaceProtection(f.cfg,structuredClone(inventory)),/not-native/);
    assert.throws(()=>qualifyNamespaceRetirement(inventory,protection,policy,new Date(Date.now()+DAY).toISOString()),/clock-invalid/);
    const selected=selectNamespaceRetirement(inventory,protection,policy,f.at,[f.names.old!,f.names.empty!]); assert.equal(selected.targetRows,1);assert.equal(selected.targets.length,2);
    assert.deepEqual(selectNamespaceRetirement(inventory,protection,policy,f.at,[f.names.empty!,f.names.old!]),selected);
    const badSelection={...selected,force:true};const {selectionHash:unused,...selectionBody}=badSelection;void unused;
    assert.throws(()=>parseNamespaceSelection({...selectionBody,selectionHash:hash(JSON.stringify(selectionBody))}),/shape/);
    assert.equal(selectNamespaceRetirement(inventory,protection,policy,f.at,[]).targetRows,0);
    for(const names of [[f.names.current!],[f.names.old!,f.names.old!],["f".repeat(64)],["legacy"]])assert.throws(()=>selectNamespaceRetirement(inventory,protection,policy,f.at,names));
    for(const invalid of [{...policy,minimumAgeDays:0},{...policy,keepNewest:0},{...policy,maxCandidates:null},{...policy,force:true}])assert.throws(()=>parseNamespaceRetentionPolicy(invalid));
}));
test("真实原生问答保存精确namespace回执，改为历史不丢保留保护，旧无身份报告保护整库", () => fixture(async f => {
    f.cfg.rag!.embedding!.model="old";
    let calls=0; await answerProject(f.index,f.cfg,"refund",async()=>++calls===1?JSON.stringify({readFiles:[]}):JSON.stringify({answer:"合成材料",evidence:["F:root/main.py"],uncertainties:["本机协议测试"]}));
    const latest=JSON.parse(fs.readFileSync(path.join(f.cfg.output,"latest-ask.json"),"utf8"));
    const traceFile=path.join(f.cfg.output,path.dirname(latest.file),"retrieval.json"), traces=JSON.parse(fs.readFileSync(traceFile,"utf8"));
    const receipt=parseSourceVectorReceipt(traces[0].embedding.store.namespaceReceipt);assert.equal(receipt.namespace,sourceVectorIdentity(f.cfg,f.projectId).namespace);assert.ok(f.requests()>0);
    f.cfg.rag!.embedding!.model="current";
    const inspected = inspectProjectStorage(f.cfg); assert.equal(inspected.status,"complete",JSON.stringify(inspected.blockers));
    const projection=path.join(f.cfg.output,"answer.md"),savedProjection=fs.readFileSync(projection);
    fs.appendFileSync(projection,"\nmodified outside native run\n");
    try{assert.notEqual(inspectProjectStorage(f.cfg).status,"complete");}finally{fs.writeFileSync(projection,savedProjection);}
    let inventory=await inspectNativeNamespaces(f.cfg), protection=inspectNamespaceProtection(f.cfg,inventory);
    assert.ok(protection.references.some(row=>row.namespace===f.names.old&&row.reason==="native-source-vector-receipt"));
    assert.ok(qualifyNamespaceRetirement(inventory,protection,policy,new Date().toISOString()).decisions.find(row=>row.namespace===f.names.old)!.reasons.includes("retained-reference"));
    const traceBytes=fs.readFileSync(traceFile);
    for(const mutation of [(rows:typeof traces)=>{rows[0].embedding.store.namespaceReceipt.version=99;},(rows:typeof traces)=>{rows[0].embedding.store.namespaceReceipt.namespace="f".repeat(64);},(rows:typeof traces)=>{rows[0].embedding.store.backend="unknown-backend";}]){
        const altered=structuredClone(traces);mutation(altered);fs.writeFileSync(traceFile,JSON.stringify(altered));
        assert.throws(()=>inspectNamespaceProtection(f.cfg,inventory),/receipt|report-binding/);fs.writeFileSync(traceFile,traceBytes);
    }
    // 原生真实报告去除新可选回执模拟旧版本外壳，旧资料不能被自动认定无依赖。
    for(const trace of traces)delete trace.embedding.store.namespaceReceipt; fs.writeFileSync(traceFile,JSON.stringify(traces));
    assert.throws(()=>qualifyNamespaceRetirement(inventory,protection,policy,new Date().toISOString()),/no-longer-current/);
    inventory=await inspectNativeNamespaces(f.cfg);protection=inspectNamespaceProtection(f.cfg,inventory);
    assert.ok(protection.wholeDatabaseReferences.some(row=>row.reason==="legacy-sqlite-report-namespace-unknown"));
    assert.equal(qualifyNamespaceRetirement(inventory,protection,policy,new Date().toISOString()).eligibleCount,0);
}));
test("缺embedding、保留未知格式、运行中资料变化和真实取消均不产生完整保护证明", () => fixture(async f => {
    const inventory=await inspectNativeNamespaces(f.cfg);
    assert.throws(()=>inspectNamespaceProtection({...f.cfg,rag:undefined},inventory),/embedding/);
    const unknown=path.join(f.cfg.output,"runs/unknown" );fs.mkdirSync(unknown,{recursive:true});fs.writeFileSync(path.join(unknown,"future.json"),JSON.stringify({version:999}));
    assert.throws(()=>inspectNamespaceProtection(f.cfg,inventory),/closure-incomplete/);fs.unlinkSync(path.join(unknown,"future.json"));fs.rmdirSync(unknown);
    assert.throws(()=>inspectNamespaceProtection(f.cfg,inventory,{beforeVerify:()=>fs.appendFileSync(path.join(f.cfg.output,"knowledge.md"),"\nchanged\n")}),/changed/);
    await assert.rejects(()=>inspectNativeNamespaces(f.cfg,{timeoutMs:1}));const controller=new AbortController();controller.abort();await assert.rejects(()=>inspectNativeNamespaces(f.cfg,{signal:controller.signal}));
}));

test("原生人审理由中的嵌入namespace文字也保留历史向量，不能只识别整串相等", () => fixture(async f => {
    let calls = 0;
    const generated = await extractKnowledge(f.index, f.cfg, "合成规则", async () => ++calls === 1
        ? JSON.stringify({ readFiles: [] })
        : JSON.stringify({ entries: [{ kind: "rule", title: "合成退款规则", statement: "退款示例仅作测试", evidence: ["F:root/main.py"], uncertainties: [] }] }));
    await reviewKnowledge(f.index, f.cfg, { id: generated.created[0]!, revision: 1, decision: "accept", note: `合成人审：历史检索依据namespace=${f.names.old}仍须保留，勿按年龄回收。` });
    const inventory = await inspectNativeNamespaces(f.cfg), protection = inspectNamespaceProtection(f.cfg, inventory);
    assert.ok(protection.references.some(ref => ref.namespace === f.names.old && ref.path === "knowledge/domain.json"), "原生审核账本中的完整说明必须被识别");
    assert.equal(qualifyNamespaceRetirement(inventory, protection, policy, new Date().toISOString()).decisions.find(row => row.namespace === f.names.old)!.eligible, false);
    await assert.rejects(() => isolateNamespaceSelection(f.cfg, inventory, protection, policy, [f.names.old!], path.join(f.base, "must-not-isolate")), /ineligible/);
    assert.equal(fs.existsSync(path.join(f.base, "must-not-isolate")), false);
}));
test("共享算法保持旧v1命名空间，凭证值不入身份，v2配置字段变化实际分离", () => fixture(async f => {
    const before=sourceVectorIdentity(f.cfg,f.projectId); const original=process.env.SYNTHETIC_NAMESPACE_KEY;
    try {
        f.cfg.rag!.embedding!.apiKeyEnv="SYNTHETIC_NAMESPACE_KEY"; process.env.SYNTHETIC_NAMESPACE_KEY="synthetic-value-one";const a=sourceVectorIdentity(f.cfg,f.projectId);
        process.env.SYNTHETIC_NAMESPACE_KEY="synthetic-value-two";assert.deepEqual(sourceVectorIdentity(f.cfg,f.projectId),a);assert.ok(!JSON.stringify(a).includes("synthetic-value"));
        assert.notEqual(before.namespace,a.namespace);f.cfg.rag!.embedding!.timeoutMs=3001;assert.notEqual(sourceVectorIdentity(f.cfg,f.projectId).namespace,a.namespace);
        assert.equal(legacySourceVectorNamespace(f.cfg),hash(JSON.stringify(["sqlite-float32-cosine-v1",f.cfg.root,f.cfg.rag!.embedding!.baseUrl,f.cfg.rag!.embedding!.model,"SYNTHETIC_NAMESPACE_KEY"])));
    } finally {if(original===undefined)delete process.env.SYNTHETIC_NAMESPACE_KEY;else process.env.SYNTHETIC_NAMESPACE_KEY=original;}
    assert.throws(()=>sourceVectorIdentity(f.cfg,"bad id"));
}));

test("合格选择仅导出独立隔离库，原库/当前/未归属行保持，未知选择不创建目录",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory),before=tree(f.cfg.output),output=path.join(f.base,"isolation");
    await assert.rejects(()=>isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.current!],output),/ineligible/);assert.equal(fs.existsSync(output),false);
    const result=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!,f.names.empty!],output);assert.equal(result.status,"isolated");
    const copy=new DatabaseSync(path.join(output,"isolation.sqlite"),{readOnly:true,allowExtension:false});
    try{assert.equal(Number(copy.prepare("SELECT count(*) AS n FROM vectors").get()!.n),1);assert.equal(Number(copy.prepare("SELECT count(*) AS n FROM namespaces").get()!.n),2);assert.equal(copy.prepare("SELECT namespace FROM vectors").get()!.namespace,f.names.old);}finally{copy.close();}
    assert.deepEqual(tree(f.cfg.output),before);await assert.rejects(()=>isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!],output),/output-boundary/);
    if(result.status!=="isolated")throw new Error("fixture isolation missing");
    const sealed=tree(output);assert.equal((await inspectNamespaceIsolation(output,result.manifestHash)).status,"verified");assert.deepEqual(tree(output),sealed);
    const reportFile=path.join(output,"result.json"),bytes=fs.readFileSync(reportFile);fs.appendFileSync(reportFile," ");try{await assert.rejects(()=>inspectNamespaceIsolation(output),/chain/);}finally{fs.writeFileSync(reportFile,bytes);}
    const none=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[],path.join(f.base,"empty"));assert.equal(none.status,"no-targets");assert.equal(fs.existsSync(path.join(f.base,"empty")),false);
    await assert.rejects(()=>isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!],path.join(f.base,"timeout"),{timeoutMs:1}));
    assert.equal(fs.existsSync(path.join(f.base,"timeout/manifest.json")),false);assert.deepEqual(tree(f.cfg.output),before);
    const moved=path.join(f.base,"portable-isolation");fs.cpSync(output,moved,{recursive:true});
    fs.renameSync(f.cfg.output,f.cfg.output+"-offline");fs.renameSync(f.cfg.root,f.cfg.root+"-offline");
    assert.equal((await inspectNamespaceIsolation(moved,result.manifestHash)).status,"verified");
}));

test("固定退役worker仅删精确目标，非目标摘要/metadata不变，旧请求不重放且隔离包仍可核验",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory);
    const isolated=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!,f.names.empty!],path.join(f.base,"retirement-isolation"));
    if(isolated.status!=="isolated")throw new Error("fixture isolation missing");
    const expected=namespaceInventorySnapshot(inventory,f.cfg),input={version:1,action:"retire",output:f.cfg.output,projectId:f.projectId,operationId:"a".repeat(32),maxBytes:16000000,
        isolationDirectory:isolated.directory,isolationManifestHash:isolated.manifestHash,selection:isolated.selection,expected};
    const call=(value:unknown,timeoutMs=10000)=>runExpect(process.execPath,[path.join(__dirname,"namespace-retirement-worker.js")],[0],{cwd:f.base,stdin:JSON.stringify(value),timeoutMs,maxBuffer:16000000});
    assert.equal(observeNamespaceRetirement(f.cfg,inventory,isolated.selection).state,"not-retired");
    // 错误隔离摘要和缩短超时均不允许提交目标变化。
    await assert.rejects(()=>call({...input,isolationManifestHash:"f".repeat(64)}));
    await assert.rejects(()=>call(input,1));assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,inventory.inventoryHash);
    const result=JSON.parse((await call(input)).stdout);assert.equal(result.deletedRows,1);assert.equal(result.retiredNamespaces.length,2);assert.equal(result.physicalFreedBytes,null);
    const after=await inspectNativeNamespaces(f.cfg);assert.ok(!after.namespaces.some(row=>row.namespace===f.names.old||row.namespace===f.names.empty));
    assert.deepEqual(after.namespaces,inventory.namespaces.filter(row=>row.namespace!==f.names.old&&row.namespace!==f.names.empty));
    assert.ok(after.namespaces.some(row=>row.namespace===f.names.current));assert.ok(after.namespaces.some(row=>row.ownership==="unmanaged"));
    assert.equal(observeNamespaceRetirement(f.cfg,after,isolated.selection).state,"retired-observed-without-receipt");
    await assert.rejects(()=>call(input));assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,after.inventoryHash);
    assert.equal((await inspectNamespaceIsolation(isolated.directory,isolated.manifestHash)).status,"verified");
    const db=new DatabaseSync(path.join(f.cfg.output,"rag/vectors.sqlite"));
    try{db.exec("BEGIN IMMEDIATE;");const oldIdentity=sourceVectorIdentity({...f.cfg,rag:{...f.cfg.rag!,embedding:{...f.cfg.rag!.embedding!,model:"old"}}},f.projectId);
        syncVectorNamespace(db,f.projectId,oldIdentity.namespace,oldIdentity.configHash,hash("new-generation-after-retirement"),new Date().toISOString());db.exec("COMMIT;");}finally{db.close();}
    assert.equal(observeNamespaceRetirement(f.cfg,await inspectNativeNamespaces(f.cfg),isolated.selection).state,"conflict-or-unproven");
}));

test("真实SQLite事务在任一目标删除后或提交前失败会回滚全部行和metadata",()=>fixture(async f=>{
    for(const phase of ["afterDelete","beforeCommit"] as const){
        const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory),selection=selectNamespaceRetirement(inventory,protection,policy,f.at,[f.names.old!,f.names.empty!]),expected=namespaceInventorySnapshot(inventory,f.cfg);
        const db=new DatabaseSync(path.join(f.cfg.output,"rag/vectors.sqlite"),{allowExtension:false});
        try{
            db.exec("PRAGMA trusted_schema=OFF;");let fired=0;
            assert.throws(()=>retireNamespaceTransaction(db,selection,expected,16000000,{[phase]:()=>{fired++;throw new Error("synthetic transaction fault");}}),/synthetic transaction fault/);
            assert.equal(fired,1);assert.equal(describeNamespaceInventory(db,f.projectId,{maxRows:1000000,maxNamespaces:10000,maxVectorBytes:16000000}).inventoryHash,inventory.inventoryHash);
        }finally{db.close();}
        assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,inventory.inventoryHash);
    }
}));

test("恢复事务完整插回隔离目标，非目标保持；失败回滚、同名新generation拒绝覆盖",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory);
    const isolated=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!,f.names.empty!],path.join(f.base,"restore-isolation"));if(isolated.status!=="isolated")throw new Error("isolation fixture missing");
    const db=new DatabaseSync(path.join(f.cfg.output,"rag/vectors.sqlite")),copy=new DatabaseSync(path.join(isolated.directory,"isolation.sqlite"),{readOnly:true,allowExtension:false});
    try{
        db.exec("PRAGMA trusted_schema=OFF");copy.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;BEGIN;");
        retireNamespaceTransaction(db,isolated.selection,namespaceInventorySnapshot(inventory,f.cfg),16000000);
    }finally{copy.exec("ROLLBACK");copy.close();db.close();}
    const retired=await inspectNativeNamespaces(f.cfg),snapshot=namespaceInventorySnapshot(retired,f.cfg);
    const destination=new DatabaseSync(path.join(f.cfg.output,"rag/vectors.sqlite")),source=new DatabaseSync(path.join(isolated.directory,"isolation.sqlite"),{readOnly:true,allowExtension:false});
    try{
        source.exec("PRAGMA query_only=ON;BEGIN;");let failures=0;
        assert.throws(()=>restoreNamespaceTransaction(destination,source,isolated.selection,snapshot,16000000,{afterInsert:()=>{failures++;throw new Error("synthetic restore failure");}}),/synthetic/);assert.equal(failures,1);
        assert.equal(describeNamespaceInventory(destination,f.projectId,{maxRows:1000000,maxNamespaces:10000,maxVectorBytes:16000000}).inventoryHash,retired.inventoryHash);
        const restored=restoreNamespaceTransaction(destination,source,isolated.selection,snapshot,16000000);assert.equal(restored.insertedRows,1);assert.equal(restored.after.inventoryHash,inventory.inventoryHash);
        const expected={...snapshot,...restored.after.database};
        assert.throws(()=>restoreNamespaceTransaction(destination,source,isolated.selection,expected,16000000),/target-conflict/);
    }finally{source.exec("ROLLBACK");source.close();destination.close();}
    assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,inventory.inventoryHash);assert.equal((await inspectNamespaceIsolation(isolated.directory,isolated.manifestHash)).status,"verified");
}));

test("固定worker恢复精确隔离集合，原批准动作不能当恢复回执，重复恢复拒绝",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory),isolated=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!,f.names.empty!],path.join(f.base,"worker-restore"));
    if(isolated.status!=="isolated")throw new Error("isolation missing");
    const input={version:1,action:"retire",operationId:"a".repeat(32),output:f.cfg.output,projectId:f.projectId,maxBytes:16000000,selection:isolated.selection,
        isolationDirectory:isolated.directory,isolationManifestHash:isolated.manifestHash,expected:namespaceInventorySnapshot(inventory,f.cfg)};
    const invoke=(value:unknown)=>runExpect(process.execPath,[path.join(__dirname,"namespace-retirement-worker.js")],[0],{cwd:f.base,stdin:JSON.stringify(value),timeoutMs:10000,maxBuffer:16000000});
    const retired=JSON.parse((await invoke(input)).stdout);assert.equal(retired.kind,"namespace-retirement-result");
    const after=await inspectNativeNamespaces(f.cfg),restore={...input,action:"restore",operationId:"b".repeat(32),expected:namespaceInventorySnapshot(after,f.cfg)};
    const result=JSON.parse((await invoke(restore)).stdout);assert.equal(result.kind,"namespace-restore-result");assert.equal(result.insertedRows,1);assert.equal(result.deletedRows,undefined);
    assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,inventory.inventoryHash);await assert.rejects(()=>invoke(restore));
    const occupied=await inspectNativeNamespaces(f.cfg);await assert.rejects(()=>invoke({...restore,expected:namespaceInventorySnapshot(occupied,f.cfg)}));
    assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,inventory.inventoryHash);
}));

test("退役与恢复计划分开绑定，改变动作/当前namespace/隔离摘要后旧批准不能复用",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory),selection=selectNamespaceRetirement(inventory,protection,policy,f.at,[f.names.old!]);
    const database=namespaceInventorySnapshot(inventory,f.cfg),plan={version:1,kind:"namespace-maintenance-plan",action:"retire",id:"a".repeat(32),projectId:f.projectId,createdAt:new Date().toISOString(),protocolHash:hash("synthetic-protocol"),configHash:hash(JSON.stringify(f.cfg)),identityHash:hash("identity-placeholder"),guardHash:hash("synthetic-guard"),
        database,databaseHash:hash(JSON.stringify(database)),currentNamespace:f.names.current,backup:{directory:path.join(f.base,"unverified-test-backup"),manifestHash:hash("backup")},isolation:{directory:path.join(f.base,"unverified-test-isolation"),manifestHash:hash("manifest"),databaseHash:hash("database")},
        selection,policy,protectionHash:protection.protectionHash,effects:{physicalFreedBytes:null,vacuum:false,isolationPreserved:true,knowledgeChanged:false}};
    const record=parseNamespaceMaintenanceRecord({version:1,plan,planHash:hash(JSON.stringify(plan)),reviews:[]});
    const approved=appendNamespaceMaintenanceReview(record,"approved","合成协议结构测试，未授予执行",new Date().toISOString());assert.equal(record.reviews.length,0);assert.equal(approved.reviews[0]!.action,"retire");
    for(const altered of [{...plan,action:"restore"},{...plan,currentNamespace:f.names.old},{...plan,effects:{...plan.effects,vacuum:true}},{...plan,namespaceSql:"1=1"}])assert.throws(()=>parseNamespaceMaintenanceRecord({version:1,plan:altered,planHash:hash(JSON.stringify(altered)),reviews:[]}));
    const changed={...plan,isolation:{...plan.isolation,manifestHash:hash("different")}};assert.throws(()=>parseNamespaceMaintenanceRecord({...approved,plan:changed,planHash:hash(JSON.stringify(changed))}),/review-hash/);
    const {policy:ignorePolicy,protectionHash:ignoreProtection,...base}=plan;void ignorePolicy;void ignoreProtection;
    const restore={...base,id:"b".repeat(32),action:"restore",previousOperationId:plan.id,previousResultHash:hash("prior-result")};
    assert.throws(()=>parseNamespaceMaintenanceRecord({...approved,plan:restore,planHash:hash(JSON.stringify(restore))}),/review-chain/);
    const separate=appendNamespaceMaintenanceReview(parseNamespaceMaintenanceRecord({version:1,plan:restore,planHash:hash(JSON.stringify(restore)),reviews:[]}),"approved","独立恢复合成审核",new Date().toISOString());assert.equal(separate.reviews[0]!.action,"restore");
    const databaseBytes=fs.readFileSync(path.join(f.cfg.output,"rag/vectors.sqlite"));
    prepareNamespaceOperation(f.cfg.output,approved);const now=new Date().toISOString();
    appendNamespaceOperation(f.cfg.output,plan.id,"prepared",now);
    assert.throws(()=>appendNamespaceOperation(f.cfg.output,plan.id,"committed",now,hash("fake-result")),/receipt-not-saved|transition/);
    appendNamespaceOperation(f.cfg.output,plan.id,"isolation-verified",now);appendNamespaceOperation(f.cfg.output,plan.id,"transaction-intent",now);
    const prior=tree(f.cfg.output);assert.equal(prepareNamespaceOperation(f.cfg.output,approved).state,"transaction-intent");assert.deepEqual(tree(f.cfg.output),prior);
    appendNamespaceOperation(f.cfg.output,plan.id,"interrupted",now);assert.equal(readNamespaceOperation(f.cfg.output,plan.id)!.state,"interrupted");
    assert.throws(()=>appendNamespaceOperation(f.cfg.output,plan.id,"committed",now,hash("fake-result")),/receipt-not-saved|transition/);
    const journal=path.join(f.cfg.output,namespaceOperationDirectory(plan.id),"000002.json"),bytes=fs.readFileSync(journal);fs.unlinkSync(journal);
    try{assert.throws(()=>readNamespaceOperation(f.cfg.output,plan.id),/missing-journal/);}finally{fs.writeFileSync(journal,bytes);}
    assert.deepEqual(fs.readFileSync(path.join(f.cfg.output,"rag/vectors.sqlite")),databaseBytes);
}));

test("隔离副本原生登记使完整/authority备份保留全部材料，篡改和未登记同名库不通过闭包",()=>fixture(async f=>{
    const inventory=await inspectNativeNamespaces(f.cfg),protection=inspectNamespaceProtection(f.cfg,inventory),copy=await isolateNamespaceSelection(f.cfg,inventory,protection,policy,[f.names.old!],path.join(f.base,"registered-source"));
    if(copy.status!=="isolated")throw new Error("isolation missing");const id="c".repeat(32),registered=await registerNamespaceIsolation(f.cfg,copy.directory,copy.manifestHash,id);
    assert.equal(inspectProjectStorage(f.cfg).status,"complete");assert.equal((await inspectNamespaceIsolation(registered.directory,copy.manifestHash)).status,"verified");
    const refreshed=await inspectNativeNamespaces(f.cfg),proven=inspectNamespaceProtection(f.cfg,refreshed);assert.ok(qualifyNamespaceRetirement(refreshed,proven,policy,new Date().toISOString()).decisions.find(row=>row.namespace===f.names.old)!.eligible);
    const config=path.join(f.base,"project.json");fs.writeFileSync(config,JSON.stringify(f.cfg));
    for(const kind of ["full-output","authority"] as const){
        const plan=planProjectBackup({config,kind,output:path.join(f.base,`${kind}-plan`)}),saved=await runProjectBackup({plan:plan.directory,expectedHash:plan.planHash,output:path.join(f.base,`${kind}-backup`)});
        assert.equal(inspectProjectBackup(saved.directory).status,"complete");assert.equal(fs.existsSync(path.join(saved.directory,`output/maintenance/namespace-isolations/${id}/isolation.sqlite`)),true);
        if(kind==="full-output"){
            const restore=planProjectRestore({backup:saved.directory,output:path.join(f.base,"restore-plan")}),restored=await runProjectRestore({plan:restore.directory,expectedHash:restore.planHash,output:path.join(f.base,"restored")});
            assert.equal((await inspectNamespaceIsolation(path.join(restored.directory,`maintenance/namespace-isolations/${id}`),copy.manifestHash)).status,"verified");
        }
    }
    const isolatedDb=path.join(registered.directory,"isolation.sqlite"),bytes=fs.readFileSync(isolatedDb);fs.appendFileSync(isolatedDb,"damaged");
    try{assert.notEqual(inspectProjectStorage(f.cfg).status,"complete");assert.throws(()=>planProjectBackup({config,kind:"full-output",output:path.join(f.base,"damaged-backup-plan")}));}finally{fs.writeFileSync(isolatedDb,bytes);}
    await assert.rejects(()=>registerNamespaceIsolation(f.cfg,copy.directory,copy.manifestHash,id),/boundary/);
}));

test("内部维护窗口复用真实锁而非布尔许可，配置漂移/窗口结束后的异步重入拒绝",()=>fixture(async f=>{
    let releaseGate!:()=>void;const gate=new Promise<void>(resolve=>{releaseGate=resolve;});let pending!:Promise<void>;
    await inNamespaceMaintenance(f.cfg,async()=>{
        assert.throws(()=>acquireVectorDatabase(f.cfg.output));
        assert.equal((await inspectNativeNamespaces(f.cfg)).projectId,f.projectId); // 内部嵌套读取不重新抢自己的锁。
        await assert.rejects(()=>inNamespaceMaintenance({...f.cfg},async()=>{}),/window-invalid/);
        f.cfg.contextChars++;try{await assert.rejects(()=>inNamespaceMaintenance(f.cfg,async()=>{}),/window-invalid/);}finally{f.cfg.contextChars--;}
        pending=(async()=>{await gate;await inNamespaceMaintenance(f.cfg,async()=>{});})();
    });
    const rejection=assert.rejects(pending,/window-invalid/);releaseGate();await rejection;
    const release=acquireVectorDatabase(f.cfg.output);release(); // 原窗口finally已释放锁，下一次正常任务可进入。
}));

/** 原生应用层夹具由真实完整备份和外部隔离构造，plan/review/apply不接受手写成功证明。 */
async function application(f:Fixture){
    f.cfg.storageMaintenance=parseProjectConfig({...f.cfg,storageMaintenance:{enabled:true,allowNamespaceRetirement:true,maxDatabaseBytes:16000000}}).storageMaintenance;
    const inventory=await inspectNativeNamespaces(f.cfg),protectedState=inspectNamespaceProtection(f.cfg,inventory),isolated=await isolateNamespaceSelection(f.cfg,inventory,protectedState,policy,[f.names.old!,f.names.empty!],path.join(f.base,"app-isolation"));
    if(isolated.status!=="isolated")throw new Error("isolation missing");const config=path.join(f.base,"app-config.json");fs.writeFileSync(config,JSON.stringify(f.cfg));
    const backup=async(name:string)=>{const p=planProjectBackup({config,kind:"full-output",output:path.join(f.base,name+"-plan")});return runProjectBackup({plan:p.directory,expectedHash:p.planHash,output:path.join(f.base,name+"-backup")});};
    const saved=await backup("app-before");
    const planned=await planNamespaceRetirement(f.cfg,{backup:saved.directory,isolation:isolated.directory,expectedHash:isolated.manifestHash,policy});
    return{inventory,isolated,planned,backup,config};
}
const reviewInput=(record:ReturnType<typeof parseNamespaceMaintenanceRecord>)=>({id:record.plan.id,expectedHash:record.planHash,decision:"accept" as const,note:"合成材料：核完整备份和当前资格，原生接口审核"});
const applyInput=(record:ReturnType<typeof parseNamespaceMaintenanceRecord>)=>({id:record.plan.id,operationId:record.plan.id,expectedHash:record.planHash,approvalHash:record.reviews.at(-1)!.approvalHash});

test("原生应用服务计划/人审/退役/独立恢复闭环，终态不重放且完整备份保留来源",()=>fixture(async f=>{
    const prepared=await application(f),knowledge=tree(path.join(f.cfg.output,"knowledge")),source=tree(f.cfg.root);
    assert.equal(inspectProjectStorage(f.cfg).status,"complete");
    const approved=await reviewNamespaceMaintenance(f.cfg,reviewInput(prepared.planned));
    assert.equal((await applyNamespaceMaintenance(f.cfg,applyInput(approved))).status,"committed");
    const retired=await inspectNativeNamespaces(f.cfg);assert.ok(!retired.namespaces.some(row=>row.namespace===f.names.old));
    const settled=tree(f.cfg.output),status=statusNamespaceMaintenance(f.cfg,approved.plan.id);assert.ok(status.resultHash);
    assert.equal((await applyNamespaceMaintenance(f.cfg,applyInput(approved))).status,"committed");assert.deepEqual(tree(f.cfg.output),settled);
    assert.equal(inspectProjectStorage(f.cfg).status,"complete");
    const beforeRestore=await prepared.backup("app-retired"),restore=await planNamespaceRestore(f.cfg,{operationId:approved.plan.id,expectedHash:status.resultHash!,backup:beforeRestore.directory});
    await assert.rejects(()=>applyNamespaceMaintenance(f.cfg,{...applyInput(approved),id:restore.plan.id,operationId:restore.plan.id,expectedHash:restore.planHash}),/approval/);
    const restoreReview=await reviewNamespaceMaintenance(f.cfg,reviewInput(restore));assert.equal((await applyNamespaceMaintenance(f.cfg,applyInput(restoreReview))).status,"committed");
    assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash,prepared.inventory.inventoryHash);
    assert.deepEqual(tree(path.join(f.cfg.output,"knowledge")),knowledge);assert.deepEqual(tree(f.cfg.root),source);
    const final=await prepared.backup("app-final");assert.equal(inspectProjectBackup(final.directory).status,"complete");
    const rp=planProjectRestore({backup:final.directory,output:path.join(f.base,"app-restore-plan")}),restored=await runProjectRestore({plan:rp.directory,expectedHash:rp.planHash,output:path.join(f.base,"app-new-output")});
    assert.equal(statusNamespaceMaintenance({...f.cfg,output:restored.directory},approved.plan.id).status,"committed");
    assert.equal(inspectProjectStorage({...f.cfg,output:restored.directory}).status,"complete");
}));

test("独立权限/旧批准/新增引用在事务前拒绝，提交后失联只读观察而不重发",()=>fixture(async f=>{
    const prepared=await application(f);
    await assert.rejects(()=>reviewNamespaceMaintenance({...f.cfg,storageMaintenance:{...f.cfg.storageMaintenance!,allowNamespaceRetirement:false,allowSqliteCompaction:true}},reviewInput(prepared.planned)),/disabled/);
    const approved=await reviewNamespaceMaintenance(f.cfg,reviewInput(prepared.planned));
    await assert.rejects(()=>applyNamespaceMaintenance(f.cfg,{...applyInput(approved),approvalHash:"f".repeat(64)}),/approval/);
    const curated=path.join(f.cfg.output,"curated.md");fs.writeFileSync(curated,`保留历史namespace ${f.names.old}`);
    try{await assert.rejects(()=>applyNamespaceMaintenance(f.cfg,applyInput(approved)),/ineligible|stale/);assert.equal(statusNamespaceMaintenance(f.cfg,approved.plan.id).status,"not-started");}finally{fs.unlinkSync(curated);}
    await assert.rejects(()=>applyNamespaceMaintenance(f.cfg,applyInput(approved),{point:phase=>{if(phase==="after-worker")throw new Error("synthetic disconnected after COMMIT");}}),/synthetic/);
    const before=tree(f.cfg.output),observed=await observeNamespaceMaintenance(f.cfg,approved.plan.id);
    assert.equal(observed.observation?.state,"retired-observed-without-receipt");assert.deepEqual(tree(f.cfg.output),before);
    assert.equal((await applyNamespaceMaintenance(f.cfg,applyInput(approved))).status,"failed");assert.deepEqual(tree(f.cfg.output),before);
    assert.equal(statusNamespaceMaintenance(f.cfg,approved.plan.id).resultHash,null);
}));

test("namespace CLI先拒绝缺失/重复/跨动作字段，帮助与版本不要求原项目", async () => {
    const id = "a".repeat(32), digest = "b".repeat(64), absent = "namespace-config-must-not-be-read.json";
    for (const args of [
        ["storage-namespace-plan", "--config", absent, "--backup", absent],
        ["storage-namespace-inspect", "--config", absent, "--config", absent],
        ["storage-namespace-inspect", "--config", absent, "--profile", " "],
        ["storage-namespace-status", "--config", absent, "--operation-id", id, "--backup", absent],
        ["storage-namespace-status", "--config", absent, "--operation-id", "short"],
        ["storage-namespace-review", "--config", absent, "--id", id, "--expected-hash", "short", "--decision", "accept", "--note", "test"],
        ["storage-namespace-review", "--config", absent, "--id", id, "--expected-hash", digest, "--decision", "approve", "--note", "test"],
        ["storage-namespace-apply", "--config", absent, "--id", id, "--operation-id", "c".repeat(32), "--expected-hash", digest, "--approval-hash", digest],
        ["storage-namespace-inspect", "--help", "--config", absent],
        ["storage-namespace-unknown", "--help"],
        ["storage-namespace-inspect", "--config", absent, "unexpected"],
    ]) await assert.rejects(() => projectMain(args), /namespace-cli-/);
    const cli = path.join(__dirname, "cli.js");
    assert.match((await runExpect(process.execPath, [cli, "storage-namespace-apply", "--help"], [0])).stdout, /不自动重放/);
    assert.match((await runExpect(process.execPath, [cli, "--help"], [0])).stdout, /storage-namespace-restore-plan/);
    assert.match((await runExpect(process.execPath, [cli, "--version"], [0])).stdout, /^\d+\.\d+\.\d+/);
});

test("真实CLI完成盘点/资格/隔离/独立人审/退役/恢复，查询保持内容与mtime", () => fixture(async f => {
    f.cfg.storageMaintenance = parseProjectConfig({ ...f.cfg, storageMaintenance: { enabled: true, allowNamespaceRetirement: true, maxDatabaseBytes: 16000000 } }).storageMaintenance;
    const config = path.join(f.base, "cli-config.json"), policyFile = path.join(f.base, "policy.json"), selectionFile = path.join(f.base, "selection.json");
    fs.writeFileSync(config, JSON.stringify(f.cfg)); fs.writeFileSync(policyFile, JSON.stringify(policy));
    fs.writeFileSync(selectionFile, JSON.stringify({ namespaces: [f.names.old, f.names.empty] }));
    const cli = async (args: string[], code = 0) => JSON.parse((await runExpect(process.execPath, [path.join(__dirname, "cli.js"), ...args], [code], { cwd: f.base, timeoutMs: 120000, maxBuffer: 8000000 })).stdout);
    const before = tree(f.cfg.output), source = tree(f.cfg.root);
    const inventory = await cli(["storage-namespace-inspect", "--config", config]);
    const qualified = await cli(["storage-namespace-qualify", "--config", config, "--policy-file", policyFile]);
    assert.equal(qualified.inventory.inventoryHash, inventory.inventoryHash);
    assert.equal(qualified.eligibility.decisions.find((row: { namespace: string }) => row.namespace === f.names.current).eligible, false);
    assert.deepEqual(tree(f.cfg.output), before);
    const isolation = path.join(f.base, "cli-isolation"), isolateArgs = ["storage-namespace-isolate", "--config", config, "--policy-file", policyFile, "--selection-file", selectionFile, "--expected-hash", inventory.inventoryHash, "--output", isolation];
    const wrongHash = [...isolateArgs]; wrongHash[wrongHash.indexOf("--expected-hash") + 1] = "f".repeat(64);
    await assert.rejects(() => projectMain(wrongHash), /inventory-stale/); assert.equal(fs.existsSync(isolation), false);
    fs.writeFileSync(selectionFile, '{"namespaces":[],"namespaces":[]}');
    await assert.rejects(() => projectMain(isolateArgs), /duplicate/);
    fs.writeFileSync(selectionFile, JSON.stringify({ namespaces: [f.names.current] }));
    await assert.rejects(() => projectMain(isolateArgs), /ineligible/);
    fs.writeFileSync(selectionFile, JSON.stringify({ namespaces: [] }));
    assert.equal((await cli(isolateArgs)).status, "no-targets"); assert.equal(fs.existsSync(isolation), false);
    fs.writeFileSync(selectionFile, JSON.stringify({ namespaces: [f.names.old, f.names.empty] }));
    const isolated = await cli(isolateArgs), isolatedTree = tree(isolation);
    assert.equal((await cli(["storage-namespace-isolation-inspect", "--isolation", isolation, "--expected-hash", isolated.manifestHash])).status, "verified");
    assert.deepEqual(tree(isolation), isolatedTree); assert.deepEqual(tree(f.cfg.output), before);
    const backup = async (name: string) => {
        const plan = await cli(["backup-plan", "--config", config, "--kind", "full-output", "--output", path.join(f.base, name + "-plan")]);
        return cli(["backup-run", "--plan", plan.directory, "--expected-hash", plan.planHash, "--output", path.join(f.base, name + "-backup")]);
    };
    const saved = await backup("cli-before");
    const plan = await cli(["storage-namespace-plan", "--config", config, "--policy-file", policyFile, "--isolation", isolation, "--expected-hash", isolated.manifestHash, "--backup", saved.directory]);
    const execute = async (record: typeof plan) => {
        const approved = await cli(["storage-namespace-review", "--config", config, "--id", record.plan.id, "--expected-hash", record.planHash, "--decision", "accept", "--note", "合成本机CLI教学：独立核对当前备份与目标"]);
        return cli(["storage-namespace-apply", "--config", config, "--id", record.plan.id, "--expected-hash", record.planHash, "--approval-hash", approved.reviews.at(-1).approvalHash, "--operation-id", record.plan.id]);
    };
    const retired = await execute(plan); assert.equal(retired.status, "committed");
    const settled = tree(f.cfg.output);
    assert.equal((await cli(["storage-namespace-status", "--config", config, "--operation-id", plan.plan.id])).status, "committed");
    assert.equal((await cli(["storage-namespace-observe", "--config", config, "--operation-id", plan.plan.id])).recordedStatus, "committed");
    assert.deepEqual(tree(f.cfg.output), settled);
    const restoreBackup = await backup("cli-retired");
    const restorePlan = await cli(["storage-namespace-restore-plan", "--config", config, "--operation-id", plan.plan.id, "--expected-hash", retired.resultHash, "--backup", restoreBackup.directory]);
    assert.equal((await execute(restorePlan)).status, "committed");
    assert.equal((await cli(["storage-namespace-inspect", "--config", config])).inventoryHash, inventory.inventoryHash);
    // 已经恢复后，历史退役记录仍成功，但“当前仍处于退役状态”不成立，观察退出码为1。
    const observed = await cli(["storage-namespace-observe", "--config", config, "--operation-id", plan.plan.id], 1);
    assert.equal(observed.recordedStatus, "committed"); assert.equal(observed.observation.state, "not-retired");
    assert.deepEqual(tree(f.cfg.root), source); assert.equal(f.requests(), 0);
}));

test("事务前取消不改库，回执后中断保持未决且不自动修复，隔离检查继承任务取消", () => fixture(async f => {
    const prepared = await application(f), approved = await reviewNamespaceMaintenance(f.cfg, reviewInput(prepared.planned));
    const before = await inspectNativeNamespaces(f.cfg), controller = new AbortController();
    await assert.rejects(() => applyNamespaceMaintenance(f.cfg, applyInput(approved), {
        signal: controller.signal, point: phase => { if (phase === "before-worker") controller.abort(); },
    }));
    assert.equal(statusNamespaceMaintenance(f.cfg, approved.plan.id).status, "interrupted");
    assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash, before.inventoryHash);
    const settled = tree(f.cfg.output);
    assert.equal((await applyNamespaceMaintenance(f.cfg, applyInput(approved))).status, "interrupted"); assert.deepEqual(tree(f.cfg.output), settled);
    await assert.rejects(() => withCancellation(controller.signal, () => inspectNamespaceIsolation(prepared.isolated.directory, prepared.isolated.manifestHash)));
    // 新计划绑定包含失败历史的新完整备份；不能删除失败日志后重用原操作ID。
    const backup = await prepared.backup("after-cancel");
    const next = await planNamespaceRetirement(f.cfg, { backup: backup.directory, isolation: prepared.isolated.directory, expectedHash: prepared.isolated.manifestHash, policy });
    const reviewed = await reviewNamespaceMaintenance(f.cfg, reviewInput(next));
    await assert.rejects(() => applyNamespaceMaintenance(f.cfg, applyInput(reviewed), { point: phase => { if (phase === "after-result") throw new Error("synthetic-crash-after-receipt"); } }), /synthetic-crash/);
    const status = statusNamespaceMaintenance(f.cfg, next.plan.id); assert.equal(status.status, "transaction-intent"); assert.ok(status.resultHash);
    const saved = tree(f.cfg.output);
    assert.equal((await applyNamespaceMaintenance(f.cfg, applyInput(reviewed))).status, "transaction-intent");
    await observeNamespaceMaintenance(f.cfg, next.plan.id); assert.deepEqual(tree(f.cfg.output), saved);
    const cliStatus = await runExpect(process.execPath, [path.join(__dirname, "cli.js"), "storage-namespace-status", "--config", prepared.config, "--operation-id", next.plan.id], [1], { cwd: f.base, timeoutMs: 120000 });
    assert.equal(JSON.parse(cliStatus.stdout).status, "transaction-intent"); assert.deepEqual(tree(f.cfg.output), saved);
}));

test("空间不足在创建意图前拒绝；外部SQLite写锁阻止事务且失败不重放", () => fixture(async f => {
    // 原生维护锁只能约束本工具；另一个进程可能持有 SQLite 写锁，所以还要验证实际数据库事务边界。
    const holder = new DatabaseSync(path.join(f.cfg.output, "rag/vectors.sqlite"));
    holder.prepare("SELECT count(*) FROM vectors").get();
    try {
        const prepared = await application(f), approved = await reviewNamespaceMaintenance(f.cfg, reviewInput(prepared.planned));
        const before = await inspectNativeNamespaces(f.cfg), nativeFs = require("node:fs") as typeof import("node:fs");
        const diskFull = mock.method(nativeFs, "statfsSync", () => ({ bavail: 0n, bsize: 4096n }));
        try {
            await assert.rejects(() => applyNamespaceMaintenance(f.cfg, applyInput(approved)), /space-budget/);
            assert.equal(statusNamespaceMaintenance(f.cfg, approved.plan.id).status, "not-started");
        } finally { diskFull.mock.restore(); }
        let held = false;
        try {
            await assert.rejects(() => applyNamespaceMaintenance(f.cfg, applyInput(approved), { point: phase => {
                if (phase === "after-intent") { holder.exec("BEGIN IMMEDIATE"); held = true; }
            } }));
        } finally { if (held) holder.exec("ROLLBACK"); }
        assert.equal(held, true);
        const op = readNamespaceOperation(f.cfg.output, approved.plan.id)!;
        assert.ok(op.journals.some(entry => entry.stage === "transaction-intent"), "必须触及真实worker事务，不能用前置参数错误冒充busy验收");
        assert.equal(op.state, "failed"); assert.equal(op.result, null);
        assert.equal((await inspectNativeNamespaces(f.cfg)).inventoryHash, before.inventoryHash);
        const saved = tree(f.cfg.output);
        assert.equal((await applyNamespaceMaintenance(f.cfg, applyInput(approved))).status, "failed"); assert.deepEqual(tree(f.cfg.output), saved);
    } finally { holder.close(); }
}));
