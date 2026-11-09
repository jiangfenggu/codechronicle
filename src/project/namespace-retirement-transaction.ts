/**
 * 精确namespace事务内核。仅供固定worker调用，应用层必须先取得锁并验证备份、人审和隔离材料。
 * 故障回调仅用于内部测试/固定工具检查，不从CLI或JSON接受可执行函数。
 */
import type { DatabaseSync } from "node:sqlite";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
import { parseNamespaceSelection } from "./namespace-retirement-selection";
import { hash } from "./paths";
import type { VectorDatabaseSnapshot } from "./storage-maintenance-types";

export function retireNamespaceTransaction(db:DatabaseSync,rawSelection:unknown,expected:VectorDatabaseSnapshot,maxBytes:number,
    hooks:{beforeCommit?:()=>void;afterDelete?:()=>void}={}) {
    const selection=parseNamespaceSelection(rawSelection),limits={maxRows:1000000,maxNamespaces:10000,maxVectorBytes:maxBytes};
    if(!selection.targets.length||expected.userVersion!==2)throw new Error("namespace-transaction-targets");
    db.exec("BEGIN IMMEDIATE;");
    try {
        const before=describeNamespaceInventory(db,selection.projectId,limits);
        if(before.inventoryHash!==selection.inventoryHash||before.database.contentHash!==expected.contentHash||before.database.metadataHash!==expected.metadataHash)throw new Error("namespace-retirement-transaction-stale");
        const targets=new Set(selection.targets.map(row=>row.namespace));
        for(const row of selection.targets)if(!before.namespaces.some(candidate=>JSON.stringify(candidate)===JSON.stringify(row)))throw new Error("namespace-retirement-target-mismatch");
        const retained=before.namespaces.filter(row=>!targets.has(row.namespace));
        if(hash(JSON.stringify(retained.map(row=>[row.namespace,row.rowsHash,row.metadataHash,row.rows,row.vectorBytes])))!==selection.retainedHash)throw new Error("namespace-retirement-retained-mismatch");
        const removeRows=db.prepare("DELETE FROM vectors WHERE namespace=?"),removeNamespace=db.prepare("DELETE FROM namespaces WHERE namespace=? AND ownership='managed' AND config_hash=? AND generation=?");
        let deletedRows=0;
        for(const row of selection.targets){
            const deleted=Number(removeRows.run(row.namespace).changes);if(deleted!==row.rows)throw new Error("namespace-retirement-row-count");
            if(Number(removeNamespace.run(row.namespace,row.configHash,row.generation).changes)!==1)throw new Error("namespace-retirement-owner-count");deletedRows+=deleted;hooks.afterDelete?.();
        }
        const after=describeNamespaceInventory(db,selection.projectId,limits);
        if(after.rows!==before.rows-selection.targetRows||deletedRows!==selection.targetRows||JSON.stringify(after.namespaces)!==JSON.stringify(retained)||after.database.schemaHash!==before.database.schemaHash)throw new Error("namespace-retirement-postcondition");
        hooks.beforeCommit?.();db.exec("COMMIT;");
        return{before,after,deletedRows};
    }catch(error){db.exec("ROLLBACK;");throw error;}
}
