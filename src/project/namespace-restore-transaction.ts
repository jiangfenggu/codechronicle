/**
 * 显式恢复事务内核：只在目标namespace全部缺失时插回隔离原行/归属。
 * 同名新generation即冲突，绝不使用REPLACE/UPSERT覆盖；已有行与元数据在事务前后保持。
 * 应用层须先核独立恢复批准和隔离manifest；此模块没有CLI入口。
 */
import type { DatabaseSync } from "node:sqlite";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";

export function restoreNamespaceTransaction(db:DatabaseSync,isolation:DatabaseSync,rawSelection:unknown,expected:VectorDatabaseSnapshot,maxBytes:number,
    hooks:{afterInsert?:()=>void;beforeCommit?:()=>void}={}){
    const selection=parseNamespaceSelection(rawSelection),limits={maxRows:1000000,maxNamespaces:10000,maxVectorBytes:maxBytes};
    if(!selection.targets.length||expected.userVersion!==2)throw new Error("namespace-restore-targets");
    const isolated=describeNamespaceInventory(isolation,selection.projectId,limits);
    if(JSON.stringify(isolated.namespaces)!==JSON.stringify(selection.targets)||isolated.rows!==selection.targetRows||isolated.vectorBytes!==selection.targetVectorBytes)throw new Error("namespace-restore-isolation-mismatch");
    db.exec("BEGIN IMMEDIATE;");
    try{
        const before=describeNamespaceInventory(db,selection.projectId,limits),names=new Set(selection.targets.map(row=>row.namespace));
        if(before.database.contentHash!==expected.contentHash||before.database.metadataHash!==expected.metadataHash||before.database.schemaHash!==expected.schemaHash)throw new Error("namespace-restore-current-stale");
        if(before.namespaces.some(row=>names.has(row.namespace)))throw new Error("namespace-restore-target-conflict");
        const addNamespace=db.prepare("INSERT INTO namespaces(namespace,ownership,config_hash,generation,created_at,last_synced_at,row_count,dimensions) VALUES(?,?,?,?,?,?,?,?)");
        for(const row of isolation.prepare("SELECT * FROM namespaces ORDER BY namespace").iterate()){
            if(!names.has(String(row.namespace)))throw new Error("namespace-restore-unselected-metadata");
            addNamespace.run(row.namespace!,row.ownership!,row.config_hash!,row.generation!,row.created_at!,row.last_synced_at!,row.row_count!,row.dimensions!);
        }
        const insert=db.prepare("INSERT INTO vectors(namespace,id,input_hash,file,file_hash,start_line,end_line,dimensions,vector) VALUES(?,?,?,?,?,?,?,?,?)");let insertedRows=0;
        for(const row of isolation.prepare("SELECT * FROM vectors ORDER BY namespace,id").iterate()){
            if(!names.has(String(row.namespace))||++insertedRows>selection.targetRows)throw new Error("namespace-restore-unselected-row");
            insert.run(row.namespace!,row.id!,row.input_hash!,row.file!,row.file_hash!,row.start_line!,row.end_line!,row.dimensions!,row.vector!);hooks.afterInsert?.();
        }
        if(insertedRows!==selection.targetRows)throw new Error("namespace-restore-missing-row");
        const after=describeNamespaceInventory(db,selection.projectId,limits);
        if(after.rows!==before.rows+selection.targetRows||JSON.stringify(after.namespaces.filter(row=>!names.has(row.namespace)))!==JSON.stringify(before.namespaces)||
            JSON.stringify(after.namespaces.filter(row=>names.has(row.namespace)))!==JSON.stringify(selection.targets))throw new Error("namespace-restore-postcondition");
        hooks.beforeCommit?.();db.exec("COMMIT;");return{before,after,insertedRows};
    }catch(error){db.exec("ROLLBACK;");throw error;}
}
