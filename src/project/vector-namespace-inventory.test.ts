/** 使用原生v2创建/同步接口构造合成namespace，不手填managed元数据冒充来源。 */
import { test } from "node:test";
import * as assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createVectorV2Metadata, syncVectorNamespace, vectorV2Namespace } from "./vector-v2";
import { describeVectorData } from "./vector-database";
import { hash } from "./paths";
import { describeNamespaceInventory } from "./vector-namespace-inventory";
const limits = { maxRows: 100, maxNamespaces: 10, maxVectorBytes: 100000 };
function fixture(run: (db: DatabaseSync, managed: string, empty: string) => void) {
    const db = new DatabaseSync(":memory:", { allowExtension: false });
    try {
        db.exec("PRAGMA trusted_schema=OFF; CREATE TABLE vectors(namespace TEXT NOT NULL,id TEXT NOT NULL,input_hash TEXT NOT NULL,file TEXT NOT NULL,file_hash TEXT NOT NULL,start_line INTEGER NOT NULL,end_line INTEGER NOT NULL,dimensions INTEGER NOT NULL,vector BLOB NOT NULL,PRIMARY KEY(namespace,id)); PRAGMA user_version=1; BEGIN;");
        const insert = db.prepare("INSERT INTO vectors VALUES(?,?,?,?,?,?,?,?,?)"), vector = Buffer.alloc(8); vector.writeFloatLE(1, 0);
        insert.run("legacy", "1", hash("input"), "root/main.py", hash("source"), 1, 1, 2, vector);
        createVectorV2Metadata(db, "synthetic", "2026-11-08T00:00:00.000Z");
        const config = hash("configuration"), managed = vectorV2Namespace("synthetic", config), emptyConfig = hash("empty"), empty = vectorV2Namespace("synthetic", emptyConfig);
        insert.run(managed, "2", hash("input-2"), "root/main.py", hash("source"), 1, 1, 2, vector);
        syncVectorNamespace(db, "synthetic", managed, config, hash("generation"), "2026-11-08T00:01:00.000Z");
        syncVectorNamespace(db, "synthetic", empty, emptyConfig, hash("empty-generation"), "2026-11-08T00:02:00.000Z");
        db.exec("COMMIT; BEGIN;"); run(db, managed, empty); db.exec("ROLLBACK;");
    } finally { db.close(); }
}
test("真实managed/unmanaged及空namespace逐条盘点，读取前后全部逻辑/元数据保持", () => fixture((db, managed, empty) => {
    const before = describeVectorData(db, "synthetic"), value = describeNamespaceInventory(db, "synthetic", limits);
    assert.equal(value.namespaces.length, 3); assert.equal(value.rows, 2); assert.equal(value.vectorBytes, 16); assert.equal(value.vectorPayloadBytesHashed, 32);
    assert.equal(value.namespaces.find(row => row.namespace === "legacy")!.ownership, "unmanaged");
    assert.equal(value.namespaces.find(row => row.namespace === managed)!.configHash, hash("configuration"));
    const emptyRow = value.namespaces.find(row => row.namespace === empty)!; assert.equal(emptyRow.rows, 0); assert.equal(emptyRow.rowsHash, hash(""));
    assert.deepEqual(describeVectorData(db, "synthetic"), before); assert.equal(describeNamespaceInventory(db, "synthetic", limits).inventoryHash, value.inventoryHash);
}));
test("项目、版本、预算与元数据反例不能缩小到可读子集后伪造完整盘点", () => fixture((db, _managed, _empty) => {
    assert.throws(() => describeNamespaceInventory(db, "other", limits), /metadata/);
    for (const changed of [{ ...limits, maxRows: 1 }, { ...limits, maxNamespaces: 2 }, { ...limits, maxVectorBytes: 1 }]) assert.throws(() => describeNamespaceInventory(db, "synthetic", changed), /budget/);
    const controller = new AbortController(); controller.abort(); assert.throws(() => describeNamespaceInventory(db, "synthetic", limits, controller.signal));
    db.exec("SAVEPOINT corrupt; UPDATE namespaces SET row_count=3 WHERE namespace='legacy'");
    assert.throws(() => describeNamespaceInventory(db, "synthetic", limits), /statistics/); db.exec("ROLLBACK TO corrupt; RELEASE corrupt;");
    db.exec("PRAGMA user_version=1"); assert.throws(() => describeNamespaceInventory(db, "synthetic", limits), /requires-v2/);
}));
test("修改一个namespace的向量只改变该行摘要，同时改变全库摘要，名称自身不是内容身份", () => fixture((db, managed, empty) => {
    const before = describeNamespaceInventory(db, "synthetic", limits), replacement = Buffer.alloc(8); replacement.writeFloatLE(1, 4);
    db.prepare("UPDATE vectors SET vector=? WHERE namespace=?").run(replacement, managed);
    const after = describeNamespaceInventory(db, "synthetic", limits);
    assert.notEqual(before.database.contentHash, after.database.contentHash);
    for (const row of before.namespaces) {
        const next = after.namespaces.find(item => item.namespace === row.namespace)!;
        if (row.namespace === managed) assert.notEqual(row.rowsHash, next.rowsHash); else assert.equal(row.rowsHash, next.rowsHash);
        assert.equal(row.metadataHash, next.metadataHash);
    }
    assert.equal(after.namespaces.find(row => row.namespace === empty)!.rows, 0);
}));
