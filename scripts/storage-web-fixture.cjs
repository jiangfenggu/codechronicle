// 真实本地合成资料：所有计划/批准/执行由原生接口生成，绝不手写“成功”回执。
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite'),root=path.resolve(__dirname,'..'),load=name=>require(path.join(root,'dist/project/'+name));
const {parseProjectConfig}=load('config'),{buildProjectIndex}=load('index'),{hash}=load('paths'),{backupIdentity}=load('project-backup-snapshot');
const {createVectorV2Metadata,syncVectorNamespace}=load('vector-v2'),{sourceVectorIdentity}=load('vector-namespace-identity');
const {planProjectBackup,runProjectBackup}=load('project-backup'),checkpoint=load('storage-maintenance'),compact=load('storage-compaction');
const ns=load('namespace-maintenance-service'),{inspectNativeNamespaces}=load('namespace-inventory-execution'),{inspectNamespaceProtection}=load('namespace-retirement-protection'),{isolateNamespaceSelection}=load('namespace-isolation');
const snapshot=folder=>fs.readdirSync(folder,{recursive:true,withFileTypes:true}).filter(e=>e.isFile()).map(e=>{const file=path.join(e.parentPath,e.name);return[path.relative(folder,file),hash(fs.readFileSync(file)),fs.statSync(file).mtimeMs];}).sort();
async function createStorageWebFixture(){
 const base=fs.mkdtempSync(path.join(os.tmpdir(),'gitpull-storage-web-')),source=path.join(base,'source'),output=path.join(base,'output');fs.mkdirSync(source);fs.writeFileSync(path.join(source,'sample.ts'),'// Synthetic fixture; not executed.\nexport const value=1;\n');
 const tokenEnv='GITPULL_STORAGE_BROWSER_TOKEN',previousToken=process.env[tokenEnv],token='synthetic-storage-browser-token-at-least-32-chars';process.env[tokenEnv]=token;
 const cfg=parseProjectConfig({root:source,output,graph:{enabled:false},rag:{embedding:{baseUrl:'http://127.0.0.1:9/v1',model:'current'}},storageMaintenance:{enabled:true,allowSqliteMaintenance:true,allowSqliteCompaction:true,allowNamespaceRetirement:true,maxDatabaseBytes:16000000},server:{host:'127.0.0.1',port:0,tokenEnv,allowedActions:['index']},web:{enabled:true}});
 let service;try{
 await buildProjectIndex(cfg);const projectId=backupIdentity(output),names={};fs.mkdirSync(path.join(output,'rag'));const db=new DatabaseSync(path.join(output,'rag/vectors.sqlite'));
 try{db.exec('PRAGMA journal_mode=WAL; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;');
 createVectorV2Metadata(db,projectId,new Date(Date.now()-200*86400000).toISOString());const insert=db.prepare('INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)'),vector=Buffer.alloc(8);vector.writeFloatLE(1,0);
 for(const [model,days]of[['current',1],['old',100]]){const identity=sourceVectorIdentity({...cfg,rag:{...cfg.rag,embedding:{...cfg.rag.embedding,model}}},projectId);names[model]=identity.namespace;insert.run(identity.namespace,model,hash(model),'root/sample.ts',hash('synthetic'),1,2,2,vector);syncVectorNamespace(db,projectId,identity.namespace,identity.configHash,hash(model),new Date(Date.now()-days*86400000).toISOString());}db.exec('COMMIT');}finally{db.close();}
 const config=path.join(base,'project.json');fs.writeFileSync(config,JSON.stringify(cfg));
 const backup=async name=>{const p=planProjectBackup({config,kind:'full-output',output:path.join(base,name+'-plan')});return runProjectBackup({plan:p.directory,expectedHash:p.planHash,output:path.join(base,name)});};
 const apply=async(module,p,review,execute)=>{const a=await module[review](cfg,{id:p.plan.id,expectedHash:p.planHash,decision:'accept',note:'合成浏览器验收，非真实业务批准'});return module[execute](cfg,{id:p.plan.id,expectedHash:p.planHash,approvalHash:a.reviews.at(-1).approvalHash,operationId:p.plan.id});};
 const b1=await backup('checkpoint-backup'),p1=await checkpoint.planStorageMaintenance(cfg,'sqlite-maintain',b1.directory);await apply(checkpoint,p1,'reviewStorageMaintenance','applyStorageMaintenance');
 const b2=await backup('compact-backup'),p2=await compact.planStorageCompaction(cfg,b2.directory);await apply(compact,p2,'reviewStorageCompaction','applyStorageCompaction');
 const inventory=await inspectNativeNamespaces(cfg),proof=inspectNamespaceProtection(cfg,inventory),policy={minimumAgeDays:30,keepNewest:1,maxCandidates:10};
 const isolated=await isolateNamespaceSelection(cfg,inventory,proof,policy,[names.old],path.join(base,'isolation')),b3=await backup('retire-backup');
 const p3=await ns.planNamespaceRetirement(cfg,{backup:b3.directory,isolation:isolated.directory,expectedHash:isolated.manifestHash,policy}),result=await apply(ns,p3,'reviewNamespaceMaintenance','applyNamespaceMaintenance');
 const b4=await backup('restore-backup'),p4=await ns.planNamespaceRestore(cfg,{operationId:p3.plan.id,expectedHash:result.resultHash,backup:b4.directory});await apply(ns,p4,'reviewNamespaceMaintenance','applyNamespaceMaintenance');
 const b5=await backup('pending-backup'),pending=await checkpoint.planStorageMaintenance(cfg,'sqlite-maintain',b5.directory);
 let calls=0;service=await load('server').startProjectServer(cfg,async()=>{calls++;return{};});const initial=snapshot(output),sourceBefore=snapshot(source);
 return{cfg,base,output,token,origin:`http://127.0.0.1:${service.server.address().port}`,ids:{checkpoint:p1.plan.id,compact:p2.plan.id,retire:p3.plan.id,restore:p4.plan.id,pending:pending.plan.id},snapshot:()=>snapshot(output),initial,
  close:async()=>{const outputUnchanged=JSON.stringify(snapshot(output))===JSON.stringify(initial),sourceUnchanged=JSON.stringify(snapshot(source))===JSON.stringify(sourceBefore);await service.close();if(previousToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=previousToken;return{outputUnchanged,sourceUnchanged,executorCalls:calls,materialsDirectory:base};}};
 }catch(error){if(service)await service.close();if(previousToken===undefined)delete process.env[tokenEnv];else process.env[tokenEnv]=previousToken;throw error;}
}
module.exports={createStorageWebFixture,snapshot};
